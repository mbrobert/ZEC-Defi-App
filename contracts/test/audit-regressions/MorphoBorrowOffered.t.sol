// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MorphoBlueVenue} from "../../src/venues/MorphoBlueVenue.sol";
import {ICollateralVenue} from "../../src/interfaces/ICollateralVenue.sol";
import {MarketParams} from "../../src/interfaces/IMorphoBlue.sol";

/// @notice MASTER-PLAN Next up 126 — a Morpho venue lends only in a market the registry OFFERS there.
///
///   `supply` already refused an asset the registry does not route to this venue, or has disabled. The two borrow
///   paths did not: `borrow` (the router's `collateralAmount == 0` path) took the market with the most headroom among
///   ALL the venue's markets, and `borrowAgainst` only needed collateral in that market. Morpho's `supplyCollateral`
///   takes any `onBehalf` (VERIFIED-BASE-FACTS Addendum 36), so a stranger could put collateral into a market the
///   registry never offered here and pull the account's next borrow into it — a book the keeper values only venue-wide
///   and the router's keeper unwind refuses (the owner never opened with that asset).
///
///   Here the venue serves cbBTC and WETH; the registry routes only cbBTC to it (WETH stays on Aave), as the mainnet
///   venue serves cbBTC, WETH and cbZEC with only cbZEC routed.
contract MorphoBorrowOfferedRegressionTest is Fixture {
    function setUp() public override {
        super.setUp();
        _switchToMorpho(address(cbbtc));
        cbbtc.mint(address(acct), 2e8);
        // A stranger's donation: 100 WETH (≈ 3× the cbBTC market's room) into the account's WETH market on this venue.
        weth.mint(bob, 100e18);
        vm.startPrank(bob);
        weth.approve(address(morpho), type(uint256).max);
        morpho.supplyCollateral(morphoVenue.marketParamsOf(address(weth)), 100e18, address(acct), "");
        vm.stopPrank();
    }

    function _owes(bytes32 id) internal view returns (uint256 borrowShares) {
        (, uint128 shares,) = morpho.position(id, address(acct));
        borrowShares = shares;
    }

    function _supplyCbbtc() internal {
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.supply, (address(cbbtc), 1e8)));
    }

    function _expectRefused(bytes memory err, bytes memory data) internal {
        vm.prank(alice);
        vm.expectRevert(err);
        acct.execWithCallback(address(morphoVenue), 0, data);
    }

    function _borrowData(uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(ICollateralVenue.borrow, (address(usdc), amount));
    }

    function _borrowAgainstData(address asset, uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(ICollateralVenue.borrowAgainst, (asset, address(usdc), amount));
    }

    function test_126_borrowLandsInTheOfferedMarketNotTheDonatedOne() public {
        _supplyCbbtc();
        _ownerExec(address(morphoVenue), _borrowData(20_000e6));
        assertGt(_owes(morphoIdCbbtc), 0, "the debt is in the cbBTC market the registry offers here");
        assertEq(_owes(morphoIdWeth), 0, "nothing in the WETH market a stranger filled");
    }

    function test_126_onlyADonatedMarketHasCollateral_borrowRefused() public {
        _expectRefused(
            abi.encodeWithSelector(MorphoBlueVenue.NoCollateralPosition.selector, address(acct)), _borrowData(20_000e6)
        );
        assertEq(_owes(morphoIdWeth), 0);
    }

    function test_126_borrowAgainstADonatedUnofferedMarketRefused() public {
        _expectRefused(
            abi.encodeWithSelector(MorphoBlueVenue.AssetNotOffered.selector, address(weth), address(morphoVenue)),
            _borrowAgainstData(address(weth), 20_000e6)
        );
        assertEq(_owes(morphoIdWeth), 0);
    }

    function test_126_disabledAsset_noNewDebt_thenReenabled() public {
        _supplyCbbtc();
        vm.prank(registryOwner);
        registry.setEnabled(address(cbbtc), false, "incident pause");
        _expectRefused(
            abi.encodeWithSelector(MorphoBlueVenue.AssetNotOffered.selector, address(cbbtc), address(morphoVenue)),
            _borrowAgainstData(address(cbbtc), 20_000e6)
        );
        _expectRefused(
            abi.encodeWithSelector(MorphoBlueVenue.NoCollateralPosition.selector, address(acct)), _borrowData(20_000e6)
        );
        vm.prank(registryOwner);
        registry.setEnabled(address(cbbtc), true, "");
        _ownerExec(address(morphoVenue), _borrowAgainstData(address(cbbtc), 20_000e6));
        assertGt(_owes(morphoIdCbbtc), 0, "re-enabled: lends again");
    }

    function test_126_previousVenue_noNewDebt_exitsStillWork() public {
        _supplyCbbtc();
        _ownerExec(address(morphoVenue), _borrowAgainstData(address(cbbtc), 20_000e6));
        // cbBTC moves back to Aave: this venue becomes a previous venue for it.
        address feed = registry.config(address(cbbtc)).priceFeed;
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbbtc), address(aaveVenue), feed);
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.prank(registryOwner);
        registry.acceptVenue(address(cbbtc));
        _expectRefused(
            abi.encodeWithSelector(MorphoBlueVenue.AssetNotOffered.selector, address(cbbtc), address(morphoVenue)),
            _borrowAgainstData(address(cbbtc), 1_000e6)
        );
        // The exit is untouched: repay everything, then take the collateral home.
        usdc.mint(address(acct), 1_000e6); // interest accrued over the timelock
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.repay, (address(usdc), type(uint256).max)));
        assertEq(_owes(morphoIdCbbtc), 0, "repaid on the previous venue");
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.withdraw, (address(cbbtc), type(uint256).max)));
        assertEq(morphoVenue.collateral(address(acct), address(cbbtc)), 0, "withdrawn from the previous venue");
    }

    function test_126_throughTheRouter_aNoCollateralBorrowOnlyOpenLandsInTheOfferedMarket() public {
        _supplyCbbtc();
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = 0;
        p.permit = StrategyRouter.Permit2Pull({nonce: 1, deadline: block.timestamp + 20 minutes, signature: bytes("")});
        p.borrowAmount = 20_000e6;
        p.deadline = block.timestamp + 15 minutes;
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p)));
        assertGt(_owes(morphoIdCbbtc), 0, "the router's borrow went to the cbBTC market");
        assertEq(_owes(morphoIdWeth), 0, "and not into the donated WETH market");
    }

    /// Control: what the venue lends against is unchanged for an offered, enabled market.
    function test_126_control_offeredMarketBorrowAgainstWorks() public {
        _supplyCbbtc();
        _ownerExec(address(morphoVenue), _borrowAgainstData(address(cbbtc), 20_000e6));
        MarketParams memory mp = morphoVenue.marketParamsOf(address(cbbtc));
        assertEq(mp.collateralToken, address(cbbtc));
        assertGt(_owes(morphoIdCbbtc), 0);
    }
}
