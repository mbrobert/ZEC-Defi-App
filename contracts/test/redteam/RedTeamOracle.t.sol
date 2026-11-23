// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ChainlinkOracleAdapter} from "../../src/oracle/ChainlinkOracleAdapter.sol";
import {IChainlinkAggregator} from "../../src/interfaces/IChainlinkAggregator.sol";
import {IAerodromeCLPool} from "../../src/interfaces/IAerodromeCLPool.sol";
import {TickMath} from "../../src/libraries/TickMath.sol";
import {MockChainlinkFeed} from "../mocks/MockChainlinkFeed.sol";
import {MockSequencerUptimeFeed} from "../mocks/MockSequencerUptimeFeed.sol";
import {MockCLPool} from "../mocks/MockCLPool.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockB20} from "../mocks/MockB20.sol";

/// @notice Red team 2026-11-21, theme 6: the cbZEC Morpho oracle (Chainlink ZEC/USD, 18 dp,
///         cross-checked against the pool TWAP). Same live constants as ChainlinkOracleAdapter.t.sol.
contract RedTeamOracleTest is Test {
    MockChainlinkFeed feed;
    MockCLPool pool;
    MockERC20 usdc;
    MockB20 cbzec;
    ChainlinkOracleAdapter oracle;

    int24 constant TICK = -23956;
    uint256 constant MAX_AGE = 6180;
    uint256 constant MAX_DEV_BPS = 300;
    uint32 constant WINDOW = 1800;
    uint256 constant GRACE = 3600; // Chainlink's worked example; the deployed value is the founder's
    int256 constant LIVE_18DP = 1_097_340_468_259_499_400_000;

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        cbzec = new MockB20();
        feed = new MockChainlinkFeed(18, "ZEC / USD");
        pool = new MockCLPool(address(usdc), address(cbzec), 200, 2000, TickMath.getSqrtRatioAtTick(TICK));
        pool.setTwapTick(TICK);
        vm.warp(1_789_310_355);
        MockSequencerUptimeFeed seq = new MockSequencerUptimeFeed();
        seq.setStatus(0, block.timestamp - 30 days);
        oracle = new ChainlinkOracleAdapter(
            IChainlinkAggregator(address(feed)), IAerodromeCLPool(address(pool)), address(cbzec), address(usdc), MAX_AGE, MAX_DEV_BPS, WINDOW,
            IChainlinkAggregator(address(seq)), GRACE
        );
        feed.setAnswer(LIVE_18DP, block.timestamp);
    }

    function _revertSel() internal view returns (bytes4 s) {
        try oracle.price() returns (uint256) {
            s = bytes4(0);
        } catch (bytes memory r) {
            if (r.length >= 4) s = bytes4(r);
        }
    }

    function test_spotManipulationInOneBlock_doesNotMoveThePrice() public {
        uint256 honest = oracle.price();
        int24 far = TICK + 20_000; // spot pushed ~7x, TWAP untouched
        pool.setSqrtPrice(TickMath.getSqrtRatioAtTick(far));
        pool.setTick(far);
        assertEq(oracle.price(), honest);
    }

    function test_twapDraggedPastTheDeviation_isAPegBreakNotAPrice() public {
        pool.setTwapTick(TICK + 400); // ~4 % in price, over the 3 % band
        assertEq(_revertSel(), ChainlinkOracleAdapter.PegBreak.selector);
    }

    /// The TWAP check bounds the feed to the pool, not the pool to the truth: an attacker who holds
    /// the TWAP just inside the band moves nothing, because the price returned is the FEED's.
    function test_twapHeldJustInsideTheBand_stillReturnsTheFeedPrice() public {
        uint256 honest = oracle.price();
        pool.setTwapTick(TICK + 250); // ~2.5 %
        assertEq(oracle.price(), honest);
    }

    function test_zeroNegativeAndAbsurdAnswers_refused() public {
        feed.setAnswer(0, block.timestamp);
        assertEq(_revertSel(), ChainlinkOracleAdapter.NonPositivePrice.selector);
        feed.setAnswer(-1, block.timestamp);
        assertEq(_revertSel(), ChainlinkOracleAdapter.NonPositivePrice.selector);
        feed.setAnswer(type(int256).max, block.timestamp);
        assertTrue(_revertSel() != bytes4(0), "an absurd answer must not price");
    }

    function test_staleFutureAndIncompleteRounds_refused() public {
        feed.setAnswer(LIVE_18DP, block.timestamp - MAX_AGE - 1);
        assertEq(_revertSel(), ChainlinkOracleAdapter.StalePrice.selector);
        feed.setAnswer(LIVE_18DP, block.timestamp + 1);
        assertEq(_revertSel(), ChainlinkOracleAdapter.FutureTimestamp.selector);
        feed.setAnswer(LIVE_18DP, block.timestamp);
        feed.setRound(10, 9);
        assertEq(_revertSel(), ChainlinkOracleAdapter.RoundNotComplete.selector);
    }

    /// An 8-decimal answer on an adapter that read 18 at construction would price ZEC 1e10 too
    /// low; the deviation check refuses it instead of passing a liquidation-grade wrong price.
    function test_decimalsMismatchedAnswer_caughtByTheCrossCheck() public {
        feed.setAnswer(109_734_046_825, block.timestamp); // the 8-dp number on the 18-dp feed
        assertEq(_revertSel(), ChainlinkOracleAdapter.PegBreak.selector);
    }
}
