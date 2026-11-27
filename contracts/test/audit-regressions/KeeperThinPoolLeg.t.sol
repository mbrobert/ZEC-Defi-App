// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MockCLPool} from "../mocks/MockCLPool.sol";
import {MockAerodromeSwapRouter} from "../mocks/MockAerodromeSwapRouter.sol";
import {AerodromeSwapAdapter} from "../../src/swap/AerodromeSwapAdapter.sol";
import {SlipstreamPoolSwapAdapter} from "../../src/swap/SlipstreamPoolSwapAdapter.sol";
import {Vm} from "forge-std/Vm.sol";

/// @notice Next up 9 (fresh-eyes review of `4bd05dd`, Medium; fix chosen by the founder 2026-11-26).
///         Since RT-20261124-6 a keeper's leg sale is held to the LP pool's live price with at most
///         KEEPER_MAX_SLIPPAGE_BPS (200) below its quote, and `unwind` closes whole positions. A leg that
///         is a large share of a thin pool moves the price by more than that on its own, so the swap
///         reverted and took the whole PROTECTIVE unwind with it, on every retry. Now, on the keeper path
///         only, a leg whose swap fails is kept in the account, unsold (`KeeperLegKept`), and the unwind
///         repays with the USDC it has. Every price check before the swap still refuses by name; the
///         owner's own Close still reverts so the owner sees why.
contract KeeperThinPoolLegTest is RedTeamBase {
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

    /// A WETH/USDC engine LP with a WETH fee leg, and the keeper's unwind grant for USDC and WETH.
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

    /// The keeper's honest unwind: quote at spot, the router's 200 bps cap, the LP pool's spacing, repay all.
    function _u(uint256 id, uint256 quotedOut) internal view returns (StrategyRouter.UnwindParams memory u) {
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        u = _unwindP(address(cbbtc), ids, type(uint256).max, 0);
        u.band = _band(poolWethUsdc, 1000);
        u.swap = StrategyRouter.SwapQuote({quotedIn: 1e18, quotedOut: quotedOut, maxSlippageBps: 200, routeData: abi.encode(int24(100))});
    }

    /// The thin pool: selling the leg fills `impactBps` worse than the quote (the WETH→USDC rate drops).
    function _thinPool(uint256 impactBps) internal {
        aeroRouter.setRealRevert(true); // the verified router's own refusal, Error("Too little received")
        (uint256 num, uint256 den) = aeroRouter.rates(address(weth), address(usdc));
        aeroRouter.setRate(address(weth), address(usdc), num * (10_000 - impactBps), den * 10_000);
    }

    function _keeper(StrategyRouter.UnwindParams memory u) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
    }

    // ------------------------------------------------------------ the fix

    /// Before: the 3 % fill misses the 2 % floor, the swap reverts and so does the whole protective unwind.
    /// After: the WETH stays in the account, unsold; the debt is repaid with the USDC the close produced.
    function test_keeper_thinPool_keepsTheLeg_andStillRepays() public {
        uint256 id = _wethPosition();
        uint256 quote = _spotOut0(poolWethUsdc, 1e18);
        _thinPool(300);
        uint256 debtBefore = aaveVenue.debt(address(acct), address(usdc));
        uint256 wethBefore = weth.balanceOf(address(acct));
        uint256 routerUsdc = usdc.balanceOf(address(router));
        uint256 routerWeth = weth.balanceOf(address(router));

        vm.expectEmit(true, true, false, false, address(router));
        emit StrategyRouter.KeeperLegKept(address(acct), address(weth), 0, bytes4(0));
        (bool ok, bytes4 sel) = _keeper(_u(id, quote));
        assertTrue(ok, string(abi.encodePacked("the protective unwind lands: ", sel)));

        assertGt(weth.balanceOf(address(acct)), wethBefore, "the leg is in the ACCOUNT, unsold");
        assertLt(aaveVenue.debt(address(acct), address(usdc)), debtBefore, "the debt was repaid with the rest");
        assertEq(weth.balanceOf(keeper), 0);
        assertEq(usdc.balanceOf(keeper), 0);
        assertEq(usdc.balanceOf(address(router)), routerUsdc, "the router holds nothing");
        assertEq(weth.balanceOf(address(router)), routerWeth, "the router holds nothing");
        (, uint256 wethSpent) = acct.tokenBudgetOf(keeper, address(router), StrategyRouter.unwind.selector, address(weth));
        // A sold leg charges the whole fee leg (5 WETH: the close's 0.5 plus the swap's 4.5); a kept one only
        // the close's part — the swap's charge on the kept amount rolled back with the swap.
        uint256 kept = weth.balanceOf(address(acct)) - wethBefore;
        assertEq(wethSpent, WETH_FEE - kept, "the failed swap's charge on the WETH budget rolled back with it");
    }

    /// The event names the account, the token, the amount kept (what the account gained) and why: the
    /// swap's own revert selector (here the router's refusal to fill under the floor).
    function test_keeper_keptLeg_recordsTheSwapsRevert() public {
        uint256 id = _wethPosition();
        uint256 quote = _spotOut0(poolWethUsdc, 1e18);
        _thinPool(300);
        uint256 wethBefore = weth.balanceOf(address(acct));
        vm.recordLogs();
        (bool ok,) = _keeper(_u(id, quote));
        assertTrue(ok);
        bytes32 topic = keccak256("KeeperLegKept(address,address,uint256,bytes4)");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 seen;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(router) || logs[i].topics[0] != topic) continue;
            seen++;
            assertEq(address(uint160(uint256(logs[i].topics[1]))), address(acct));
            assertEq(address(uint160(uint256(logs[i].topics[2]))), address(weth));
            (uint256 amount, bytes4 reason) = abi.decode(logs[i].data, (uint256, bytes4));
            assertEq(amount, weth.balanceOf(address(acct)) - wethBefore, "the amount kept is what the account holds");
            assertEq(reason, bytes4(0x08c379a0), "the verified router's Error(string) refusal");
        }
        assertEq(seen, 1, "one leg kept, said once");
    }

    /// The owner's own Close is not caught: a swap that misses the owner's floor still reverts, so the
    /// owner sees the refusal and chooses a wider band or a smaller close.
    function test_owner_thinPool_stillReverts() public {
        uint256 id = _wethPosition();
        uint256 quote = _spotOut0(poolWethUsdc, 1e18);
        _thinPool(300);
        vm.prank(alice);
        (bool ok,) = address(acct).call(
            abi.encodeCall(OilskinAccount.execWithCallback, (address(router), 0, abi.encodeCall(StrategyRouter.unwind, (_u(id, quote)))))
        );
        assertFalse(ok, "the owner's unwind reverts on the swap's floor, as before");
    }

    /// Every price check that runs before the swap still refuses by name: the catch is not reachable
    /// with a quote the router would not accept.
    function test_keeper_priceChecksBeforeTheSwap_stillRefuse() public {
        uint256 id = _wethPosition();
        uint256 quote = _spotOut0(poolWethUsdc, 1e18);
        _thinPool(300);
        (bool ok, bytes4 sel) = _keeper(_u(id, (quote * 98) / 100));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperQuoteOffSpot.selector, "a quote under spot is still refused");
        StrategyRouter.UnwindParams memory u = _u(id, quote);
        u.swap.maxSlippageBps = 300;
        (ok, sel) = _keeper(u);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperSlippageAboveCap.selector, "slippage above the cap is still refused");
        u = _u(id, quote);
        u.swap.routeData = abi.encode(int24(2000));
        (ok, sel) = _keeper(u);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.RouteNotLpPool.selector, "another pool is still refused");
    }

    /// The account's own refusals are not absorbed as a thin pool: a grant with no budget for the leg's
    /// token still reverts the keeper's unwind by name (GrantShape G1b/G1c), thin pool or not.
    function test_keeper_grantWithoutTheLegToken_stillRefusedByName() public {
        uint256 id = _wethPosition();
        vm.prank(alice);
        acct.grant(keeper, _perm(address(router), StrategyRouter.unwind.selector, _limits1(address(usdc), 60_000e6), 0));
        _thinPool(300);
        (bool ok, bytes4 sel) = _keeper(_u(id, _spotOut0(poolWethUsdc, 1e18)));
        assertFalse(ok, "a budget refusal is not a kept leg");
        assertEq(sel, OilskinAccount.TokenNotBudgeted.selector);
    }

    /// Only the market refusing the price keeps a leg: a swap that fails for any other reason (here the
    /// router has no rate for the pair) still reverts the keeper's unwind with its own error.
    function test_keeper_otherSwapFailure_stillReverts() public {
        uint256 id = _wethPosition();
        uint256 quote = _spotOut0(poolWethUsdc, 1e18);
        aeroRouter.setRate(address(weth), address(usdc), 0, 0);
        (bool ok, bytes4 sel) = _keeper(_u(id, quote));
        assertFalse(ok, "not a thin pool: not kept");
        assertEq(sel, MockAerodromeSwapRouter.NoRate.selector);
    }

    /// The adapter's own floor refusal (`InsufficientOutput`, a router that under-delivers) is a price
    /// refusal too, and keeps the leg.
    function test_keeper_adapterFloorRefusal_keepsTheLeg() public {
        uint256 id = _wethPosition();
        uint256 quote = _spotOut0(poolWethUsdc, 1e18);
        aeroRouter.setShortPayBps(300);
        uint256 wethBefore = weth.balanceOf(address(acct));
        (bool ok,) = _keeper(_u(id, quote));
        assertTrue(ok);
        assertGt(weth.balanceOf(address(acct)), wethBefore);
    }

    /// A keeper quote far ABOVE spot is refused too (both sides since this fix): its floor could never be
    /// met, and a failed keeper swap keeps the leg, so an overpriced quote would leave a deep pool's leg
    /// unsold on purpose.
    function test_keeper_quoteFarAboveSpot_refused() public {
        uint256 id = _wethPosition();
        (bool ok, bytes4 sel) = _keeper(_u(id, (_spotOut0(poolWethUsdc, 1e18) * 102) / 100));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperQuoteOffSpot.selector);
    }

    /// The selectors the router treats as a price refusal are the adapters' own.
    function test_slippageRefusalSelectors_areTheAdaptersOwn() public pure {
        bytes4 insufficient = bytes4(keccak256("InsufficientOutput(uint256,uint256)"));
        assertEq(insufficient, AerodromeSwapAdapter.InsufficientOutput.selector);
        assertEq(insufficient, SlipstreamPoolSwapAdapter.InsufficientOutput.selector);
        assertEq(bytes4(keccak256("PartialFill(uint256,uint256)")), SlipstreamPoolSwapAdapter.PartialFill.selector);
        // The verified router's revert data, as read on Base (VERIFIED-BASE-FACTS Addendum 28).
        assertEq(
            abi.encodeWithSignature("Error(string)", "Too little received"),
            hex"08c379a000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000013546f6f206c6974746c6520726563656976656400000000000000000000000000"
        );
    }

    /// A fill inside the cap is sold as before; nothing is kept.
    function test_keeper_impactInsideTheCap_sellsAsBefore() public {
        uint256 id = _wethPosition();
        uint256 quote = _spotOut0(poolWethUsdc, 1e18);
        _thinPool(100);
        uint256 wethBefore = weth.balanceOf(address(acct));
        vm.recordLogs();
        (bool ok,) = _keeper(_u(id, quote));
        assertTrue(ok);
        assertEq(weth.balanceOf(address(acct)), wethBefore, "the WETH leg was sold");
        bytes32 topic = keccak256("KeeperLegKept(address,address,uint256,bytes4)");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) assertTrue(logs[i].topics[0] != topic, "no leg kept");
    }
}
