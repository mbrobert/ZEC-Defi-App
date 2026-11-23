// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {CollateralRegistry} from "../../src/registry/CollateralRegistry.sol";

/// @notice AUDIT-2026-11-22 (hardening). `previousVenues` only ever grew, so a venue that had once
///         been current was run as the account's peripheral on every exit of that asset for ever.
///         The owner can now drop one — announced, delayed by the registry's timelock, cancellable.
contract RegistryPreviousVenueRemovalTest is Fixture {
    function setUp() public override {
        super.setUp();
        _switchToMorpho(address(cbbtc)); // Aave is now a PREVIOUS venue of cbBTC
    }

    function _previous() internal view returns (address[] memory) {
        return registry.previousVenues(address(cbbtc));
    }

    function test_onlyAPreviousVenueCanBeProposed() public {
        assertEq(_previous().length, 1);
        assertEq(_previous()[0], address(aaveVenue));
        vm.startPrank(registryOwner);
        // the CURRENT venue is not a previous one
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.NotAPreviousVenue.selector, address(cbbtc), address(morphoVenue)));
        registry.proposePreviousVenueRemoval(address(cbbtc), address(morphoVenue));
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.NotAPreviousVenue.selector, address(cbbtc), address(0)));
        registry.proposePreviousVenueRemoval(address(cbbtc), address(0));
        vm.stopPrank();
        vm.prank(makeAddr("stranger"));
        vm.expectRevert();
        registry.proposePreviousVenueRemoval(address(cbbtc), address(aaveVenue));
    }

    function test_removalWaitsOutTheDelay_thenTheVenueLeavesTheExitList() public {
        vm.prank(registryOwner);
        registry.proposePreviousVenueRemoval(address(cbbtc), address(aaveVenue));
        uint40 eta = uint40(block.timestamp + REGISTRY_TIMELOCK);
        assertEq(registry.pendingPreviousVenueRemoval(address(cbbtc)).venue, address(aaveVenue));
        assertEq(registry.pendingPreviousVenueRemoval(address(cbbtc)).eta, eta);

        vm.warp(eta - 1);
        vm.prank(registryOwner);
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.TimelockNotElapsed.selector, eta));
        registry.acceptPreviousVenueRemoval(address(cbbtc));
        assertEq(_previous().length, 1, "still on the exit list while the clock runs");

        vm.warp(eta);
        vm.prank(registryOwner);
        registry.acceptPreviousVenueRemoval(address(cbbtc));
        assertEq(_previous().length, 0);
        assertEq(registry.pendingPreviousVenueRemoval(address(cbbtc)).venue, address(0));
        assertEq(registry.venueOf(address(cbbtc)), address(morphoVenue), "the current venue is untouched");
    }

    function test_aProposedRemovalCanBeCancelled() public {
        vm.startPrank(registryOwner);
        registry.proposePreviousVenueRemoval(address(cbbtc), address(aaveVenue));
        registry.cancelPreviousVenueRemoval(address(cbbtc));
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.NoPendingChange.selector, address(cbbtc)));
        registry.acceptPreviousVenueRemoval(address(cbbtc));
        vm.stopPrank();
        assertEq(_previous().length, 1);
    }

    function test_aVenueThatBecameCurrentAgain_isNotRemoved() public {
        vm.startPrank(registryOwner);
        registry.proposePreviousVenueRemoval(address(cbbtc), address(aaveVenue));
        // meanwhile the asset is switched back: Aave is current again and off the previous list
        registry.proposeVenue(address(cbbtc), address(aaveVenue), registry.config(address(cbbtc)).priceFeed);
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        registry.acceptVenue(address(cbbtc));
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.NotAPreviousVenue.selector, address(cbbtc), address(aaveVenue)));
        registry.acceptPreviousVenueRemoval(address(cbbtc));
        vm.stopPrank();
        assertEq(registry.venueOf(address(cbbtc)), address(aaveVenue));
    }
}
