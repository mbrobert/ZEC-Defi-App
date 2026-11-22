// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice AUDIT-2026-11-16 C-L3 — Circle's TokenMinterV2 refuses a `depositForBurn` above its per-message
///         ceiling (`burnLimitsPerMessage(USDC)`, 10,000,000 USDC on Base, read 2026-11-22). `closeLpAndBurn`
///         with `burnAmount = max` burned the WHOLE balance, so a position holding more than the ceiling after
///         its close reverted inside Circle on every attempt: the emergency rung could never cross. A `max`
///         burn is now capped at the ceiling, read live from the messenger's minter, and the rest stays in the
///         account for the next rung; a fixed amount above it is refused by name.
contract CctpBurnLimitRegressionTest is Fixture {
    bytes32 constant SOLANA_USDC_ATA = 0x2222222222222222222222222222222222222222222222222222222222222222;
    uint256 constant LIMIT = 1_000e6; // a small ceiling stands in for Circle's 10,000,000 USDC

    function setUp() public override {
        super.setUp();
        cctpMessenger.setBurnLimitPerMessage(LIMIT);
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)));
    }

    function _burn(uint256 amount, uint256 maxFee) internal view returns (StrategyRouter.BurnParams memory b) {
        b.positionIds = new uint256[](0);
        b.band = _band(poolWethUsdc, 1000);
        b.swap = StrategyRouter.SwapQuote({quotedIn: 0, quotedOut: 0, maxSlippageBps: 100, routeData: ""});
        b.burnAmount = amount;
        b.maxFee = maxFee;
        b.minFinalityThreshold = 1000;
        b.deadline = block.timestamp + 10 minutes;
    }

    function test_CL3_aMaxBurnAboveTheCeilingBurnsTheCeiling_andTheRestStays() public {
        usdc.mint(address(acct), 2_500e6);
        // The keeper's shape: max, with a fee bound sized from what it expected to burn.
        bytes memory ret = _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burn(type(uint256).max, 1e6))));
        (, uint256 burned) = abi.decode(ret, (uint256, uint256));
        assertEq(burned, LIMIT, "one message carries at most the ceiling");
        assertEq(usdc.balanceOf(address(acct)), 1_500e6, "the rest waits in the account for the next rung");
        // and the next rung crosses again, up to the ceiling
        ret = _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burn(type(uint256).max, 1e6))));
        (, burned) = abi.decode(ret, (uint256, uint256));
        assertEq(burned, LIMIT);
        assertEq(cctpMessenger.burnCount(), 2);
    }

    function test_CL3_belowTheCeilingAMaxBurnIsTheWholeBalance_unchanged() public {
        usdc.mint(address(acct), 400e6);
        bytes memory ret = _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burn(type(uint256).max, 1e6))));
        (, uint256 burned) = abi.decode(ret, (uint256, uint256));
        assertEq(burned, 400e6);
        assertEq(usdc.balanceOf(address(acct)), 0);
    }

    function test_CL3_aFixedBurnAboveTheCeilingIsRefusedByName_beforeCircle() public {
        usdc.mint(address(acct), 2_500e6);
        // built before the prank: `_burn` reads the pool, and a prank is spent by the next external call
        bytes memory overCeiling = abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burn(LIMIT + 1, 1e6)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StrategyRouter.BurnAboveMessageLimit.selector, LIMIT + 1, LIMIT));
        acct.execWithCallback(address(router), 0, overCeiling);
        // exactly the ceiling passes
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burn(LIMIT, 1e6))));
        assertEq(usdc.balanceOf(address(acct)), 1_500e6);
    }

    function test_CL3_aMinterThatAllowsNothingIsNamed_notAZeroBurn() public {
        usdc.mint(address(acct), 10e6);
        cctpMessenger.setBurnLimitPerMessage(0);
        bytes memory all = abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burn(type(uint256).max, 1e5)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StrategyRouter.BurnAboveMessageLimit.selector, 10e6, 0));
        acct.execWithCallback(address(router), 0, all);
        // and an empty account is still ZeroAmount, as before
        cctpMessenger.setBurnLimitPerMessage(LIMIT);
        _ownerExec(address(router), all);
        vm.prank(alice);
        vm.expectRevert(StrategyRouter.ZeroAmount.selector);
        acct.execWithCallback(address(router), 0, all);
    }

    function test_CL3_theKeeperPathCrossesAboveTheCeilingToo() public {
        usdc.mint(address(acct), 2_500e6);
        vm.prank(alice);
        acct.grant(keeper, _perm(address(router), StrategyRouter.closeLpAndBurn.selector, _limits1(address(usdc), 5_000e6), 0));
        Call[] memory calls = _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burn(type(uint256).max, 1e6)))));
        vm.prank(keeper);
        acct.execAsKeeper(calls);
        assertEq(usdc.balanceOf(address(acct)), 1_500e6, "before C-L3 this reverted AboveBurnLimit and nothing crossed");
        assertEq(cctpMessenger.burnCount(), 1);
    }
}
