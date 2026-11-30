// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MorphoBlueVenue} from "../../src/venues/MorphoBlueVenue.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {IMorphoBlue} from "../../src/interfaces/IMorphoBlue.sol";

/// @notice MASTER-PLAN Next up 125 — two venues over the same Morpho market id read ONE book.
///
///   Morpho keys a position by (market id, account), and a `MorphoBlueVenue` is only the account's view of it: a second
///   venue built over the same market ids (a redeployed venue the registry moves an asset to) reports the same debt and
///   collateral as the first, now listed in `previousVenues`. The router's repay leg read every venue's debt once,
///   before paying any: after the first venue cleared the shared book, the second was still "owed" its stale figure,
///   and its `repay` reverted `NothingToRepay` — the whole exit with it, whenever the account held more USDC than the
///   debt (a Close after an LP leg came home, a keeper's last resort).
contract SharedMorphoBookRegressionTest is Fixture {
    uint256 constant ONE_CBBTC = 1e8;
    uint256 constant BORROW = 30_000e6;

    MorphoBlueVenue internal morphoVenue2;

    function setUp() public override {
        super.setUp();
        cbbtc.mint(alice, 10e8);
        vm.prank(alice);
        cbbtc.approve(address(permit2), type(uint256).max);

        // The account borrows on the Morpho venue…
        _switchToMorpho(address(cbbtc));
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (_borrowOnly(ONE_CBBTC, BORROW, 1))));
        // …and the registry moves cbBTC to a second venue over the SAME Morpho markets.
        morphoVenue2 = new MorphoBlueVenue(
            IMorphoBlue(address(morpho)), ICollateralRegistry(address(registry)), address(usdc), _morphoIds()
        );
        address feed = registry.config(address(cbbtc)).priceFeed;
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbbtc), address(morphoVenue2), feed);
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.prank(registryOwner);
        registry.acceptVenue(address(cbbtc));
    }

    function _borrowOnly(uint256 collateral, uint256 borrow_, uint256 nonce)
        internal
        view
        returns (StrategyRouter.BorrowOnlyParams memory p)
    {
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = collateral;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: nonce,
            deadline: block.timestamp + 20 minutes,
            signature: _signPermit(address(cbbtc), collateral, nonce, block.timestamp + 20 minutes, address(acct))
        });
        p.borrowAmount = borrow_;
        p.deadline = block.timestamp + 15 minutes;
    }

    function _close(uint256 repayAmount, uint256 withdrawAmount) internal view returns (StrategyRouter.UnwindParams memory u) {
        u.collateralAsset = address(cbbtc);
        u.positionIds = new uint256[](0);
        u.band = _band(poolWethUsdc, 1000);
        u.swap = StrategyRouter.SwapQuote({quotedIn: 0, quotedOut: 0, maxSlippageBps: 0, routeData: ""});
        u.repayAmount = repayAmount;
        u.withdrawAmount = withdrawAmount;
        u.deadline = block.timestamp + 15 minutes;
    }

    function test_125_bothVenuesReadTheOneBook() public view {
        uint256 d = morphoVenue.debt(address(acct), address(usdc));
        assertGt(d, BORROW, "interest accrued over the timelock");
        assertEq(morphoVenue2.debt(address(acct), address(usdc)), d, "the second venue reads the same debt");
        assertEq(morphoVenue2.collateral(address(acct), address(cbbtc)), ONE_CBBTC, "and the same collateral");
    }

    /// The owner's Close with USDC to spare (an LP leg came home with more than the debt): repay everything, take the
    /// collateral home. Both venues are in the exit list; the first clears the book, the second has nothing left.
    function test_125_closeWithUsdcToSpare_repaysOnceAndReturnsTheCollateral() public {
        usdc.mint(address(acct), 5_000e6);
        uint256 d = morphoVenue.debt(address(acct), address(usdc));
        bytes memory ret = _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_close(type(uint256).max, type(uint256).max))));
        (, uint256 repaid, uint256 withdrawn,) = abi.decode(ret, (uint256, uint256, uint256, uint256));
        assertEq(repaid, d, "the one book repaid once");
        assertEq(withdrawn, ONE_CBBTC, "the collateral came home");
        assertEq(morphoVenue.debt(address(acct), address(usdc)), 0);
        assertEq(morphoVenue2.debt(address(acct), address(usdc)), 0);
        assertEq(cbbtc.balanceOf(address(acct)), ONE_CBBTC);
    }

    /// The keeper's repay rung shape (repay everything held, no withdrawal) with USDC to spare.
    function test_125_repayAllHeldWithUsdcToSpare_doesNotRevert() public {
        usdc.mint(address(acct), 5_000e6);
        uint256 d = morphoVenue.debt(address(acct), address(usdc));
        bytes memory ret = _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_close(type(uint256).max, 0))));
        (, uint256 repaid,,) = abi.decode(ret, (uint256, uint256, uint256, uint256));
        assertEq(repaid, d);
        assertEq(morphoVenue2.debt(address(acct), address(usdc)), 0);
    }

    /// The old venue says it is off: once the current venue has cleared the shared book there is nothing left for the
    /// old one, so its switch is never reached (before the fix it reverted `VenueDisabled` on the stale figure).
    function test_125_offPreviousVenueOverAClearedBook_isSkipped() public {
        usdc.mint(address(acct), 5_000e6);
        vm.mockCall(address(morphoVenue), abi.encodeWithSignature("enabled()"), abi.encode(false));
        bytes memory ret = _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_close(type(uint256).max, type(uint256).max))));
        (, uint256 repaid, uint256 withdrawn,) = abi.decode(ret, (uint256, uint256, uint256, uint256));
        assertGt(repaid, BORROW);
        assertEq(withdrawn, ONE_CBBTC);
        assertEq(morphoVenue2.debt(address(acct), address(usdc)), 0);
    }

    /// A partial repay lands once, on the shared book, and stops — as before the fix.
    function test_125_partialRepay_landsOnceOnTheSharedBook() public {
        uint256 d = morphoVenue.debt(address(acct), address(usdc));
        bytes memory ret = _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_close(10_000e6, 0))));
        (, uint256 repaid,,) = abi.decode(ret, (uint256, uint256, uint256, uint256));
        assertEq(repaid, 10_000e6);
        assertApproxEqAbs(morphoVenue2.debt(address(acct), address(usdc)), d - 10_000e6, 1);
    }
}
