// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {MockCLPool} from "../mocks/MockCLPool.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261126-40 (Low, red team 2026-11-26; design A chosen by the founder 2026-11-27).
///         Next up 9 lets a KEEPER's unwind keep a leg unsold when its swap refuses on price, so that a thin
///         pool cannot lock the protective unwind. But the keeper also picks `maxSlippageBps`, with no lower
///         bound: a quote at spot (or up to KEEPER_QUOTE_MAX_SKEW_BPS above it) with 0 bps sets a floor no
///         pool with a fee can pay, and a keeper key could close a DEEP pool's position and keep its leg on
///         purpose. Now a leg is kept only when the keeper asked for the router's full KEEPER_MAX_SLIPPAGE_BPS
///         (200). Any other price refusal re-raises and the unwind reverts, which leaves the account as an idle
///         keeper would. The skew-edge residual (a quote at +100 bps put the floor at ~0.99 of spot, so a keeper key
///         could keep a leg costing ~1-2 %) is closed by RT-20261127-21: a seller-favourable quote is clamped to spot.
///         REFUSING a quote above spot was tried (a86f948) and reverted: in the falling market that fires a rung the
///         honest keeper's quote is above spot when it lands, and a thin pool's protective unwind reverted.
contract KeeperKeepNeedsFullSlippageTest is RedTeamBase {
    uint256 constant Q96 = 2 ** 96;
    uint256 constant WETH_FEE = 5e18;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    // ------------------------------------------------------------ helpers

    function _spotOut0(MockCLPool pool, uint256 amountIn) internal view returns (uint256) {
        uint256 s = pool.sqrtPriceX96();
        return Math.mulDiv(Math.mulDiv(amountIn, s, Q96), s, Q96);
    }

    /// A deep pool: the swap router fills WETH -> USDC at the LP pool's spot less `feeBps`, and refuses under
    /// the floor the way the verified SwapRouter does.
    function _deepPool(uint256 feeBps) internal {
        aeroRouter.setRealRevert(true);
        aeroRouter.setRate(address(weth), address(usdc), _spotOut0(poolWethUsdc, 1e18) * (10_000 - feeBps), 1e18 * 10_000);
    }

    /// A thin pool: the fill is `impactBps` worse than spot.
    function _thinPool(uint256 impactBps) internal {
        _deepPool(impactBps);
    }

    function _wethPosition() internal returns (uint256 id) {
        StrategyRouter.OpenParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: 1,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, 1, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 30_000e6;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
        (id,) = abi.decode(
            _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (p))), (uint256, uint256)
        );
        engine.setPendingFee(id, address(weth), WETH_FEE);
        vm.prank(alice);
        acct.grant(keeper, _perm(address(router), StrategyRouter.unwind.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0));
        _stressForKeeper(); // Next up 10: the keeper's LP close is reachable only under the repay rung's disarm
    }

    function _u(uint256 id, uint256 quotedOut, uint16 slip) internal view returns (StrategyRouter.UnwindParams memory u) {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        u = _unwindP(address(cbbtc), ids, type(uint256).max, 0);
        u.band = _band(poolWethUsdc, 1000);
        u.swap = StrategyRouter.SwapQuote({quotedIn: 1e18, quotedOut: quotedOut, maxSlippageBps: slip, routeData: abi.encode(int24(100))});
    }

    function _keeper(StrategyRouter.UnwindParams memory u) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
    }

    function _spot() internal view returns (uint256) {
        return _spotOut0(poolWethUsdc, 1e18);
    }

    // ------------------------------------------------------------ the attack, refused

    /// The red team's attack 1: 0.5 % above spot, 0 bps, a fee-free deep pool. The price refusal re-raises: the
    /// unwind reverts and nothing is closed, so the leg is never stranded by the keeper's choice.
    function test_keeper_zeroSlippage_quoteAboveSpot_notKept() public {
        uint256 id = _wethPosition();
        _deepPool(0);
        uint256 wethBefore = weth.balanceOf(address(acct));
        uint256 debtBefore = aaveVenue.debt(address(acct), address(usdc));
        (bool ok,) = _keeper(_u(id, (_spot() * 10_050) / 10_000, 0));
        assertFalse(ok, "a 0 bps price refusal reverts the unwind instead of keeping the leg");
        assertEq(weth.balanceOf(address(acct)), wethBefore, "nothing was closed");
        assertEq(aaveVenue.debt(address(acct), address(usdc)), debtBefore, "nothing was repaid either");
    }

    /// The red team's attack 2: quote at spot, 0 bps, a pool charging 8 bps.
    function test_keeper_zeroSlippage_poolFee_notKept() public {
        uint256 id = _wethPosition();
        _deepPool(8);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok,) = _keeper(_u(id, _spot(), 0));
        assertFalse(ok, "a 0 bps price refusal reverts the unwind instead of keeping the leg");
        assertEq(weth.balanceOf(address(acct)), wethBefore, "nothing was closed");
    }

    /// One bps short of the full tolerance is still not enough to keep a leg, even on a pool that really is thin.
    function test_keeper_slippageBelowFull_thinPool_reverts() public {
        uint256 id = _wethPosition();
        _thinPool(300);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok,) = _keeper(_u(id, _spot(), router.KEEPER_MAX_SLIPPAGE_BPS() - 1));
        assertFalse(ok, "a leg is kept only at the full KEEPER_MAX_SLIPPAGE_BPS");
        assertEq(weth.balanceOf(address(acct)), wethBefore, "nothing was closed");
    }

    // ------------------------------------------------------------ what still works

    /// Next up 9 is intact: at the full 200 bps a thin pool's leg is still kept and the unwind still repays.
    function test_keeper_fullSlippage_thinPool_stillKeepsAndRepays() public {
        uint256 id = _wethPosition();
        _thinPool(300);
        uint256 wethBefore = weth.balanceOf(address(acct));
        uint256 debtBefore = aaveVenue.debt(address(acct), address(usdc));
        (bool ok, bytes4 sel) = _keeper(_u(id, _spot(), router.KEEPER_MAX_SLIPPAGE_BPS()));
        assertTrue(ok, string(abi.encodePacked("the protective unwind lands: ", sel)));
        assertGt(weth.balanceOf(address(acct)), wethBefore, "the thin pool's leg is kept in the account");
        assertLt(aaveVenue.debt(address(acct), address(usdc)), debtBefore, "and the debt is repaid with the rest");
    }

    /// The former residual, closed by RT-20261127-21 (2026-12-02, Next up 80 in the founder's triage batch): a quote at
    /// the +KEEPER_QUOTE_MAX_SKEW_BPS edge at the full 200 bps is clamped to spot before the floor is computed, so a pool
    /// whose fill is 150 bps under spot is SOLD to, as the honest keeper's own quote would be; the keeper key no longer
    /// keeps that leg.
    function test_quoteAtSkewEdge_fullSlippage_150bpsLeg_isSold() public {
        uint256 id = _wethPosition();
        _thinPool(150);
        uint256 wethBefore = weth.balanceOf(address(acct));
        uint256 skew = router.KEEPER_QUOTE_MAX_SKEW_BPS();
        (bool ok,) = _keeper(_u(id, (_spot() * (10_000 + skew)) / 10_000, router.KEEPER_MAX_SLIPPAGE_BPS()));
        assertTrue(ok, "the unwind lands");
        assertEq(weth.balanceOf(address(acct)), wethBefore, "the skew-edge quote was clamped: the leg is sold, not kept");
    }

    /// The protective case itself: the price FELL between the honest keeper's quote and its unwind landing (the
    /// market that fires a rung), and the pool is thin. Its quote now sits above spot, inside the ±1 % quote
    /// bound; the leg must still be kept and the debt repaid, or Next up 9's lock is back when it matters.
    function test_keeper_honestQuote_priceFellSinceQuote_thinPool_stillKeeps() public {
        uint256 id = _wethPosition();
        uint256 quote = _spot(); // read before the move
        poolWethUsdc.setSqrtPrice(uint160((uint256(poolWethUsdc.sqrtPriceX96()) * 9_985) / 10_000)); // price -0.3 %
        _thinPool(300);
        uint256 wethBefore = weth.balanceOf(address(acct));
        uint256 debtBefore = aaveVenue.debt(address(acct), address(usdc));
        (bool ok, bytes4 sel) = _keeper(_u(id, quote, router.KEEPER_MAX_SLIPPAGE_BPS()));
        assertTrue(ok, string(abi.encodePacked("the protective unwind lands: ", sel)));
        assertGt(weth.balanceOf(address(acct)), wethBefore, "the thin pool's leg is kept in the account");
        assertLt(aaveVenue.debt(address(acct), address(usdc)), debtBefore, "and the debt is repaid with the rest");
    }

    /// …and the honest keeper, at spot with the full 200 bps, sells that same 150 bps leg.
    function test_keeper_honest_150bpsPool_sells() public {
        uint256 id = _wethPosition();
        _thinPool(150);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok, bytes4 sel) = _keeper(_u(id, _spot(), router.KEEPER_MAX_SLIPPAGE_BPS()));
        assertTrue(ok, string(abi.encodePacked("the honest unwind lands: ", sel)));
        assertEq(weth.balanceOf(address(acct)), wethBefore, "the honest keeper sold the leg");
    }

    /// The worst quote the router allows (KEEPER_QUOTE_MAX_SKEW_BPS above spot) at the full tolerance still sells
    /// a deep pool's leg through an 8 bps fee: the quote bound is unchanged for a sale that succeeds.
    function test_keeper_fullSlippage_quoteAtSkewEdge_deepPool_sells() public {
        uint256 id = _wethPosition();
        _deepPool(8);
        uint256 wethBefore = weth.balanceOf(address(acct));
        uint256 skew = router.KEEPER_QUOTE_MAX_SKEW_BPS();
        (bool ok, bytes4 sel) = _keeper(_u(id, (_spot() * (10_000 + skew)) / 10_000, router.KEEPER_MAX_SLIPPAGE_BPS()));
        assertTrue(ok, string(abi.encodePacked("the unwind lands: ", sel)));
        assertEq(weth.balanceOf(address(acct)), wethBefore, "the deep pool's leg was sold, not kept");
    }

    /// The honest keeper's default (agent `swapMaxSlippageBps`, now 200) at spot sells a deep pool's leg.
    function test_keeper_honestDefault_deepPool_sells() public {
        uint256 id = _wethPosition();
        _deepPool(8);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok,) = _keeper(_u(id, _spot(), 200));
        assertTrue(ok, "the honest unwind lands");
        assertEq(weth.balanceOf(address(acct)), wethBefore, "the honest keeper sold the leg");
    }
}
