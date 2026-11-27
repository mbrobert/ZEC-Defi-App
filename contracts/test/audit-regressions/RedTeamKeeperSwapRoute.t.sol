// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAerodromeSwapRouter} from "../../src/interfaces/IAerodromeSwapRouter.sol";
import {ILpVenue, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {IPermit2} from "../../src/interfaces/IPermit2.sol";
import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {ITokenMessengerV2} from "../../src/interfaces/ICctpV2.sol";
import {AerodromeSwapAdapter} from "../../src/swap/AerodromeSwapAdapter.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice The Slipstream SwapRouter resolves its pool from (tokenIn, tokenOut, tickSpacing) by
///         CREATE2, so a different tickSpacing is a different pool. This double keeps one rate per
///         tickSpacing: 100 is the honest LP pool (fair price); 2000 is a pool the attacker created
///         (Slipstream pool creation is permissionless) holding only a USDC bid at 61 % of fair.
contract SpacingSwapRouter is IAerodromeSwapRouter {
    using SafeERC20 for IERC20;

    mapping(address => mapping(address => mapping(int24 => uint256))) public usdcPerToken; // per 1e18 in
    uint256 public lastIn;
    uint256 public lastOut;

    function setRate(address tokenIn, address tokenOut, int24 spacing, uint256 outPer1e18) external {
        usdcPerToken[tokenIn][tokenOut][spacing] = outPer1e18;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 amountOut) {
        require(block.timestamp <= p.deadline, "expired");
        uint256 r = usdcPerToken[p.tokenIn][p.tokenOut][p.tickSpacing];
        require(r != 0, "no pool at this tickSpacing");
        amountOut = (p.amountIn * r) / 1e18;
        require(amountOut >= p.amountOutMinimum, "too little received");
        IERC20(p.tokenIn).safeTransferFrom(msg.sender, address(this), p.amountIn);
        IERC20(p.tokenOut).safeTransfer(p.recipient, amountOut);
        lastIn = p.amountIn;
        lastOut = amountOut;
    }
}

/// @notice RT-20261124-6. A stolen Base keeper key, and nothing else, sells the non-USDC leg of a
///         HEALTHY account's engine LP at about 61 % of fair value, into a pool the attacker owns.
///         Two gaps combine:
///         (1) `AerodromeSwapAdapter.swap` takes `tickSpacing` from the keeper's `routeData` and
///             never binds it to the LP pool, so the sale goes to whatever pool the keeper names,
///             one the RC-2 TWAP guard never looks at;
///         (2) `_requireQuoteInBand` checks the keeper's quote only against the keeper's own band,
///             and the venue accepts a band 1.25x wide in sqrt price with spot at its top edge,
///             so a quote at 0.64x spot is "in band" and the adapter's floor is about 0.61x.
///         No price is moved, no capital is at risk, no transaction ordering is needed.
///         Passing = the attack fails (the unwind is refused, or the leg sells near fair).
contract RedTeamKeeperSwapRouteTest is RedTeamBase {
    uint256 constant Q96 = 2 ** 96;
    uint256 constant FEE_WETH = 5e18; // the WETH leg the engine pays out on close (gross)
    int24 constant ATTACKER_SPACING = 2000;

    SpacingSwapRouter spacing;
    uint256 fairPer1e18;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);

        // Fair price from the LP pool's own spot (token0 = WETH, token1 = USDC).
        uint256 s = poolWethUsdc.sqrtPriceX96();
        fairPer1e18 = Math.mulDiv(Math.mulDiv(1e18, s, Q96), s, Q96);

        spacing = new SpacingSwapRouter();
        spacing.setRate(address(weth), address(usdc), 100, fairPer1e18); // the honest LP pool
        spacing.setRate(address(weth), address(usdc), ATTACKER_SPACING, (fairPer1e18 * 6085) / 10_000); // the thief's bid
        usdc.mint(address(spacing), 10_000_000e6);

        // The deployed wiring, with the swap router that tells pools apart.
        swapAdapter = new AerodromeSwapAdapter(IAerodromeSwapRouter(address(spacing)));
        router = new StrategyRouter(
            registry,
            lpVenue,
            swapAdapter,
            IPermit2(address(permit2)),
            address(usdc),
            ILpVenue(address(directVenue)),
            ISwapAdapter(address(poolSwapAdapter)),
            ITokenMessengerV2(address(cctpMessenger)),
            CCTP_DOMAIN_SOLANA,
            CCTP_DOMAIN_HYPEREVM,
            address(0),
            address(0)
        );
    }

    function _openLp() internal returns (uint256 id) {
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
    }

    /// The keeper's unwind: a legal band with spot at its top edge, a quote at its bottom edge, and
    /// routeData naming `tickSpacing`.
    function _keeperUnwind(uint256 id, int24 tickSpacing, bool skewed) internal view returns (StrategyRouter.UnwindParams memory u) {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        u = _unwindP(address(cbbtc), ids, 0, 0);
        uint256 s = poolWethUsdc.sqrtPriceX96();
        if (skewed) {
            u.band = PriceBand({minSqrtPriceX96: uint160((s * 4) / 5 + 1), maxSqrtPriceX96: uint160(s)}); // exactly MAX_BAND_BPS wide
            u.swap = StrategyRouter.SwapQuote({
                quotedIn: 1e18,
                quotedOut: (fairPer1e18 * 6401) / 10_000, // implied sqrt ≈ 0.80006 × spot: inside the band
                maxSlippageBps: 500,
                routeData: abi.encode(tickSpacing)
            });
        } else {
            u.band = _band(poolWethUsdc, 1000);
            u.swap = StrategyRouter.SwapQuote({
                quotedIn: 1e18,
                quotedOut: fairPer1e18,
                maxSlippageBps: 100,
                routeData: abi.encode(tickSpacing)
            });
        }
    }

    function _grantProtection() internal {
        vm.prank(alice);
        acct.grant(
            keeper,
            _perm(address(router), StrategyRouter.unwind.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0)
        );
    }

    function test_keeperCannotSellTheLpLegIntoItsOwnPoolAtSixtyOnePercent() public {
        uint256 id = _openLp();
        assertGt(aaveVenue.healthFactor(address(acct)), 2e18, "the victim is healthy: nothing to protect");
        engine.setPendingFee(id, address(weth), FEE_WETH);
        _grantProtection();

        (bool ok,) = _keeperTry(
            keeper,
            acct,
            _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_keeperUnwind(id, ATTACKER_SPACING, true)))))
        );
        if (!ok) return; // refused: the attack fails
        uint256 wethSold = spacing.lastIn();
        uint256 usdcGot = spacing.lastOut();
        uint256 fairUsdc = (wethSold * fairPer1e18) / 1e18;
        // The documented keeper residual (RISKS §10/§13): the adapter's 5 % plus the 500-tick TWAP bound.
        assertGe(
            usdcGot,
            (fairUsdc * 9000) / 10_000,
            "a keeper key alone sold the victim's WETH leg at ~61% of fair into a pool it chose"
        );
    }

    /// Control: the honest keeper's unwind (LP pool's own spacing, a centred band, a fair quote)
    /// must keep working after any fix — on a position that NEEDS protecting. Re-issued 2026-11-27 for Next up
    /// item 10's health gate, which refuses a keeper unwind while the venue HF is at or over the repay rung's
    /// disarm (1.73 for this entry): cbBTC's price is scaled so the account's own HF reads 1.5 first, below the
    /// disarm and above liquidation. The rest of the control is unchanged.
    function test_control_honestKeeperUnwindStillWorks() public {
        uint256 id = _openLp();
        engine.setPendingFee(id, address(weth), FEE_WETH);
        _grantProtection();
        uint256 hf = aaveVenue.healthFactor(address(acct));
        (,,,,,, uint256 priceE8,,) = aave.reserves(address(cbbtc));
        aave.setPrice(address(cbbtc), (priceE8 * 15e17) / hf);
        uint256 hfNow = aaveVenue.healthFactor(address(acct));
        assertLt(hfNow, 173e16, "harness: the position needs protecting (below the repay rung's disarm)");
        assertGt(hfNow, 1e18, "harness: and is not yet liquidatable");
        (bool ok,) = _keeperTry(
            keeper,
            acct,
            _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_keeperUnwind(id, 100, false)))))
        );
        assertTrue(ok, "the honest keeper unwind must stay possible");
        assertEq(spacing.lastOut(), (spacing.lastIn() * fairPer1e18) / 1e18, "honest leg sold at fair");
    }
}
