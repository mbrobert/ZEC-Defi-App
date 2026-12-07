// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {RedTeamBase} from "./RedTeamBase.sol";
import {RedTeamFakeAccount} from "./RedTeamMocks.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {ILpVenue, LpOpenParams, PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {SlipstreamLpVenue} from "../../src/venues/SlipstreamLpVenue.sol";
import {SlipstreamPoolSwapAdapter} from "../../src/swap/SlipstreamPoolSwapAdapter.sol";
import {AerodromeSwapAdapter} from "../../src/swap/AerodromeSwapAdapter.sol";
import {TickMath} from "../../src/libraries/TickMath.sol";
import {Permission} from "../../src/interfaces/IOilskinAccount.sol";
import {exitVenuesHash} from "../ExitVenuesHash.sol";

/// @notice Red team 2026-11-21, theme 5: the router and the LP venues (direct Slipstream venue).
contract RedTeamRouterLpTest is RedTeamBase {
    uint256 constant Q96 = 2 ** 96;
    uint256 constant PIPS = 1_000_000;
    uint256 constant DEPOSIT = 10_000e6;

    function _openD() internal returns (uint256 id) {
        usdc.mint(address(acct), DEPOSIT);
        LpOpenParams memory p = _openParams(POOL_ID_DIRECT, DEPOSIT, 0, poolCbzecUsdc);
        id = abi.decode(_ownerExec(address(directVenue), abi.encodeCall(ILpVenue.open, (p))), (uint256));
    }

    function _ids(uint256 id) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = id;
    }

    function _mockOut(uint256 amountIn) internal view returns (uint256) {
        uint256 sqrtP = poolCbzecUsdc.sqrtPriceX96();
        uint256 net = Math.mulDiv(amountIn, PIPS - poolCbzecUsdc.fee(), PIPS);
        return Math.mulDiv(Math.mulDiv(net, Q96, sqrtP), Q96, sqrtP);
    }

    function _unwindD(uint256[] memory ids) internal view returns (StrategyRouter.UnwindParams memory u) {
        u = _unwindP(address(cbbtc), ids, 0, 0);
        u.band = _band(poolCbzecUsdc, 1000);
        u.swap = StrategyRouter.SwapQuote({quotedIn: 1e8, quotedOut: _mockOut(1e8), maxSlippageBps: 100, routeData: abi.encode(int24(200))});
    }

    function _grantUnwind() internal {
        Permission memory p = _perm(address(router), StrategyRouter.unwind.selector, _limits2(address(usdc), 1e12, address(cbzec), 1e12), 0);
        vm.prank(alice);
        acct.grant(keeper, p);
        bytes32 listHash = exitVenuesHash(registry, address(cbbtc)); // read before the prank: a staticcall uses it up
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), listHash)));
    }

    // ------------------------------------------------------------ ownership

    function test_strangerAccount_cannotCloseAliceLp() public {
        uint256 id = _openD();
        OilskinAccount bobAcct = OilskinAccount(payable(factory.createAccount(bob)));
        bytes memory data = abi.encodeCall(ILpVenue.closeMany, (_ids(id), _band(poolCbzecUsdc, 1000)));
        vm.prank(bob);
        bytes memory ret = bobAcct.execWithCallback(address(directVenue), 0, data);
        (,,, uint256[] memory failed) = abi.decode(ret, (uint256, uint256, uint256, uint256[]));
        assertEq(failed.length, 1);
        assertTrue(gaugeCbzec.stakedContains(address(acct), id), "still alice's, still staked");
    }

    function test_fakeAccount_throughTheRouter_closesNothingOfAlices() public {
        uint256 id = _openD();
        RedTeamFakeAccount fake = new RedTeamFakeAccount(alice);
        fake.run(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindD(_ids(id)))));
        assertTrue(gaugeCbzec.stakedContains(address(acct), id));
        assertEq(usdc.balanceOf(address(fake)), 0);
        assertEq(cbzec.balanceOf(address(fake)), 0);
    }

    function test_fakeAccount_cannotReplayAlicesPermit2Signature() public {
        RedTeamFakeAccount fake = new RedTeamFakeAccount(alice);
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: 9,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, 9, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = BORROW;
        p.deadline = block.timestamp + 10 minutes;
        vm.expectRevert();
        fake.run(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p)));
        assertEq(cbbtc.balanceOf(alice), 10e8);
    }

    // ------------------------------------------------------------ bands and quotes

    function test_bandWiderThanTheCap_refused() public {
        uint256 id = _openD();
        uint256 sp = poolCbzecUsdc.sqrtPriceX96();
        PriceBand memory wide = PriceBand({minSqrtPriceX96: uint160(sp * 8 / 10), maxSqrtPriceX96: uint160(sp * 12 / 10)});
        vm.prank(alice);
        try acct.execWithCallback(address(directVenue), 0, abi.encodeCall(ILpVenue.closeMany, (_ids(id), wide))) {
            fail();
        } catch (bytes memory r) {
            assertEq(_sel(r), SlipstreamLpVenue.BandTooWide.selector);
        }
    }

    function test_bandThatExcludesSpot_refused() public {
        uint256 id = _openD();
        uint256 sp = poolCbzecUsdc.sqrtPriceX96();
        PriceBand memory off = PriceBand({minSqrtPriceX96: uint160(sp * 105 / 100), maxSqrtPriceX96: uint160(sp * 110 / 100)});
        vm.prank(alice);
        try acct.execWithCallback(address(directVenue), 0, abi.encodeCall(ILpVenue.closeMany, (_ids(id), off))) {
            fail();
        } catch (bytes memory r) {
            assertEq(_sel(r), SlipstreamLpVenue.PriceOutOfBand.selector);
        }
    }

    function test_keeperDishonestQuote_outsideItsOwnBand_refused() public {
        uint256 id = _openD();
        _grantUnwind();
        StrategyRouter.UnwindParams memory u = _unwindD(_ids(id));
        u.swap.quotedOut = u.swap.quotedOut / 2; // claims cbZEC is worth half: floor halved
        // Next up 10: a keeper closes LP only for an account that owes, under its repay rung's disarm
        _openBorrowOnly(1);
        _stressForKeeper();
        (bool ok, bytes4 s) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
        assertFalse(ok);
        assertEq(s, StrategyRouter.QuoteOutsideBand.selector);
        assertTrue(gaugeCbzec.stakedContains(address(acct), id));
    }

    /// RC-2 (Medium, keeper-key compromise; FIXED 2026-11-22 by KeeperTwapGuard): the close's band is checked only against the pool's
    /// SPOT `slot0`, and the keeper chooses the band. A keeper that moves spot in the same
    /// transaction (an EIP-7702-delegated keeper EOA, or a bundle) sets the band and the quote
    /// around the moved price: every check passes, the principal comes out at the manipulated
    /// price with zero `amountMin`, and the non-USDC leg is sold there. Here spot is ~20 % off the
    /// pool TWAP and the close goes through. RISKS.md section 10 says a keeper-chosen quote
    /// "cannot drive the swap floor below the market"; that holds only if the keeper cannot move
    /// the market. Passing = the close is refused. This test failed before the guard.
    function test_RC2_keeperCannotCloseAtASpotFarFromTwap() public {
        uint256 id = _openD();
        _grantUnwind();
        poolCbzecUsdc.setTwapTick(TICK_CBZEC_USDC); // the honest time-weighted price
        int24 moved = TICK_CBZEC_USDC + 1800; // about +19.7 % in price, in one block
        poolCbzecUsdc.setSqrtPrice(TickMath.getSqrtRatioAtTick(moved));
        poolCbzecUsdc.setTick(moved);
        StrategyRouter.UnwindParams memory u = _unwindD(_ids(id)); // band and quote follow spot
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
        assertFalse(ok, "a keeper close at a spot 20% from TWAP was accepted");
    }

    /// RC-2, the other side: inside the bound the keeper's close still goes through, so the guard
    /// refuses a manipulated price and not an ordinary move.
    function test_RC2_keeperClosesWhenSpotIsWithinTheTwapBound() public {
        uint256 id = _openD();
        _grantUnwind();
        poolCbzecUsdc.setTwapTick(TICK_CBZEC_USDC);
        int24 moved = TICK_CBZEC_USDC + 400; // about +4.1 %, inside the 500-tick bound
        poolCbzecUsdc.setSqrtPrice(TickMath.getSqrtRatioAtTick(moved));
        poolCbzecUsdc.setTick(moved);
        StrategyRouter.UnwindParams memory u = _unwindD(_ids(id));
        // Next up 10: a keeper closes LP only for an account that owes, under its repay rung's disarm
        _openBorrowOnly(1);
        _stressForKeeper();
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
        assertTrue(ok, "a keeper close 400 ticks from the average must still work");
    }

    /// RC-2 does not bind the owner: their band is their own bound on their own trade, and nothing
    /// may stand between an owner and their exit.
    function test_RC2_ownerCanStillCloseFarFromTwap() public {
        uint256 id = _openD();
        poolCbzecUsdc.setTwapTick(TICK_CBZEC_USDC);
        int24 moved = TICK_CBZEC_USDC + 1800;
        poolCbzecUsdc.setSqrtPrice(TickMath.getSqrtRatioAtTick(moved));
        poolCbzecUsdc.setTick(moved);
        StrategyRouter.UnwindParams memory u = _unwindD(_ids(id));
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
        assertFalse(gaugeCbzec.stakedContains(address(acct), id), "the owner's close went through");
    }

    // ------------------------------------------------------------ swap adapters

    function test_adapterCallback_strangerOrIdlePool_refused() public {
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(SlipstreamPoolSwapAdapter.NotPool.selector, mallory));
        poolSwapAdapter.uniswapV3SwapCallback(1e6, 1e6, "");
        vm.prank(address(poolCbzecUsdc));
        vm.expectRevert(SlipstreamPoolSwapAdapter.NoSwapInFlight.selector);
        poolSwapAdapter.uniswapV3SwapCallback(1e6, 1e6, "");
    }

    function test_adapters_slippageAboveCap_refused() public {
        vm.expectRevert(abi.encodeWithSelector(SlipstreamPoolSwapAdapter.SlippageTooHigh.selector, uint16(501), uint16(500)));
        poolSwapAdapter.minOutFor(1e8, 1e8, 1_000e6, 501);
        vm.expectRevert();
        swapAdapter.minOutFor(1e18, 1e18, 2_000e6, 501);
    }

    function test_adapter_zeroQuote_refused() public {
        vm.expectRevert(SlipstreamPoolSwapAdapter.ZeroQuote.selector);
        poolSwapAdapter.minOutFor(1e8, 0, 1_000e6, 100);
    }

    // ------------------------------------------------------------ amounts and deadlines

    function test_openLpOnly_zeroShortAndExpired_refused() public {
        StrategyRouter.LpOnlyParams memory p = StrategyRouter.LpOnlyParams({
            usdcAmount: 0,
            poolId: POOL_ID_DIRECT,
            rangeWidthBps: 1500,
            rebalanceDelay: 12 hours,
            autoCompound: true,
            band: _band(poolCbzecUsdc, 1000),
            deadline: block.timestamp + 10 minutes
        });
        bytes4[3] memory want = [StrategyRouter.ZeroAmount.selector, StrategyRouter.UsdcShort.selector, StrategyRouter.Expired.selector];
        for (uint256 i = 0; i < 3; i++) {
            if (i == 1) p.usdcAmount = 1e6; // the account holds none
            if (i == 2) p.deadline = block.timestamp - 1;
            vm.prank(alice);
            try acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.openLpOnly, (p))) {
                fail();
            } catch (bytes memory r) {
                assertEq(_sel(r), want[i]);
            }
        }
    }

    function test_unknownPoolId_refused() public {
        StrategyRouter.LpOnlyParams memory p = StrategyRouter.LpOnlyParams({
            usdcAmount: 1e6,
            poolId: keccak256("attacker-pool"),
            rangeWidthBps: 1500,
            rebalanceDelay: 12 hours,
            autoCompound: true,
            band: _band(poolCbzecUsdc, 1000),
            deadline: block.timestamp + 10 minutes
        });
        usdc.mint(address(acct), 1e6);
        vm.prank(alice);
        try acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.openLpOnly, (p))) {
            fail();
        } catch (bytes memory r) {
            assertEq(_sel(r), StrategyRouter.UnknownPool.selector);
        }
    }

    function test_fixedWithdrawAboveHeld_refusedNotSilentlyShort() public {
        _openBorrowOnly(1);
        vm.prank(alice);
        try acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, COLLATERAL + 1)))) {
            fail();
        } catch (bytes memory r) {
            assertEq(_sel(r), StrategyRouter.CollateralShort.selector);
        }
    }

    function test_borrowAboveTheFloor_refused() public {
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: 3,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, 3, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 55_000e6; // LTV ~69 %: HF ~1.13, under the 1.25 floor
        p.deadline = block.timestamp + 10 minutes;
        vm.prank(alice);
        vm.expectRevert();
        acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.openBorrowOnly, (p)));
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0);
    }
}
