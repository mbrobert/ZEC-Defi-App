// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {TickMath} from "../../src/libraries/TickMath.sol";
import {MockCLPool} from "../mocks/MockCLPool.sol";

/// @notice RT-20261124-6, the fix's own edges (the red team's exploit test is RedTeamKeeperSwapRoute.t.sol).
///         On EVERY close the router now swaps a leg only in the LP pool itself — the pool must pair the
///         leg with USDC, report the tokens the venue reported, and `routeData` must name its tick
///         spacing. On the KEEPER path the quote must also sit no more than KEEPER_QUOTE_MAX_SKEW_BPS
///         under the pool's live price, with at most KEEPER_MAX_SLIPPAGE_BPS of slippage; the owner's
///         own price stays the owner's choice.
contract KeeperSwapRouteBindingTest is RedTeamBase {
    uint256 constant Q96 = 2 ** 96;
    bytes32 constant POOL_WETH_CBBTC = keccak256("rt6-weth-cbbtc");
    bytes32 constant POOL_SWAPPED_TOKENS = keccak256("rt6-reported-tokens-reversed");

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
        cbzec.mint(address(engine), 1_000e8);
    }

    // ------------------------------------------------------------ helpers

    /// USDC (raw) for `amountIn` (raw) of token0 at `pool`'s spot: amountIn × sqrtP² / 2^192.
    function _spotOut0(MockCLPool pool, uint256 amountIn) internal view returns (uint256) {
        uint256 s = pool.sqrtPriceX96();
        return Math.mulDiv(Math.mulDiv(amountIn, s, Q96), s, Q96);
    }

    /// USDC (raw, token0) for `amountIn` (raw) of token1 at `pool`'s spot: amountIn × 2^192 / sqrtP².
    function _spotOut1(MockCLPool pool, uint256 amountIn) internal view returns (uint256) {
        uint256 s = pool.sqrtPriceX96();
        return Math.mulDiv(Math.mulDiv(amountIn, Q96, s), Q96, s);
    }

    function _openIn(bytes32 poolId, MockCLPool pool, uint256 nonce) internal returns (uint256 id) {
        StrategyRouter.OpenParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: nonce,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, nonce, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 30_000e6;
        p.poolId = poolId;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(pool, 1000);
        p.deadline = block.timestamp + 10 minutes;
        (id,) = abi.decode(
            _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (p))), (uint256, uint256)
        );
    }

    function _grantUnwind(address leg, uint256 legBudget) internal {
        vm.prank(alice);
        acct.grant(keeper, _perm(address(router), StrategyRouter.unwind.selector, _limits2(address(usdc), 60_000e6, leg, legBudget), 0));
    }

    function _u(uint256 id, MockCLPool pool, PriceBand memory band, uint256 quotedIn, uint256 quotedOut, uint16 slip, int24 spacing)
        internal
        view
        returns (StrategyRouter.UnwindParams memory u)
    {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        u = _unwindP(address(cbbtc), ids, 0, 0);
        u.band = band;
        u.swap = StrategyRouter.SwapQuote({quotedIn: quotedIn, quotedOut: quotedOut, maxSlippageBps: slip, routeData: abi.encode(spacing)});
        pool; // the band is built by the caller from this pool
    }

    function _keeper(StrategyRouter.UnwindParams memory u) internal returns (bool ok, bytes4 sel) {
        _stressForKeeper(); // Next up 10: the keeper's LP close is reachable only under the repay rung's disarm
        return _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
    }

    /// A WETH/USDC engine LP with a WETH fee leg, and the keeper's grant for it.
    function _wethPosition() internal returns (uint256 id) {
        id = _openIn(POOL_WETH_USDC, poolWethUsdc, 1);
        engine.setPendingFee(id, address(weth), 5e18);
        _grantUnwind(address(weth), 10e18);
    }

    // ------------------------------------------------------------ token0 leg (WETH/USDC)

    /// The record's bypass check: the LP pool's own spacing, the skewed band (spot at its top edge,
    /// MAX_BAND_BPS wide) and a quote at 0.64 of spot. The route is right; the price is not.
    function test_keeper_lpSpacing_skewedBand_lowQuote_refused() public {
        uint256 id = _wethPosition();
        uint256 s = poolWethUsdc.sqrtPriceX96();
        PriceBand memory skewed = PriceBand({minSqrtPriceX96: uint160((s * 4) / 5 + 1), maxSqrtPriceX96: uint160(s)});
        (bool ok, bytes4 sel) = _keeper(_u(id, poolWethUsdc, skewed, 1e18, (_spotOut0(poolWethUsdc, 1e18) * 6401) / 10_000, 200, 100));
        assertFalse(ok, "a quote at 0.64 of spot must not sell the leg");
        assertEq(sel, StrategyRouter.KeeperQuoteOffSpot.selector);
    }

    function test_keeper_quoteTwoPercentUnderSpot_refused() public {
        uint256 id = _wethPosition();
        (bool ok, bytes4 sel) =
            _keeper(_u(id, poolWethUsdc, _band(poolWethUsdc, 1000), 1e18, (_spotOut0(poolWethUsdc, 1e18) * 98) / 100, 100, 100));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperQuoteOffSpot.selector);
    }

    function test_keeper_quoteHalfPercentUnderSpot_passes() public {
        uint256 id = _wethPosition();
        (bool ok,) =
            _keeper(_u(id, poolWethUsdc, _band(poolWethUsdc, 1000), 1e18, (_spotOut0(poolWethUsdc, 1e18) * 995) / 1000, 100, 100));
        assertTrue(ok, "inside the skew bound the keeper's unwind goes through");
    }

    function test_keeper_quoteAboveSpot_passes() public {
        uint256 id = _wethPosition();
        (bool ok,) =
            _keeper(_u(id, poolWethUsdc, _band(poolWethUsdc, 1000), 1e18, (_spotOut0(poolWethUsdc, 1e18) * 1005) / 1000, 100, 100));
        assertTrue(ok, "a quote better for the seller than spot is not the theft");
    }

    function test_keeper_otherSpacing_refused() public {
        uint256 id = _wethPosition();
        (bool ok, bytes4 sel) =
            _keeper(_u(id, poolWethUsdc, _band(poolWethUsdc, 1000), 1e18, _spotOut0(poolWethUsdc, 1e18), 100, 2000));
        assertFalse(ok, "a spacing that is not the LP pool's names another pool");
        assertEq(sel, StrategyRouter.RouteNotLpPool.selector);
    }

    function test_keeper_slippageAboveCap_refused() public {
        uint256 id = _wethPosition();
        (bool ok, bytes4 sel) =
            _keeper(_u(id, poolWethUsdc, _band(poolWethUsdc, 1000), 1e18, _spotOut0(poolWethUsdc, 1e18), 300, 100));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperSlippageAboveCap.selector);
    }

    /// The owner's own PRICE is the owner's choice: a skewed band, a low quote and the adapter's full 5 %
    /// slippage are not refused on the owner path (the quote bound and the slippage cap are keeper-only).
    function test_owner_skewedQuote_stillAllowed() public {
        uint256 id = _openIn(POOL_WETH_USDC, poolWethUsdc, 1);
        engine.setPendingFee(id, address(weth), 5e18);
        uint256 s = poolWethUsdc.sqrtPriceX96();
        PriceBand memory skewed = PriceBand({minSqrtPriceX96: uint160((s * 4) / 5 + 1), maxSqrtPriceX96: uint160(s)});
        StrategyRouter.UnwindParams memory u =
            _u(id, poolWethUsdc, skewed, 1e18, (_spotOut0(poolWethUsdc, 1e18) * 6401) / 10_000, 500, 100);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
    }

    /// But the ROUTE is bound for the owner too (founder, 2026-11-24): the web reads the pool's spacing over
    /// a read RPC, so a lying RPC could otherwise send the owner's own Close into a pool it chose.
    function test_owner_otherSpacing_refused() public {
        uint256 id = _openIn(POOL_WETH_USDC, poolWethUsdc, 1);
        engine.setPendingFee(id, address(weth), 5e18);
        StrategyRouter.UnwindParams memory u =
            _u(id, poolWethUsdc, _band(poolWethUsdc, 1000), 1e18, _spotOut0(poolWethUsdc, 1e18), 100, 2000);
        vm.prank(alice);
        try acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.unwind, (u))) {
            fail();
        } catch (bytes memory r) {
            assertEq(_sel(r), StrategyRouter.RouteNotLpPool.selector);
        }
    }

    // ------------------------------------------------------------ token1 leg (USDC/cbZEC)

    function _zecPosition() internal returns (uint256 id) {
        id = _openIn(POOL_CBZEC_USDC, poolCbzecUsdc, 1);
        engine.setPendingFee(id, address(cbzec), 2e8);
        _grantUnwind(address(cbzec), 10e8);
    }

    function test_keeper_token1Leg_quoteTwoPercentUnderSpot_refused() public {
        uint256 id = _zecPosition();
        (bool ok, bytes4 sel) =
            _keeper(_u(id, poolCbzecUsdc, _band(poolCbzecUsdc, 1000), 1e8, (_spotOut1(poolCbzecUsdc, 1e8) * 98) / 100, 100, 200));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperQuoteOffSpot.selector);
    }

    function test_keeper_token1Leg_quoteHalfPercentUnderSpot_passes() public {
        uint256 id = _zecPosition();
        (bool ok,) =
            _keeper(_u(id, poolCbzecUsdc, _band(poolCbzecUsdc, 1000), 1e8, (_spotOut1(poolCbzecUsdc, 1e8) * 995) / 1000, 100, 200));
        assertTrue(ok);
    }

    function test_keeper_token1Leg_quoteAboveSpot_passes() public {
        uint256 id = _zecPosition();
        (bool ok,) =
            _keeper(_u(id, poolCbzecUsdc, _band(poolCbzecUsdc, 1000), 1e8, (_spotOut1(poolCbzecUsdc, 1e8) * 1005) / 1000, 100, 200));
        assertTrue(ok);
    }

    // ------------------------------------------------------------ pools the route cannot be

    /// An engine LP the owner opened straight at the venue in a pool with no USDC leg. Its band is in
    /// cbBTC-per-WETH, so a "quote" with those numbers passes the band check while the swap sells WETH
    /// for USDC at a floor of a few USDC. On the keeper path that is refused by name.
    function test_keeper_poolWithoutUsdc_refused() public {
        _openBorrowOnly(1); // the owner's own open lets the keeper name cbBTC
        MockCLPool p = new MockCLPool(address(weth), address(cbbtc), 100, 500, TickMath.getSqrtRatioAtTick(-267100));
        p.setTick(-267100);
        engine.addPool(POOL_WETH_CBBTC, address(p), address(weth), address(cbbtc), 500);
        weth.mint(address(acct), 1e18);
        LpOpenParams memory op = _openParams(POOL_WETH_CBBTC, 1e18, 0, p);
        uint256 id = abi.decode(_ownerExec(address(lpVenue), abi.encodeCall(ILpVenue.open, (op))), (uint256));
        _grantUnwind(address(weth), 10e18);
        (bool ok, bytes4 sel) = _keeper(_u(id, p, _band(p, 1000), 1e18, _spotOut0(p, 1e18), 100, 100));
        assertFalse(ok, "a WETH leg priced in cbBTC units must not be sold for USDC");
        assertEq(sel, StrategyRouter.PoolWithoutUsdc.selector);
    }

    /// The venue's tokens come from the engine's registry, not the pool. If they disagree with the pool,
    /// the swap would be routed by one pair while the price is bound to another: refused.
    function test_keeper_reportedTokensDisagreeWithThePool_refused() public {
        engine.addPool(POOL_SWAPPED_TOKENS, address(poolWethUsdc), address(usdc), address(weth), 871);
        uint256 id = _openIn(POOL_SWAPPED_TOKENS, poolWethUsdc, 1);
        engine.setPendingFee(id, address(weth), 5e18);
        _grantUnwind(address(weth), 10e18);
        // Quoted in the orientation the venue reported (WETH as token1), so the band check passes and the
        // new route check is what answers: the swap would be routed by one pair and priced by another.
        (bool ok, bytes4 sel) =
            _keeper(_u(id, poolWethUsdc, _band(poolWethUsdc, 1000), 1e18, _spotOut1(poolWethUsdc, 1e18), 100, 100));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.RouteNotLpPool.selector);
    }

    // ------------------------------------------------------------ closeLpAndBurn shares the binding

    function test_keeper_closeLpAndBurn_lowQuote_refused() public {
        usdc.mint(address(acct), 10_000e6);
        StrategyRouter.LpOnlyParams memory lp;
        lp.usdcAmount = 10_000e6;
        lp.poolId = POOL_WETH_USDC;
        lp.rangeWidthBps = 1500;
        lp.rebalanceDelay = 12 hours;
        lp.autoCompound = true;
        lp.band = _band(poolWethUsdc, 1000);
        lp.deadline = block.timestamp + 10 minutes;
        uint256 id = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openLpOnly, (lp))), (uint256));
        engine.setPendingFee(id, address(weth), 5e18);
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (bytes32(uint256(0x22)))));
        vm.prank(alice);
        acct.grant(
            keeper,
            _perm(address(router), StrategyRouter.closeLpAndBurn.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0)
        );
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        StrategyRouter.BurnParams memory b;
        b.positionIds = ids;
        b.band = _band(poolWethUsdc, 1000);
        b.swap = StrategyRouter.SwapQuote({
            quotedIn: 1e18,
            quotedOut: (_spotOut0(poolWethUsdc, 1e18) * 98) / 100,
            maxSlippageBps: 100,
            routeData: abi.encode(int24(100))
        });
        b.burnAmount = 1_000e6;
        b.maxFee = 1e6;
        b.minFinalityThreshold = 1000;
        b.deadline = block.timestamp + 10 minutes;
        (bool ok, bytes4 sel) =
            _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (b)))));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperQuoteOffSpot.selector);
    }
}
