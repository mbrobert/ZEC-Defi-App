// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {RedTeamEvilVenue} from "../redteam/RedTeamMocks.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {AaveV3Venue} from "../../src/venues/AaveV3Venue.sol";
import {IPoolAddressesProvider} from "../../src/interfaces/IAaveV3.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";

/// RT-20261124-7 (Next up 44): the keeper's allowance on an asset is bound to the asset's exit venues as they stood
/// when the owner allowed it. Any accepted change refuses the keeper until the owner allows the asset again.
contract KeeperVenueBindingTest is RedTeamBase {
    uint256 constant WETH_IN = 10e18;

    function setUp() public override {
        super.setUp();
        weth.mint(address(aave), 1_000e18);
        weth.mint(alice, WETH_IN);
        vm.prank(alice);
        weth.approve(address(permit2), type(uint256).max);
    }

    function _openWeth() internal {
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(weth);
        p.collateralAmount = WETH_IN;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: 2,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(weth), WETH_IN, 2, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 5_000e6;
        p.deadline = block.timestamp + 10 minutes;
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p)));
    }

    function _swapVenue(address asset, address to) internal {
        vm.prank(registryOwner);
        registry.proposeVenue(asset, to, makeAddr("feed"));
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.prank(registryOwner);
        registry.acceptVenue(asset);
    }

    function _keeperUnwind(address asset, uint256 repay) internal returns (bool ok, bytes4 sel) {
        (ok, sel) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(asset, new uint256[](0), repay, 0)))))
        );
    }

    /// A check on the CURRENT venue alone is not enough: swap to a hostile venue and back, and the hostile one sits in
    /// `previousVenues`, which the repay leg still visits.
    function test_aHostileVenueCycledIntoThePreviousList_isNotRunByTheKeeper() public {
        RedTeamEvilVenue evil = new RedTeamEvilVenue(address(aave), address(weth), 1e18, thief);
        _openBorrowOnly(1);
        _ownerExec(
            address(router),
            abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, type(uint256).max)))
        );
        _openWeth();
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        _swapVenue(address(cbbtc), address(evil));
        _swapVenue(address(cbbtc), address(aaveVenue));
        assertEq(registry.venueOf(address(cbbtc)), address(aaveVenue), "current pointer is back on the honest venue");

        (bool ok, bytes4 sel) = _keeperUnwind(address(cbbtc), 1);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
        assertEq(weth.balanceOf(thief), 0, "drained through a previous venue");
    }

    /// A benign migration pauses the keeper on that asset; the owner's explicit re-allow resumes it.
    function test_aVenueChange_refusesTheKeeperUntilTheOwnerAllowsAgain() public {
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        AaveV3Venue replacement =
            new AaveV3Venue(IPoolAddressesProvider(address(aave)), ICollateralRegistry(address(registry)));
        _swapVenue(address(cbbtc), address(replacement));

        (bool ok, bytes4 sel) = _keeperUnwind(address(cbbtc), 100e6);
        assertFalse(ok, "the keeper does not run venues the owner has not seen");
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);

        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), true)));
        (ok,) = _keeperUnwind(address(cbbtc), 100e6);
        assertTrue(ok, "re-allowed under the new venue list");
    }

    /// Founder, 2026-12-01: an ordinary open never accepts a changed list for the keeper — only an explicit allow does.
    function test_anOwnerOpenAfterAVenueChange_doesNotReAllow() public {
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        AaveV3Venue replacement =
            new AaveV3Venue(IPoolAddressesProvider(address(aave)), ICollateralRegistry(address(registry)));
        _swapVenue(address(cbbtc), address(replacement));
        (bool ok,) = _keeperUnwind(address(cbbtc), 100e6);
        assertFalse(ok);
        _openBorrowOnly(3);
        bytes4 sel;
        (ok, sel) = _keeperUnwind(address(cbbtc), 100e6);
        assertFalse(ok, "an open does not re-consent to a changed venue list");
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
    }

    /// A swap to a hostile venue and back, then an open on the honest one: the open must not launder the hostile venue.
    function test_anOpenAfterASwapAndBack_doesNotLaunderTheHostileVenue() public {
        RedTeamEvilVenue evil = new RedTeamEvilVenue(address(aave), address(weth), 1e18, thief);
        _openBorrowOnly(1);
        _openWeth();
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        _swapVenue(address(cbbtc), address(evil));
        _swapVenue(address(cbbtc), address(aaveVenue));
        _openBorrowOnly(3);
        (bool ok, bytes4 sel) = _keeperUnwind(address(cbbtc), 1);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
        assertEq(weth.balanceOf(thief), 0);
    }

    /// A first open records the list, so the keeper works on a new account with no separate step.
    function test_aFirstOpen_recordsTheList() public {
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        (bool ok,) = _keeperUnwind(address(cbbtc), 100e6);
        assertTrue(ok);
    }

    /// A revoke clears the record; the next open records it again (an open after a revoke is the owner choosing it).
    function test_aRevoke_clearsTheRecord() public {
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), false)));
        (bool ok,) = _keeperUnwind(address(cbbtc), 100e6);
        assertFalse(ok);
    }

    /// Review of 5c6aa04: a swap to a hostile venue and back BEFORE the first open — the open must not consent to it.
    function test_aFirstOpenAfterASwapAndBack_doesNotConsentToTheHostileVenue() public {
        RedTeamEvilVenue evil = new RedTeamEvilVenue(address(aave), address(weth), 1e18, thief);
        _swapVenue(address(cbbtc), address(evil));
        _swapVenue(address(cbbtc), address(aaveVenue));
        _openWeth();
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        (bool ok, bytes4 sel) = _keeperUnwind(address(cbbtc), 1);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
        assertEq(weth.balanceOf(thief), 0, "drained through a previous venue the owner never saw");
    }

    /// Review of 5c6aa04: a revoke, then an open, after a swap and back — the open does not re-consent either.
    function test_aRevokeThenOpenAfterASwapAndBack_doesNotConsent() public {
        RedTeamEvilVenue evil = new RedTeamEvilVenue(address(aave), address(weth), 1e18, thief);
        _openBorrowOnly(1);
        _swapVenue(address(cbbtc), address(evil));
        _swapVenue(address(cbbtc), address(aaveVenue));
        _openWeth();
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), false)));
        _openBorrowOnly(3);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        (bool ok, bytes4 sel) = _keeperUnwind(address(cbbtc), 1);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
        assertEq(weth.balanceOf(thief), 0);
    }
}
