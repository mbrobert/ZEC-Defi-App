// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CollateralRegistry} from "../src/registry/CollateralRegistry.sol";

/// Next up 149: the hash an owner's `setKeeperAsset` names — keccak256(abi.encode(list)) of the asset's exit venues as
/// the owner reads them from the registry (current venue first, then each previous one, zero and repeats skipped), the
/// list `StrategyRouter._exitVenues` builds and the web's `readExitVenues` shows. Tests name it the way the web does.
function exitVenuesHash(CollateralRegistry registry, address asset) view returns (bytes32) {
    address[] memory prev = registry.previousVenues(asset);
    address[] memory list = new address[](prev.length + 1);
    list[0] = registry.venueOf(asset);
    uint256 n = 1;
    for (uint256 i = 0; i < prev.length; i++) {
        address v = prev[i];
        bool seen = v == address(0);
        for (uint256 j = 0; j < n && !seen; j++) {
            seen = list[j] == v;
        }
        if (!seen) list[n++] = v;
    }
    assembly ("memory-safe") {
        mstore(list, n)
    }
    return keccak256(abi.encode(list));
}
