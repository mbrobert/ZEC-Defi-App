// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {MockCLPool} from "../mocks/MockCLPool.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261127-21 (Low, red team 2026-11-27). Extends the stated residual of RT-20261126-40.
///
///         Where: contracts/src/router/StrategyRouter.sol:1021 (`keepable = q.maxSlippageBps ==
///         KEEPER_MAX_SLIPPAGE_BPS;`, design A, 2ebc613), with the catch at StrategyRouter.sol:904-910 and the
///         honest keeper's quote built from the slot0 it read (agent/src/dispatch/quote.ts:82-115, quoteForPool:
///         quotedIn = 10^decimals, quotedOut = that many at the read price; slippage pinned to 200).
///
///         Scenario: a rung fires in a falling market. The HONEST keeper reads slot0 and quotes exactly at it with
///         the full 200 bps. Before the transaction lands the price falls 0.3 % (well inside the ±1 % quote bound).
///         The adapter's floor is 0.98 × the OLD spot ≈ 0.983 × the new spot. The pool fills the whole leg at
///         0.982 × the new spot (a 1.8 % cost: one the design says the keeper SELLS, since it is inside the 2 %
///         cap). The swap refuses on price, `keepable` is true, so `KeeperLegKept` fires for the WHOLE leg and the
///         position is closed. The leg is then a bare ERC-20 balance in the account: `_closeAndSettle` sells only
///         what `closeMany` pays out, so no later keeper unwind can sell it, and the protective repay stays short
///         by the leg's value for the rest of the fall. RISKS §13 states the 1-2 % window only for a keeper KEY
///         quoting at the skew edge, and says a leg is kept "only where the pool really cannot absorb it".
///
///         What a fix must make true: on the keeper path a leg the pool can absorb within KEEPER_MAX_SLIPPAGE_BPS
///         of the LIVE spot is sold, even when the honest quote was taken at a higher, earlier slot0 (e.g. clamp a
///         seller-favourable quote down to the spot-implied quote before the adapter's floor is computed, so the
///         floor is at most 0.98 × spot); a pool that truly cannot absorb it (cost > 2 %) is still kept.
///         Safe-outcome test: test_RT21_honestQuote_priceFell_absorbableLeg_isSold (FAILS today).
///         Controls (pass today): the same unwind without the price move sells the leg; a quote re-taken at the
///         landing spot sells it; a truly thin pool (3 %) is still kept.
contract RedTeamHonestKeeperFallingLegTest is RedTeamBase {
    uint256 constant Q96 = 2 ** 96;
    uint256 constant WETH_FEE = 5e18;
    /// The whole leg's sale cost against spot in the absorbable case: inside the 2 % cap, above 2 % - 0.3 %.
    uint256 constant ABSORBABLE_COST_BPS = 180;
    /// sqrtPrice × 0.9985 → price × ~0.997: the 0.3 % fall the commit's own test models.
    uint256 constant FALL_SQRT_NUM = 9_985;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    // ------------------------------------------------------------ rig (as KeeperKeepNeedsFullSlippage.t.sol)

    function _spotOut0(MockCLPool pool, uint256 amountIn) internal view returns (uint256) {
        uint256 s = pool.sqrtPriceX96();
        return Math.mulDiv(Math.mulDiv(amountIn, s, Q96), s, Q96);
    }

    /// The swap router fills WETH -> USDC at the LP pool's CURRENT spot less `costBps`, and refuses under the floor.
    function _poolCost(uint256 costBps) internal {
        aeroRouter.setRealRevert(true);
        aeroRouter.setRate(address(weth), address(usdc), _spotOut0(poolWethUsdc, 1e18) * (10_000 - costBps), 1e18 * 10_000);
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
        _stressForKeeper(); // setup only (Next up 10, landed after this proof): the keeper's LP close needs HF under the repay disarm
    }

    /// The honest keeper's quote, as quoteForPool builds it: one whole WETH at the slot0 it read, full 200 bps.
    function _u(uint256 id, uint256 quotedOut) internal view returns (StrategyRouter.UnwindParams memory u) {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        u = _unwindP(address(cbbtc), ids, type(uint256).max, 0);
        u.band = _band(poolWethUsdc, 1000);
        u.swap = StrategyRouter.SwapQuote({
            quotedIn: 1e18,
            quotedOut: quotedOut,
            maxSlippageBps: router.KEEPER_MAX_SLIPPAGE_BPS(),
            routeData: abi.encode(int24(100))
        });
    }

    function _keeper(StrategyRouter.UnwindParams memory u) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
    }

    function _spot() internal view returns (uint256) {
        return _spotOut0(poolWethUsdc, 1e18);
    }

    function _fall() internal {
        poolWethUsdc.setSqrtPrice(uint160((uint256(poolWethUsdc.sqrtPriceX96()) * FALL_SQRT_NUM) / 10_000));
    }

    // ------------------------------------------------------------ the finding

    /// SAFE OUTCOME (fails today): the honest keeper quoted at the slot0 it read; the price fell 0.3 % before the
    /// unwind landed; the pool absorbs the whole leg at 1.8 % under the LIVE spot. The leg must be sold, or at
    /// least stay sellable by a later keeper unwind. Today it is kept whole and no keeper path can reach it.
    function test_RT21_honestQuote_priceFell_absorbableLeg_isSold() public {
        uint256 id = _wethPosition();
        uint256 quote = _spot(); // the honest keeper's read, before the move
        _fall();
        _poolCost(ABSORBABLE_COST_BPS); // 1.8 % under the new spot: within the 2 % cap of the live price
        uint256 wethBefore = weth.balanceOf(address(acct));
        uint256 debtBefore = aaveVenue.debt(address(acct), address(usdc));

        // Preconditions: the stale quote is inside the router's ±1 % bound, the unwind lands and repays.
        assertGt(quote, _spot(), "precondition: the quote sits above the landing spot (falling market)");
        assertLe(quote, (_spot() * (10_000 + router.KEEPER_QUOTE_MAX_SKEW_BPS())) / 10_000, "precondition: inside the skew bound");
        (bool ok, bytes4 sel) = _keeper(_u(id, quote));
        assertTrue(ok, string(abi.encodePacked("precondition: the protective unwind lands: ", sel)));
        assertLt(aaveVenue.debt(address(acct), address(usdc)), debtBefore, "precondition: the USDC half repaid debt");
        uint256 legLeft = weth.balanceOf(address(acct)) - wethBefore;
        emit log_named_uint("WETH leg left unsold after the honest unwind (wei)", legLeft);

        // The keeper's next rung, with a fresh honest quote at the live spot: the only keeper path there is.
        (bool ok2, bytes4 sel2) = _keeper(_u(id, _spot()));
        emit log_named_uint("second keeper unwind landed (1 = yes)", ok2 ? 1 : 0);
        emit log_named_bytes32("second keeper unwind selector", bytes32(sel2));
        emit log_named_uint("WETH leg left after the next rung (wei)", weth.balanceOf(address(acct)) - wethBefore);

        assertEq(
            weth.balanceOf(address(acct)),
            wethBefore,
            "RT-20261127-21: a leg the pool absorbs within 2 % of the live spot is sold (or stays sellable by the keeper)"
        );
    }

    // ------------------------------------------------------------ controls (pass today)

    /// CONTROL: the same honest unwind, same 1.8 % pool, WITHOUT the price move: the leg is sold.
    function test_control_noPriceMove_absorbableLeg_sold() public {
        uint256 id = _wethPosition();
        uint256 quote = _spot();
        _poolCost(ABSORBABLE_COST_BPS);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok, bytes4 sel) = _keeper(_u(id, quote));
        assertTrue(ok, string(abi.encodePacked("the honest unwind lands: ", sel)));
        assertEq(weth.balanceOf(address(acct)), wethBefore, "the honest keeper sold the 1.8 % leg");
    }

    /// CONTROL: after the same 0.3 % fall, a quote taken AT the landing spot sells the same leg — the pool can
    /// absorb it; only the stale (higher) quote's floor makes the swap refuse.
    function test_control_priceFell_quoteAtLandingSpot_absorbableLeg_sold() public {
        uint256 id = _wethPosition();
        _fall();
        _poolCost(ABSORBABLE_COST_BPS);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok, bytes4 sel) = _keeper(_u(id, _spot()));
        assertTrue(ok, string(abi.encodePacked("the unwind lands: ", sel)));
        assertEq(weth.balanceOf(address(acct)), wethBefore, "a quote at the landing spot sells the leg");
    }

    /// CONTROL (Next up 9 must stay): after the fall, a pool that really cannot absorb the leg (3 %) still keeps
    /// it and the protective unwind still lands. A fix must not re-lock this.
    function test_control_priceFell_thinPool_stillKept() public {
        uint256 id = _wethPosition();
        uint256 quote = _spot();
        _fall();
        _poolCost(300);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok, bytes4 sel) = _keeper(_u(id, quote));
        assertTrue(ok, string(abi.encodePacked("the protective unwind lands: ", sel)));
        assertGt(weth.balanceOf(address(acct)), wethBefore, "the thin pool's leg is kept");
    }
}
