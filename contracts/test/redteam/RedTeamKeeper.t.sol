// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RedTeamBase} from "./RedTeamBase.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {Call, Permission, TokenLimit} from "../../src/interfaces/IOilskinAccount.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {PerpsRouter} from "../../src/router/PerpsRouter.sol";

/// @notice Red team 2026-11-21, theme 2: a hostile keeper (stolen key) inside and around its grant.
///         Grants are on-chain owner transactions (no signed grant exists), so signature replay /
///         malleability / domain attacks have no surface here; the only signature the keeper
///         could replay is the owner's Permit2 one, covered below.
contract RedTeamKeeperTest is RedTeamBase {
    uint256 constant LIMIT = 100e6;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(acct), 1_000e6);
    }

    function _grantTransfer(uint40 period) internal {
        Permission memory p = _permPlain(address(usdc), IERC20.transfer.selector, _limits1(address(usdc), LIMIT), 0);
        p.period = period;
        vm.prank(alice);
        acct.grant(keeper, p);
    }

    function _xfer(uint256 a) internal view returns (Call memory) {
        return _call(address(usdc), abi.encodeCall(IERC20.transfer, (keeper, a)));
    }

    function _notGranted(address target, bytes4 sel) internal view returns (bytes memory) {
        return abi.encodeWithSelector(OilskinAccount.NotGranted.selector, keeper, target, sel);
    }

    // ------------------------------------------------------------ scope

    function test_keeper_withoutGrant_refused() public {
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_xfer(1)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotGranted.selector);
    }

    function test_keeper_unwindGrant_cannotReachSweepOrTheRecipientSetters() public {
        _routerGrant(StrategyRouter.unwind.selector, 1e12);
        // 2026-12-07: the perps recipient setter moved to `PerpsRouter`, which no keeper just granted `unwind` may call.
        bytes4[3] memory sels = [StrategyRouter.sweep.selector, StrategyRouter.setSolanaRecipient.selector, PerpsRouter.setPerpRecipient.selector];
        address[3] memory targets = [address(router), address(router), address(perpsRouter)];
        bytes[3] memory data = [
            abi.encodeCall(StrategyRouter.sweep, (new address[](0))),
            abi.encodeCall(StrategyRouter.setSolanaRecipient, (bytes32(uint256(0xbad)))),
            abi.encodeCall(PerpsRouter.setPerpRecipient, (mallory))
        ];
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(keeper);
            vm.expectRevert(_notGranted(targets[i], sels[i]));
            acct.execAsKeeper(_one(_callP(targets[i], data[i])));
        }
        assertEq(router.solanaRecipient(address(acct)), bytes32(0));
        assertEq(perpsRouter.perpRecipient(address(acct)), address(0));
    }

    function test_keeper_grantOnAliceDoesNotWorkOnBob() public {
        _grantTransfer(1 days);
        OilskinAccount bobAcct = OilskinAccount(payable(factory.createAccount(bob)));
        usdc.mint(address(bobAcct), 1_000e6);
        (bool ok, bytes4 s) = _keeperTry(keeper, bobAcct, _one(_xfer(1)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotGranted.selector);
    }

    function test_keeper_expiredGrant_refused() public {
        _grantTransfer(1 days);
        vm.warp(block.timestamp + 30 days);
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_xfer(1)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotGranted.selector);
    }

    function test_keeper_afterRevokeAll_everyGrantDead() public {
        _grantTransfer(1 days);
        vm.prank(alice);
        acct.revokeAll();
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_xfer(1)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.NotGranted.selector);
    }

    function test_keeper_shortCalldata_isNeverASelectorZeroBlanket() public {
        _grantTransfer(1 days);
        vm.prank(keeper);
        vm.expectRevert(_notGranted(address(usdc), bytes4(0)));
        acct.execAsKeeper(_one(_call(address(usdc), hex"a9")));
    }

    // ------------------------------------------------------------ budgets

    function test_keeper_splitInOneBatch_cannotExceedBudget() public {
        _grantTransfer(1 days);
        Call[] memory c = new Call[](2);
        c[0] = _xfer(60e6);
        c[1] = _xfer(60e6);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(OilskinAccount.TokenBudgetExceeded.selector, address(usdc), 60e6, 40e6));
        acct.execAsKeeper(c);
        assertEq(usdc.balanceOf(keeper), 0);
    }

    function test_keeper_splitAcrossTransactions_cannotExceedBudget() public {
        _grantTransfer(1 days);
        vm.prank(keeper);
        acct.execAsKeeper(_one(_xfer(60e6)));
        vm.warp(block.timestamp + 23 hours);
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_xfer(60e6)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.TokenBudgetExceeded.selector);
        assertEq(usdc.balanceOf(keeper), 60e6);
    }

    /// Fixed (not sliding) windows: at most 2x the budget can leave around a boundary, never 3x.
    function test_keeper_periodBoundary_carryOverCappedAtTwoBudgets() public {
        _grantTransfer(1 days);
        vm.warp(block.timestamp + 1 days - 1);
        vm.prank(keeper);
        acct.execAsKeeper(_one(_xfer(LIMIT))); // grant's first period: starts at grant time
        vm.warp(block.timestamp + 1);
        vm.prank(keeper);
        acct.execAsKeeper(_one(_xfer(LIMIT)));
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_xfer(1)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.TokenBudgetExceeded.selector);
        assertEq(usdc.balanceOf(keeper), 2 * LIMIT);
    }

    function test_keeper_ownerRegrantInsideThePeriod_doesNotRefill() public {
        _grantTransfer(1 days);
        vm.prank(keeper);
        acct.execAsKeeper(_one(_xfer(LIMIT)));
        _grantTransfer(1 days); // the UI "edits" the grant
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_xfer(1)));
        assertFalse(ok);
        assertEq(s, OilskinAccount.TokenBudgetExceeded.selector);
    }

    function test_keeper_tokenSubstitution_unlistedTokenRefused() public {
        // the grant budgets USDC on the WETH target's transfer selector: the token IS the target
        Permission memory p = _permPlain(address(weth), IERC20.transfer.selector, _limits1(address(usdc), 1e12), 0);
        vm.prank(alice);
        acct.grant(keeper, p);
        weth.mint(address(acct), 1e18);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(OilskinAccount.TokenNotBudgeted.selector, address(weth)));
        acct.execAsKeeper(_one(_call(address(weth), abi.encodeCall(IERC20.transfer, (keeper, 1e18)))));
    }

    function test_keeper_erc777AndErc677Movers_refusedNotFree() public {
        bytes4 send = bytes4(keccak256("send(address,uint256,bytes)"));
        bytes4 tac = bytes4(keccak256("transferAndCall(address,uint256,bytes)"));
        vm.startPrank(alice);
        acct.grant(keeper, _permPlain(address(usdc), send, _limits1(address(usdc), 1), 0));
        acct.grant(keeper, _permPlain(address(usdc), tac, _limits1(address(usdc), 1), 0));
        vm.stopPrank();
        (bool ok1, bytes4 s1) = _keeperTry(keeper, acct, _one(_call(address(usdc), abi.encodeWithSelector(send, keeper, 1_000e6, ""))));
        (bool ok2, bytes4 s2) = _keeperTry(keeper, acct, _one(_call(address(usdc), abi.encodeWithSelector(tac, keeper, 1_000e6, ""))));
        assertFalse(ok1 || ok2);
        assertEq(s1, OilskinAccount.UnbudgetableSelector.selector);
        assertEq(s2, OilskinAccount.UnbudgetableSelector.selector);
    }

    function test_keeper_permit2Shapes_chargedOrRefused() public {
        bytes4 p2approve = bytes4(keccak256("approve(address,address,uint160,uint48)"));
        bytes4 p2permit = bytes4(keccak256("permitTransferFrom(((address,uint256),uint256,uint256),(address,uint256),address,bytes)"));
        vm.startPrank(alice);
        acct.grant(keeper, _permPlain(address(permit2), p2approve, _limits1(address(usdc), LIMIT), 0));
        acct.grant(keeper, _permPlain(address(permit2), p2permit, _limits1(address(usdc), LIMIT), 0));
        vm.stopPrank();
        // over budget, counted at uint160
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_call(address(permit2), abi.encodeWithSelector(p2approve, address(usdc), keeper, uint160(LIMIT + 1), uint48(block.timestamp + 1 days)))));
        assertFalse(ok);
        assertEq(s, OilskinAccount.TokenBudgetExceeded.selector);
        // token substitution through Permit2: a token the grant does not list
        (ok, s) = _keeperTry(keeper, acct, _one(_call(address(permit2), abi.encodeWithSelector(p2approve, address(weth), keeper, uint160(1), uint48(block.timestamp + 1 days)))));
        assertFalse(ok);
        assertEq(s, OilskinAccount.TokenNotBudgeted.selector);
        // the signature-transfer shape is refused outright
        (ok, s) = _keeperTry(keeper, acct, _one(_call(address(permit2), abi.encodeWithSelector(p2permit, uint256(0)))));
        assertFalse(ok);
        assertEq(s, OilskinAccount.UnbudgetableSelector.selector);
    }

    function test_keeper_erc721ApproveSharingTheErc20Selector_failsClosed() public {
        vm.prank(alice);
        acct.grant(keeper, _permPlain(address(npmCbzec), IERC20.approve.selector, _limits1(address(usdc), 1e12), 0));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(OilskinAccount.TokenNotBudgeted.selector, address(npmCbzec)));
        acct.execAsKeeper(_one(_call(address(npmCbzec), abi.encodeCall(IERC20.approve, (keeper, 7)))));
    }

    function test_keeper_increaseAllowance_isCounted() public {
        bytes4 inc = bytes4(keccak256("increaseAllowance(address,uint256)"));
        vm.prank(alice);
        acct.grant(keeper, _permPlain(address(usdc), inc, _limits1(address(usdc), LIMIT), 0));
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_call(address(usdc), abi.encodeWithSelector(inc, keeper, LIMIT + 1))));
        assertFalse(ok);
        assertEq(s, OilskinAccount.TokenBudgetExceeded.selector);
    }

    function test_keeper_ethValue_boundedByValueBudget() public {
        vm.deal(address(acct), 1 ether);
        _grantTransfer(1 days); // maxValuePerPeriod = 0
        Call memory c = _xfer(1);
        c.value = 1;
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(OilskinAccount.ValueBudgetExceeded.selector, uint256(1), uint256(0)));
        acct.execAsKeeper(_one(c));
    }

    // ------------------------------------------------------------ the router grant

    function test_keeper_routerGrantWithoutCallback_cannotDriveTheAccount() public {
        _openBorrowOnly(1);
        vm.prank(alice);
        acct.grant(keeper, _permPlain(address(router), StrategyRouter.unwind.selector, _limits1(address(usdc), 1e12), 0));
        vm.prank(keeper);
        vm.expectRevert(OilskinAccount.NotActivePeripheral.selector);
        // the keeper even asks for callback:true; the account reads the grant instead
        acct.execAsKeeper(_one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, 0))))));
    }

    function test_keeper_cannotSpendTheOwnersPermit2Signature() public {
        // a signature alice made for her own open, leaked from the mempool / the web session
        bytes memory sig = _signPermit(address(cbbtc), COLLATERAL, 77, block.timestamp + 10 minutes, address(acct));
        _routerGrant(StrategyRouter.openBorrowOnly.selector, 1e12);
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({nonce: 77, deadline: block.timestamp + 10 minutes, signature: sig});
        p.borrowAmount = 50_000e6;
        p.deadline = block.timestamp + 10 minutes;
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p)))));
        assertFalse(ok);
        // RT-20261129-1: the router now refuses a keeper's open at entry (KeeperCannotBorrow), before the nested Permit2
        // pull that used to trip the account's UnbudgetableSelector; the property — the owner's signature is not spent
        // and nothing leaves the wallet — is the same, refused one step earlier.
        assertEq(s, StrategyRouter.KeeperCannotBorrow.selector);
        assertEq(cbbtc.balanceOf(alice), 10e8, "nothing pulled from the wallet");
        // and the signature itself is unspent: Permit2 nonce 77 (word 0, bit 77) is still free (review of da93088)
        assertEq(permit2.nonceBitmap(alice, 0) & (uint256(1) << 77), 0, "the owner's Permit2 nonce was not used");
    }

    /// Since RT-20261126-12 a keeper's unwind cannot withdraw collateral at all (it used to withdraw into the account,
    /// bounded only by a floor the registry owner moves at once). The properties this test guards still hold: the
    /// keeper's full repay pays nobody but the account, and it cannot move its own ladder.
    function test_keeper_fullUnwind_paysOnlyTheAccount_andCannotRewriteTheLadder() public {
        uint256 hfOpen = _openBorrowOnly(1);
        assertEq(router.entryHfWad(address(acct)), hfOpen);
        _routerGrant(StrategyRouter.unwind.selector, 20_000e6);
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, type(uint256).max))))));
        assertFalse(ok, "a keeper unwind that withdraws collateral is refused");
        assertEq(s, StrategyRouter.KeeperCannotWithdraw.selector);
        vm.prank(keeper);
        acct.execAsKeeper(_one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, 0))))));
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "the keeper's full repay went through");
        assertEq(aaveVenue.collateral(address(acct), address(cbbtc)), COLLATERAL, "the collateral stays with the venue");
        assertEq(cbbtc.balanceOf(keeper), 0);
        assertEq(usdc.balanceOf(keeper), 0);
        assertEq(router.entryHfWad(address(acct)), hfOpen, "the keeper did not move its own ladder");
    }
}
