// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Fixture} from "../Fixture.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {OilskinAccountFactory} from "../../src/account/OilskinAccountFactory.sol";
import {Call, IOilskinAccount, Permission, TokenLimit} from "../../src/interfaces/IOilskinAccount.sol";
import {
    RedTeamReenter, RedTeamNester, RedTeamStash, RedTeamOuter, RedTeamForwarder
} from "./RedTeamMocks.sol";

/// @notice Red team 2026-11-21, theme 1: a stranger against the account and the factory.
///         Every test encodes one attack; a PASS means the attack failed.
contract RedTeamAccountTest is Fixture {
    address mallory = makeAddr("mallory");

    function setUp() public override {
        super.setUp();
        usdc.mint(address(acct), 1_000e6);
    }

    function _sel(bytes memory r) internal pure returns (bytes4 s) {
        if (r.length >= 4) s = bytes4(r);
    }

    function _try(address who, address target, bytes memory data) internal returns (bool ok, bytes4 sel) {
        vm.prank(who);
        bytes memory r;
        (ok, r) = target.call(data);
        sel = _sel(r);
    }

    function _drainCall() internal view returns (Call[] memory) {
        return _one(_call(address(usdc), abi.encodeCall(IERC20.transfer, (mallory, 1_000e6))));
    }

    // ---------------------------------------------------------- the owner doors

    function test_stranger_exec_refused() public {
        (bool ok, bytes4 s) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.exec, (address(usdc), 0, abi.encodeCall(IERC20.transfer, (mallory, 1)))));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotOwner.selector);
        assertEq(usdc.balanceOf(mallory), 0);
    }

    function test_stranger_execWithCallback_refused() public {
        (bool ok, bytes4 s) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.execWithCallback, (address(router), 0, "")));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotOwner.selector);
    }

    function test_stranger_execBatch_refused() public {
        (bool ok, bytes4 s) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.execBatch, (_drainCall())));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotOwner.selector);
    }

    function test_stranger_execFromPeripheral_outsideAnyCall_refused() public {
        (bool ok, bytes4 s) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.execFromPeripheral, (_drainCall())));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotActivePeripheral.selector);
    }

    function test_stranger_execNestedPeripheral_refused() public {
        (bool ok, bytes4 s) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.execNestedPeripheral, (address(usdc), 0, abi.encodeCall(IERC20.transfer, (mallory, 1)))));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotActivePeripheral.selector);
    }

    function test_stranger_execBatchFromFactory_refused() public {
        (bool ok, bytes4 s) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.execBatchFromFactory, (alice, _drainCall())));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotFactory.selector);
    }

    function test_stranger_grantRevokeRevokeAll_refused() public {
        Permission memory p = _permPlain(address(usdc), IERC20.transfer.selector, _limits1(address(usdc), 1e12), 0);
        (bool ok1, bytes4 s1) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.grant, (mallory, p)));
        (bool ok2, bytes4 s2) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.revokeAll, ()));
        (bool ok3, bytes4 s3) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.revoke, (keeper, address(router), bytes4(0x12345678))));
        assertFalse(ok1 || ok2 || ok3);
        assertEq(s1, OilskinAccount.NotOwner.selector);
        assertEq(s2, OilskinAccount.NotOwner.selector);
        assertEq(s3, OilskinAccount.NotOwner.selector);
    }

    // ---------------------------------------------------------- initialisation

    function test_reinitialiseClone_refused_evenFromTheFactoryAddress() public {
        Call[] memory none;
        (bool ok, bytes4 s) = _try(mallory, address(acct), abi.encodeCall(OilskinAccount.initialize, (mallory, none)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotFactory.selector);
        (ok, s) = _try(address(factory), address(acct), abi.encodeCall(OilskinAccount.initialize, (mallory, none)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.AlreadyInitialized.selector);
        assertEq(acct.owner(), alice);
    }

    function test_implementation_cannotBeInitialisedOrDriven() public {
        OilskinAccount impl = OilskinAccount(payable(factory.IMPLEMENTATION()));
        Call[] memory none;
        (bool ok, bytes4 s) = _try(address(factory), address(impl), abi.encodeCall(OilskinAccount.initialize, (mallory, none)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.AlreadyInitialized.selector);
        (ok, s) = _try(mallory, address(impl), abi.encodeCall(OilskinAccount.exec, (address(usdc), 0, "")));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotOwner.selector);
        // no grant can exist on the implementation, so the keeper door is closed too
        (ok, s) = _try(mallory, address(impl), abi.encodeCall(OilskinAccount.execAsKeeper, (_drainCall())));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotGranted.selector);
        // and nothing in the implementation can remove its code (no selfdestruct / delegatecall)
        assertGt(address(impl).code.length, 0);
    }

    // ---------------------------------------------------------------- factory

    function test_factory_frontRunCreate_givesTheVictimTheAccount_andTheirBatchStillRuns() public {
        address carol = makeAddr("carol");
        vm.prank(mallory);
        address squatted = factory.createAccount(carol);
        assertEq(OilskinAccount(payable(squatted)).owner(), carol, "front-runner owns nothing");
        usdc.mint(squatted, 10e6);
        vm.prank(carol);
        (address a,) = factory.createAccountAndExec(_one(_call(address(usdc), abi.encodeCall(IERC20.transfer, (carol, 10e6)))));
        assertEq(a, squatted);
        assertEq(usdc.balanceOf(carol), 10e6, "carol's one-transaction flow survived the squat");
    }

    function test_factory_createAccountAndExec_alwaysRunsOnTheCallersOwnAccount() public {
        vm.prank(mallory);
        (address a,) = factory.createAccountAndExec(new Call[](0));
        assertTrue(a != address(acct));
        assertEq(OilskinAccount(payable(a)).owner(), mallory);
        // mallory's batch is a transfer FROM her account; it cannot be pointed at alice's
        vm.prank(mallory);
        vm.expectRevert();
        factory.createAccountAndExec(_drainCall());
        assertEq(usdc.balanceOf(address(acct)), 1_000e6);
    }

    function test_factory_blackHoleOwners_refused() public {
        vm.expectRevert(abi.encodeWithSelector(OilskinAccountFactory.InvalidOwner.selector, address(factory)));
        factory.createAccount(address(factory));
        vm.expectRevert(OilskinAccountFactory.ZeroOwner.selector);
        factory.createAccount(address(0));
    }

    function test_factory_cloneOfAMaliciousImplementation_cannotLandOnAnAccountAddress() public {
        address evilImpl = address(new RedTeamReenter());
        address predictedEvil = Clones.predictDeterministicAddress(evilImpl, keccak256(abi.encode(alice)), address(this));
        assertTrue(predictedEvil != factory.accountOf(alice));
        address deployedEvil = Clones.cloneDeterministic(evilImpl, keccak256(abi.encode(alice)));
        assertTrue(deployedEvil != address(acct));
        assertEq(factory.accountOf(alice), address(acct), "the quoted account address is still alice's real one");
    }

    // ------------------------------------------------------------ re-entrancy

    function test_plainCallTarget_cannotUseThePeripheralDoor() public {
        RedTeamReenter host = new RedTeamReenter();
        host.arm(address(acct), abi.encodeCall(OilskinAccount.execFromPeripheral, (_drainCall())));
        _ownerExecPlain(address(host), abi.encodeWithSignature("poke()"));
        assertFalse(host.succeeded());
        assertEq(_sel(host.lastRevert()), OilskinAccount.NotActivePeripheral.selector);
        assertEq(usdc.balanceOf(mallory), 0);
    }

    function test_activePeripheral_cannotHandCallbackRightsOn() public {
        RedTeamReenter host = new RedTeamReenter();
        Call[] memory c = _one(_callP(address(usdc), abi.encodeCall(IERC20.transfer, (mallory, 1))));
        host.arm(address(acct), abi.encodeCall(OilskinAccount.execFromPeripheral, (c)));
        _ownerExec(address(host), abi.encodeWithSignature("poke()"));
        assertFalse(host.succeeded());
        assertEq(_sel(host.lastRevert()), OilskinAccount.CallbackNotPermitted.selector);
    }

    function test_peripheralThatIsAlsoAGrantedKeeper_cannotReenterTheKeeperDoor() public {
        RedTeamReenter host = new RedTeamReenter();
        vm.prank(alice);
        acct.grant(address(host), _permPlain(address(usdc), IERC20.transfer.selector, _limits1(address(usdc), 1e12), 0));
        host.arm(address(acct), abi.encodeCall(OilskinAccount.execAsKeeper, (_drainCall())));
        _ownerExec(address(host), abi.encodeWithSignature("poke()"));
        assertFalse(host.succeeded());
        assertEq(_sel(host.lastRevert()), OilskinAccount.Reentrancy.selector);
        assertEq(usdc.balanceOf(mallory), 0);
    }

    function test_thirdContractCalledByAPeripheral_isNotThePeripheral() public {
        RedTeamForwarder fwd = new RedTeamForwarder();
        RedTeamReenter token = new RedTeamReenter();
        token.arm(address(acct), abi.encodeCall(OilskinAccount.execFromPeripheral, (_drainCall())));
        _ownerExec(address(fwd), abi.encodeCall(RedTeamForwarder.forward, (address(token), abi.encodeWithSignature("poke()"))));
        assertFalse(token.succeeded());
        assertEq(_sel(token.lastRevert()), OilskinAccount.NotActivePeripheral.selector);
    }

    function test_peripheralNestingBomb_isBounded() public {
        RedTeamNester n = new RedTeamNester();
        _ownerExec(address(n), abi.encodeCall(RedTeamNester.go, (8))); // the cap itself works
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(OilskinAccount.PeripheralDepthExceeded.selector, uint256(8)));
        acct.execWithCallback(address(n), 0, abi.encodeCall(RedTeamNester.go, (9)));
    }

    function test_stashedAccount_isUselessAfterTheCallEnds() public {
        RedTeamStash s = new RedTeamStash();
        _ownerExec(address(s), abi.encodeCall(RedTeamStash.stash, ()));
        assertFalse(s.later(_drainCall()));
        assertEq(_sel(s.lastRevert()), OilskinAccount.NotActivePeripheral.selector);
        assertEq(usdc.balanceOf(mallory), 0);
    }

    function test_nestedPeripheral_losesRightsWhenItsNestedCallReturns() public {
        RedTeamOuter outer = new RedTeamOuter();
        RedTeamStash inner = new RedTeamStash();
        _ownerExec(address(outer), abi.encodeCall(RedTeamOuter.run, (inner, _drainCall())));
        assertEq(_sel(inner.lastRevert()), OilskinAccount.NotActivePeripheral.selector, "B is not active once A has it back");
        assertEq(usdc.balanceOf(mallory), 0);
    }
}
