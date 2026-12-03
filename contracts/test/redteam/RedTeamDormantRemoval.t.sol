// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";

/// @notice Bypass of the RT-20261124-29 fix (7e5771b), verifier triage 2026-12-02. The web reports an announced
///         previous-venue removal only while its contract is IN `previousVenues` (reads.ts readPendingRegistryChanges;
///         readPendingListChange filters the same way). A removal proposed while the venue was previous survives the
///         venue becoming current again (`acceptVenue` never clears `_pendingRemoval`; a refused accept rolls its own
///         delete back). While it is dormant the dashboard shows no removal banner and the open gate does not wait.
///         The next announced venue change makes the venue previous again, and the dormant removal (its eta long
///         passed) is accepted in the SAME block: the removal takes effect with zero time on the dashboard.
///         Property asserted (fails on main): a removal cannot take effect in the block its venue rejoins the list.
contract RedTeamDormantRemovalTest is Fixture {
    function setUp() public override {
        super.setUp();
        _switchToMorpho(address(cbbtc)); // current Morpho, previous [Aave]
    }

    function test_aDormantRemovalCannotApplyTheBlockItsVenueBecomesPreviousAgain() public {
        address feed = registry.config(address(cbbtc)).priceFeed;
        vm.startPrank(registryOwner);
        registry.proposePreviousVenueRemoval(address(cbbtc), address(aaveVenue));
        // switch back to Aave: Aave current, off the previous list (the web's filter hides the removal from here on)
        registry.proposeVenue(address(cbbtc), address(aaveVenue), feed);
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        registry.acceptVenue(address(cbbtc));
        vm.stopPrank();
        assertEq(registry.venueOf(address(cbbtc)), address(aaveVenue));
        // the removal is still pending, dormant, with no banner on the web while Aave is current
        assertEq(registry.pendingPreviousVenueRemoval(address(cbbtc)).venue, address(aaveVenue));

        // weeks later: an ordinary announced swap away from Aave (the dashboard shows only the venue-change banner)
        vm.warp(block.timestamp + 30 days);
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbbtc), address(morphoVenue), feed);
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.startPrank(registryOwner);
        registry.acceptVenue(address(cbbtc)); // Aave is previous again: the web's removal banner could appear only now
        vm.expectRevert(); // a removal must not land with no announced window in which the web shows it
        registry.acceptPreviousVenueRemoval(address(cbbtc));
        vm.stopPrank();
    }
}
