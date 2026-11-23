// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {CollateralRegistry} from "../../src/registry/CollateralRegistry.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

/// @notice AUDIT-2026-11-22 RC-1. Registering an asset names the venue the router runs as an
///         account's peripheral for that asset. It used to take effect at once, so a registry owner
///         could point accounts at new code with no delay while a venue CHANGE waited two days.
///         After the launch window a registration now waits out the same delay, is visible while
///         it waits, and can be withdrawn.
contract RegistryRegistrationTimelockTest is Fixture {
    MockERC20 fresh;
    address feed = makeAddr("feed-fresh");

    function setUp() public override {
        super.setUp();
        fresh = new MockERC20("Fresh", "FRSH", 18);
    }

    function test_launchWindow_registrationIsImmediate() public {
        assertFalse(registry.bootstrapClosed(), "the fixture is still in its launch window");
        vm.prank(registryOwner);
        registry.register(address(fresh), address(aaveVenue), feed, false, "");
        assertEq(registry.activeFrom(address(fresh)), 0);
        assertEq(registry.venueOf(address(fresh)), address(aaveVenue));
        assertEq(registry.activeConfig(address(fresh)).venue, address(aaveVenue));
    }

    function test_handOver_closesTheLaunchWindow_evenIfNobodyCalledClose() public {
        vm.prank(registryOwner);
        registry.transferOwnership(makeAddr("the-real-owner"));
        assertTrue(registry.bootstrapClosed());
    }

    function test_closeBootstrap_isOwnerOnly_andOneWay() public {
        vm.prank(makeAddr("stranger"));
        vm.expectRevert();
        registry.closeBootstrap();
        vm.startPrank(registryOwner);
        registry.closeBootstrap();
        registry.closeBootstrap(); // idempotent, never reopens
        vm.stopPrank();
        assertTrue(registry.bootstrapClosed());
    }

    function test_afterLaunch_aRegistrationWaitsOutTheDelay() public {
        vm.startPrank(registryOwner);
        registry.closeBootstrap();
        registry.register(address(fresh), address(aaveVenue), feed, false, "");
        vm.stopPrank();

        uint40 eta = uint40(block.timestamp + REGISTRY_TIMELOCK);
        assertEq(registry.activeFrom(address(fresh)), eta);
        // Visible to a watcher, unusable by code that is about to act.
        assertEq(registry.config(address(fresh)).venue, address(aaveVenue), "the raw read shows what is coming");
        assertEq(registry.venueOf(address(fresh)), address(0), "a venue asking 'am I this asset's venue' hears no");
        assertFalse(registry.isEnabled(address(fresh)));
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.AssetNotActive.selector, address(fresh), eta));
        registry.activeConfig(address(fresh));

        vm.warp(eta - 1);
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.AssetNotActive.selector, address(fresh), eta));
        registry.activeConfig(address(fresh));

        vm.warp(eta);
        assertEq(registry.activeConfig(address(fresh)).venue, address(aaveVenue));
        assertEq(registry.venueOf(address(fresh)), address(aaveVenue));
    }

    function test_afterLaunch_aPendingRegistrationCanBeWithdrawn_andOnlyWhilePending() public {
        vm.startPrank(registryOwner);
        registry.closeBootstrap();
        registry.register(address(fresh), address(aaveVenue), feed, false, "");
        uint256 listed = registry.assets().length;
        vm.stopPrank();

        vm.prank(makeAddr("stranger"));
        vm.expectRevert();
        registry.cancelRegistration(address(fresh));

        vm.prank(registryOwner);
        registry.cancelRegistration(address(fresh));
        assertEq(registry.config(address(fresh)).venue, address(0));
        assertEq(registry.activeFrom(address(fresh)), 0);
        assertEq(registry.assets().length, listed - 1);

        // A launch asset, or one whose delay has run, is not "pending" and cannot be removed this way.
        vm.startPrank(registryOwner);
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.RegistrationNotPending.selector, address(cbbtc)));
        registry.cancelRegistration(address(cbbtc));
        registry.register(address(fresh), address(aaveVenue), feed, false, "");
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.RegistrationNotPending.selector, address(fresh)));
        registry.cancelRegistration(address(fresh));
        vm.stopPrank();
    }

    /// "The deployer key holds the registry until `acceptOwnership`" (AUDIT-2026-11-22, hardening).
    /// What that key can still do in the hand-over window, exactly: nothing that redirects funds
    /// at once. A new asset is scheduled, a venue change is scheduled; the two immediate levers are
    /// the ones that cannot move anything — switching an asset off, and the entry floor.
    function test_handOverWindow_theOutgoingOwnerCanSwitchOff_butCannotRedirectAtOnce() public {
        address incoming = makeAddr("the-real-owner");
        vm.startPrank(registryOwner);
        registry.transferOwnership(incoming);
        assertEq(registry.owner(), registryOwner, "two-step: still the owner until the new one accepts");

        registry.register(address(fresh), address(aaveVenue), feed, false, "");
        assertEq(registry.venueOf(address(fresh)), address(0), "scheduled, not live");
        assertGt(registry.activeFrom(address(fresh)), block.timestamp);

        registry.proposeVenue(address(cbbtc), address(morphoVenue), feed);
        vm.expectRevert();
        registry.acceptVenue(address(cbbtc));
        assertEq(registry.venueOf(address(cbbtc)), address(aaveVenue), "a venue change still waits out its delay");

        registry.setEnabled(address(cbbtc), false, "switched off");
        assertFalse(registry.isEnabled(address(cbbtc)), "switching off is immediate, and moves nothing");
        vm.stopPrank();

        // Once the new owner accepts, the old key can do none of it, and the new owner can cancel what was queued.
        vm.prank(incoming);
        registry.acceptOwnership();
        vm.prank(registryOwner);
        vm.expectRevert();
        registry.setEnabled(address(cbbtc), true, "");
        vm.startPrank(incoming);
        registry.cancelRegistration(address(fresh));
        registry.cancelVenueChange(address(cbbtc));
        vm.stopPrank();
        assertEq(registry.config(address(fresh)).venue, address(0));
    }

    function test_launchAssets_areUntouchedByTheDelay() public {
        vm.prank(registryOwner);
        registry.closeBootstrap();
        assertEq(registry.venueOf(address(cbbtc)), address(aaveVenue));
        assertTrue(registry.isEnabled(address(cbbtc)));
        assertEq(registry.activeConfig(address(cbbtc)).venue, address(aaveVenue));
    }
}
