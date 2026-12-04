// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {AaveV3Venue} from "../../src/venues/AaveV3Venue.sol";
import {IPoolAddressesProvider} from "../../src/interfaces/IAaveV3.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {exitVenuesHash} from "../ExitVenuesHash.sol";

/// Next up 151: the dashboard marks which lending contracts are new since the owner last allowed the keeper by reading
/// the router's `keeperVenuesHash` straight from storage (the router has no getter: EIP-170). This pins the slot the
/// web reads (`web/lib/reads.ts` KEEPER_VENUES_HASH_SLOT) and that the word there is keccak256(abi.encode(list)).
contract KeeperVenuesHashSlotTest is RedTeamBase {
    /// Must equal KEEPER_VENUES_HASH_SLOT in web/lib/reads.ts (web/test/keeper-asset-new.test.ts reads this line).
    uint256 constant KEEPER_VENUES_HASH_SLOT = 4;

    function _recorded() internal view returns (bytes32) {
        bytes32 inner = keccak256(abi.encode(address(acct), KEEPER_VENUES_HASH_SLOT));
        return vm.load(address(router), keccak256(abi.encode(address(cbbtc), inner)));
    }

    function _list(address a) internal pure returns (address[] memory l) {
        l = new address[](1);
        l[0] = a;
    }

    function _list(address a, address b) internal pure returns (address[] memory l) {
        l = new address[](2);
        l[0] = a;
        l[1] = b;
    }

    function test_theRecordedListSitsAtTheSlotTheWebReads() public {
        assertEq(_recorded(), bytes32(0), "nothing recorded before the first open");
        _openBorrowOnly(1);
        assertEq(_recorded(), keccak256(abi.encode(_list(address(aaveVenue)))), "a first open records [current]");

        AaveV3Venue replacement =
            new AaveV3Venue(IPoolAddressesProvider(address(aave)), ICollateralRegistry(address(registry)));
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbbtc), address(replacement), makeAddr("feed"));
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.prank(registryOwner);
        registry.acceptVenue(address(cbbtc));
        assertEq(_recorded(), keccak256(abi.encode(_list(address(aaveVenue)))), "a venue change leaves the record as it was");

        bytes32 listHash = exitVenuesHash(registry, address(cbbtc)); // read before the prank: a staticcall uses it up
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), listHash)));
        assertEq(
            _recorded(),
            keccak256(abi.encode(_list(address(replacement), address(aaveVenue)))),
            "a re-allow records [current, previous]"
        );
        assertTrue(router.keeperAssetAllowed(address(acct), address(cbbtc)));

        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), bytes32(0))));
        assertEq(_recorded(), bytes32(0), "a revoke clears the word");
    }
}
