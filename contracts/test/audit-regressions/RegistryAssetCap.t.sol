// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Next up 90 (founder's number, 2026-12-03): the registry lists at most `MAX_ASSETS` = 16 assets. Without a cap the
/// registry owner could list ~1,500 junk disabled assets at once (no timelock, no listing check) and every walk of
/// `assets()` — the keeper's burn guard, and since Next up 36 every open and owner unwind that re-records the entry HF —
/// would run past Base's 2^24 per-transaction gas limit (measured in `RegistryAssetListGas.t.sol`).

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {CollateralRegistry} from "../../src/registry/CollateralRegistry.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract RegistryAssetCapTest is RedTeamBase {
    uint256 constant BASE_TX_GAS_LIMIT = 16_777_216;

    function _register(bool enabled) internal returns (address t) {
        t = address(new MockERC20("Junk", "JNK", 18));
        vm.prank(registryOwner);
        registry.register(t, address(aaveVenue), address(0xBEEF), enabled, "");
    }

    function _fill() internal {
        uint256 room = registry.MAX_ASSETS() - registry.assets().length;
        for (uint256 i = 0; i < room; i++) _register(false);
        assertEq(registry.assets().length, 16, "setup: the list is full");
    }

    function test_theCapIsTheFoundersSixteen() public view {
        assertEq(registry.MAX_ASSETS(), 16);
    }

    function test_theSeventeenthRegistration_isRefusedByName() public {
        _fill();
        address t = address(new MockERC20("Over", "OVR", 18));
        vm.prank(registryOwner);
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.TooManyAssets.selector, uint256(16)));
        registry.register(t, address(aaveVenue), address(0xBEEF), false, "");
        // pending entries count: after their timelock the list is still full
        vm.warp(block.timestamp + REGISTRY_TIMELOCK + 1);
        vm.prank(registryOwner);
        vm.expectRevert(abi.encodeWithSelector(CollateralRegistry.TooManyAssets.selector, uint256(16)));
        registry.register(t, address(aaveVenue), address(0xBEEF), false, "");
    }

    function test_cancellingAPendingRegistration_freesItsSlot() public {
        _fill();
        address last = registry.assets()[15];
        vm.prank(registryOwner);
        registry.cancelRegistration(last);
        assertEq(registry.assets().length, 15);
        _register(false);
        assertEq(registry.assets().length, 16, "the freed slot was taken");
    }

    function test_aFullList_keepsAnOwnersUnwindFarUnderTheBlockLimit() public {
        _openBorrowOnly(0);
        _fill();
        vm.warp(block.timestamp + REGISTRY_TIMELOCK + 1); // every junk entry active: each venue is read on the walk
        StrategyRouter.UnwindParams memory u = _unwindP(address(cbbtc), new uint256[](0), 1e6, 0);
        bytes memory data = abi.encodeCall(StrategyRouter.unwind, (u));
        vm.roll(block.number + 1);
        vm.prank(alice);
        uint256 g = gasleft();
        acct.execWithCallback(address(router), 0, data);
        uint256 used = g - gasleft();
        assertLt(used, BASE_TX_GAS_LIMIT / 4, "an owner unwind with the list full stays under a quarter of Base's per-tx limit");
    }
}
