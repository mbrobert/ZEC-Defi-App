// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "./RedTeamBase.sol";
import {RedTeamEvilVenue} from "./RedTeamMocks.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {CollateralRegistry} from "../../src/registry/CollateralRegistry.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice Red team 2026-11-21, theme 3: the registry owner (and the owner together with the keeper).
contract RedTeamRegistryTest is RedTeamBase {
    RedTeamEvilVenue evil;
    MockERC20 fresh;

    function setUp() public override {
        super.setUp();
        evil = new RedTeamEvilVenue(address(aave), address(cbbtc), COLLATERAL / 2, thief);
        fresh = new MockERC20("Fresh", "FRSH", 18);
    }

    /// EXPLOIT (High, trust model): `register` is NOT timelocked. A compromised registry owner
    /// registers a brand-new asset whose "venue" is attacker code, and a compromised keeper
    /// (holding only the product's ordinary `unwind` grant, budgeted in USDC) names that asset in
    /// `unwind`. The router nests the evil venue as the account's active peripheral; it calls
    /// Aave `withdraw(..., to = thief)` from the account, which is not a token operation and is
    /// charged nothing. The two-day venue timelock, the only thing that lets a user exit before a
    /// hostile venue swap, never runs. Passing = the attack failed.
    function test_RC1_registerAfterLaunchIsTimelocked_keeperUnwindCannotReachAaveCollateral() public {
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);

        vm.prank(registryOwner);
        registry.register(address(fresh), address(evil), makeAddr("feed"), false, "");

        // the unwind names the fresh asset; repay 1 unit so the repay leg nests the venue
        vm.prank(keeper);
        (bool ok,) = address(acct).call(
            abi.encodeWithSignature(
                "execAsKeeper((address,uint256,bytes,bool)[])",
                _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(fresh), new uint256[](0), 1, 0)))))
            )
        );
        ok; // whatever the call returned, the attacker's goal is the thief's balance
        assertEq(cbbtc.balanceOf(thief), 0, "registry owner + keeper took the account's Aave collateral with no timelock");
    }

    function test_proposedVenue_cannotTakeEffectBeforeTheDelay() public {
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbbtc), address(morphoVenue), makeAddr("feed"));
        vm.warp(block.timestamp + REGISTRY_TIMELOCK - 1);
        vm.prank(registryOwner);
        vm.expectRevert();
        registry.acceptVenue(address(cbbtc));
        assertEq(registry.venueOf(address(cbbtc)), address(aaveVenue));
    }

    function test_register_cannotOverwriteAnExistingAssetsVenue() public {
        vm.prank(registryOwner);
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.AssetAlreadyRegistered.selector, address(cbbtc)));
        registry.register(address(cbbtc), address(evil), makeAddr("feed"), false, "");
    }

    function test_stranger_cannotTouchTheRegistry() public {
        vm.startPrank(mallory);
        vm.expectRevert();
        registry.register(address(fresh), address(evil), makeAddr("feed"), false, "");
        vm.expectRevert();
        registry.setEntryHfFloor(10e18);
        vm.expectRevert();
        registry.setEnabled(address(cbbtc), false, "x");
        vm.stopPrank();
    }

    /// Disabling an asset never traps the owner's exit.
    function test_disabledAsset_ownerStillExitsInFull() public {
        _openBorrowOnly(1);
        vm.prank(registryOwner);
        registry.setEnabled(address(cbbtc), false, "paused");
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, type(uint256).max))));
        assertEq(cbbtc.balanceOf(address(acct)), COLLATERAL);
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0);
    }

    /// The instant (un-timelocked) floor raise to its maximum cannot trap a full exit either.
    function test_floorRaisedToTen_ownerStillExitsInFull() public {
        _openBorrowOnly(1);
        vm.prank(registryOwner);
        registry.setEntryHfFloor(10e18);
        // a partial withdraw is gated...
        vm.prank(alice);
        vm.expectRevert();
        acct.execWithCallback(address(router), 0, abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 0, COLLATERAL / 2))));
        // ...the full exit is not
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, type(uint256).max))));
        assertEq(cbbtc.balanceOf(address(acct)), COLLATERAL);
    }
}
