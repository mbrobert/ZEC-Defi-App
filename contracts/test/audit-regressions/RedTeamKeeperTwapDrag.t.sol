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
import {TickMath} from "../../src/libraries/TickMath.sol";

/// @notice The Slipstream SwapRouter resolves its pool from (tokenIn, tokenOut, tickSpacing) by
///         CREATE2, so a different tickSpacing is a different pool. This double keeps one rate per
///         tickSpacing: 100 is the honest LP pool (fair price); 2000 is a pool the attacker created
///         (Slipstream pool creation is permissionless) holding only a USDC bid at 61 % of fair.
contract DragSpacingSwapRouter is IAerodromeSwapRouter {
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

/// @notice RT-20261124-30. 4bd05dd's RISKS §10/§13 call ~92 % of fair the keeper's worst case and deleted the
///         sentence about a keeper holding a pool off price for minutes. Every bound it adds (route, quote within
///         1 % of slot0, 200 bps slippage) and the TWAP guard (500 ticks of the pool's own 300 s average) measure
///         against the LP pool itself, so a keeper key that drags the average for one window sells below 92 %.
///         The code is not the defect: the documented worst case is. Passing = the sale stays at or above 92 %.
contract RedTeamKeeperTwapDragTest is RedTeamBase {
    uint256 constant Q96 = 2 ** 96;
    uint256 constant FEE_WETH = 5e18; // the WETH leg the engine pays out on close (gross)
    int24 constant ATTACKER_SPACING = 2000;

    DragSpacingSwapRouter spacing;
    uint256 fairPer1e18;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);

        // Fair price from the LP pool's own spot (token0 = WETH, token1 = USDC).
        uint256 s = poolWethUsdc.sqrtPriceX96();
        fairPer1e18 = Math.mulDiv(Math.mulDiv(1e18, s, Q96), s, Q96);

        spacing = new DragSpacingSwapRouter();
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

    /// The documented worst case after 4bd05dd is ~92 % of fair (RISKS §10/§13). A keeper key that held the
    /// pool ~5 % low for one 300 s window has dragged the TWAP; spot can then sit 500 ticks under that average.
    function test_keeperSaleStaysAboveTheDocumentedNinetyTwoPercent() public {
        uint256 id = _openLp();
        engine.setPendingFee(id, address(weth), FEE_WETH);
        _grantProtection();

        int24 dragged = TICK_WETH_USDC - 500; // the 300 s average after one held window
        int24 spotTick = TICK_WETH_USDC - 1000; // spot 500 ticks under that average: the guard passes
        poolWethUsdc.setTwapTick(dragged);
        poolWethUsdc.setTick(spotTick);
        poolWethUsdc.setSqrtPrice(TickMath.getSqrtRatioAtTick(spotTick));
        uint256 s = poolWethUsdc.sqrtPriceX96();
        uint256 spotPer1e18 = Math.mulDiv(Math.mulDiv(1e18, s, Q96), s, Q96);
        // The LP pool itself fills at the adapter floor the bound allows (quote at spot, 200 bps), plus one bp.
        spacing.setRate(address(weth), address(usdc), 100, (spotPer1e18 * 9801) / 10_000); // just above the 200 bps floor

        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        StrategyRouter.UnwindParams memory u = _unwindP(address(cbbtc), ids, 0, 0);
        u.band = _band(poolWethUsdc, 1000);
        u.swap = StrategyRouter.SwapQuote({quotedIn: 1e18, quotedOut: spotPer1e18, maxSlippageBps: 200, routeData: abi.encode(int24(100))});
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
        if (!ok) return; // refused: the documented bound holds
        uint256 fairUsdc = (spacing.lastIn() * fairPer1e18) / 1e18;
        assertGe(
            spacing.lastOut(),
            (fairUsdc * 9200) / 10_000,
            "a keeper key that dragged the TWAP for one window sold the leg below the ~92% RISKS calls the worst case"
        );
    }
}
