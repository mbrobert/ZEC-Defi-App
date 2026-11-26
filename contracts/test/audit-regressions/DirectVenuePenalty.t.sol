// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {ILpVenue, LpOpenParams} from "../../src/interfaces/ILpVenue.sol";
import {SlipstreamLpVenue} from "../../src/venues/SlipstreamLpVenue.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice Audit wave 3, W3-LOW-5 (`docs/AUDIT-2026-09-11.md`): the gauge factory's early-withdraw
///         penalty was not read anywhere. The finding stands on Aero, in BLOCKS: the gauge factory's
///         `effectivePenaltyConfig(gauge)` = (70 blocks, 1,000,000 pips) on the USDC/cbZEC gauge, so a
///         close within 70 blocks (about 14 s at 0.2 s blocks) of the stake forfeits every AERO earned,
///         and Aero's 3-of-7 Safe can stretch the window to 90,000 blocks (about 5 h) without notice
///         (`VERIFIED-BASE-FACTS.md` Addenda 26 §2, 27 §3). The venue reads it live
///         (`earlyWithdrawPenalty` → `(penaltyBps, untilBlock)`) and the dashboard and the Close plan
///         show it. Rewritten for Aero in 7b-1 (the time-based Aerodrome reads are gone).
contract DirectVenuePenaltyTest is Fixture {
    uint256 constant DEPOSIT = 10_000e6;

    function _open() internal returns (uint256 id) {
        usdc.mint(address(acct), DEPOSIT);
        bytes memory ret = _ownerExec(address(directVenue), abi.encodeCall(ILpVenue.open, (_openParams(POOL_ID_DIRECT, DEPOSIT, 0, poolCbzecUsdc))));
        id = abi.decode(ret, (uint256));
    }

    /// The live numbers: 100 % for 70 blocks. Inside the window the whole reward goes to the minter
    /// and the fee is on nothing; the view says so in basis points and names the block it ends at.
    function test_W3_LOW_5_theViewReadsTheWindowInBlocksAndACloseInsideItForfeitsTheReward() public {
        gaugeCbzec.setPenalty(70, 1_000_000);
        uint256 id = _open();
        uint256 stakedAt = block.number;
        (uint256 bps, uint256 untilBlock, uint256 left) = directVenue.earlyWithdrawPenalty(id, address(acct));
        assertEq(bps, 10_000, "the whole reward, while the window is open");
        assertEq(untilBlock, stakedAt + 70);
        assertEq(left, 70);
        gaugeCbzec.setPending(id, 100e18);
        vm.roll(stakedAt + 69);
        bytes memory ret = _ownerExec(address(directVenue), abi.encodeCall(ILpVenue.close, (id, _band(poolCbzecUsdc, 1000))));
        (,, uint256 rewards) = abi.decode(ret, (uint256, uint256, uint256));
        assertEq(rewards, 0, "forfeited to the minter");
        assertEq(aero.balanceOf(gaugeCbzec.minter()), 100e18);
        assertEq(aero.balanceOf(treasury), 0, "no fee on a reward that was not paid");
    }

    function test_W3_LOW_5_afterTheWindowNothingIsForfeited() public {
        gaugeCbzec.setPenalty(70, 1_000_000);
        uint256 id = _open();
        uint256 stakedAt = block.number;
        gaugeCbzec.setPending(id, 100e18);
        vm.roll(stakedAt + 70);
        (uint256 bps, uint256 untilBlock, uint256 left) = directVenue.earlyWithdrawPenalty(id, address(acct));
        assertEq(bps, 0, "the window has passed");
        assertEq(left, 0);
        assertEq(untilBlock, stakedAt + 70, "and the view still says when it did");
        bytes memory ret = _ownerExec(address(directVenue), abi.encodeCall(ILpVenue.close, (id, _band(poolCbzecUsdc, 1000))));
        (,, uint256 rewards) = abi.decode(ret, (uint256, uint256, uint256));
        assertEq(rewards, 90e18, "net of the 10 % fee");
        assertEq(aero.balanceOf(treasury), 10e18);
    }

    /// The window at Aero's ceiling (90,000 blocks, about five hours) and a partial rate: reported as
    /// read, rounded UP to whole basis points.
    function test_W3_LOW_5_aStretchedWindowAndAPartialRateAreReportedAsRead() public {
        gaugeCbzec.setPenalty(90_000, 250_050);
        uint256 id = _open();
        (uint256 bps, uint256 untilBlock,) = directVenue.earlyWithdrawPenalty(id, address(acct));
        assertEq(bps, 2501, "250,050 pips is 25.005 %: 2501 bps, rounded up so a penalty is never under-reported");
        assertEq(untilBlock, block.number + 90_000);
    }

    /// No penalty configured, an unstaked id, and a stranger's view: (0, …) and never a revert.
    function test_W3_LOW_5_noPenaltyUnstakedAndStrangerReadZero() public {
        uint256 id = _open();
        (uint256 bps, uint256 untilBlock, uint256 left) = directVenue.earlyWithdrawPenalty(id, address(acct));
        assertEq(bps, 0);
        assertEq(untilBlock, block.number, "minStakeBlocks 0: the window closed at the stake");
        assertEq(left, 0);
        (bps, untilBlock, left) = directVenue.earlyWithdrawPenalty(id, bob);
        assertEq(bps, 0);
        assertEq(untilBlock, 0, "bob did not stake it");
        (bps, untilBlock, left) = directVenue.earlyWithdrawPenalty(424_242, address(acct));
        assertEq(bps + untilBlock + left, 0);
    }

    /// A gauge factory or a gauge that cannot be read fails closed by name — never "no penalty".
    function test_W3_LOW_5_anUnreadableFactoryFailsClosed() public {
        uint256 id = _open();
        vm.mockCallRevert(address(gaugeCbzec), abi.encodeWithSignature("effectivePenaltyConfig(address)", address(gaugeCbzec)), "factory down");
        vm.expectRevert(abi.encodeWithSelector(SlipstreamLpVenue.PenaltyUnreadable.selector, bytes("factory down")));
        directVenue.earlyWithdrawPenalty(id, address(acct));
        vm.clearMockedCalls();
        vm.mockCallRevert(address(gaugeCbzec), abi.encodeWithSignature("depositBlock(uint256)", id), "gauge down");
        vm.expectRevert(abi.encodeWithSelector(SlipstreamLpVenue.PenaltyUnreadable.selector, bytes("gauge down")));
        directVenue.earlyWithdrawPenalty(id, address(acct));
    }
}
