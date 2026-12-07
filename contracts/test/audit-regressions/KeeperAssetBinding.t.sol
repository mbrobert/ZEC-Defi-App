// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {RogueAaveVenue} from "./PeripheralCallback.t.sol";
import {exitVenuesHash} from "../ExitVenuesHash.sol";

/// @notice AUDIT-2026-11-22 RC-1, the residual the registration delay does not cover. `unwind` runs the
///         named collateral asset's venue as the account's peripheral, and a keeper used to be able to name
///         ANY registered asset. A keeper may now name only an asset the account's owner allowed — by opening on
///         it through the router, or by `setKeeperAsset` through their own account. The owner is not bound.
contract KeeperAssetBindingTest is RedTeamBase {
    function _keeperUnwind(address asset, uint256 repay) internal returns (bool ok, bytes4 sel) {
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
        (ok, sel) = _keeperTry(
            keeper,
            acct,
            _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(asset, new uint256[](0), repay, 0)))))
        );
    }

    function test_anOwnerOpenThroughTheRouter_allowsThatAsset_andNoOther() public {
        assertFalse(router.keeperAssetAllowed(address(acct), address(cbbtc)));
        _openBorrowOnly(1);
        assertTrue(router.keeperAssetAllowed(address(acct), address(cbbtc)));
        assertFalse(router.keeperAssetAllowed(address(acct), address(weth)), "registered, never chosen by the owner");
    }

    function test_aKeeperNamingAnAssetTheOwnerNeverAllowed_isRefusedByName() public {
        _openBorrowOnly(1);
        (bool ok, bytes4 sel) = _keeperUnwind(address(weth), 1);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
    }

    function test_aKeeperNamingTheAllowedAsset_stillProtects() public {
        _openBorrowOnly(1);
        (bool ok,) = _keeperUnwind(address(cbbtc), 100e6);
        assertTrue(ok, "a protective repay on the asset the owner opened");
    }

    /// The positions the earlier, backed-out version left unprotected: opened on the venue directly through the
    /// owner's own account. One owner call allows the asset; until then the keeper is refused.
    function test_aPositionOpenedDirectlyOnTheVenue_isProtectedOnceTheOwnerAllowsItsAsset() public {
        vm.startPrank(alice);
        cbbtc.transfer(address(acct), COLLATERAL);
        acct.exec(address(cbbtc), 0, abi.encodeWithSignature("approve(address,uint256)", address(aave), COLLATERAL));
        acct.exec(
            address(aave), 0,
            abi.encodeWithSignature("supply(address,uint256,address,uint16)", address(cbbtc), COLLATERAL, address(acct), uint16(0))
        );
        vm.stopPrank();
        (bool ok, bytes4 sel) = _keeperUnwind(address(cbbtc), 0);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);

        bytes32 listHash = exitVenuesHash(registry, address(cbbtc)); // read before the prank: a staticcall uses it up
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), listHash)));
        (ok,) = _keeperUnwind(address(cbbtc), 0);
        assertTrue(ok, "allowed by the owner, so the keeper may act");
    }

    function test_theOwnerCanWithdrawTheAllowance() public {
        _openBorrowOnly(1);
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), bytes32(0))));
        (bool ok, bytes4 sel) = _keeperUnwind(address(cbbtc), 1);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
    }

    /// The keeper cannot widen its own reach, even with a grant that names the setter itself.
    function test_aKeeperGrantedTheSetter_stillCannotAllowAnAsset() public {
        _routerGrant(StrategyRouter.setKeeperAsset.selector, 1);
        (bool ok, bytes4 sel) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.setKeeperAsset, (address(weth), bytes32(uint256(1))))))
        );
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperCannotSetAsset.selector);
        assertFalse(router.keeperAssetAllowed(address(acct), address(weth)));
    }

    /// RC-1's own scenario, with both keys compromised and the registration's delay run out: the attacker's asset
    /// is live in the registry, yet the keeper still cannot name it, because the owner never allowed it.
    function test_RC1_aMaliciousAssetPastItsDelay_cannotBeNamedByAKeeper() public {
        _openBorrowOnly(1);
        MockERC20 fresh = new MockERC20("Fresh", "FRSH", 18);
        RogueAaveVenue evil = new RogueAaveVenue(address(aave), address(cbbtc), thief);
        vm.prank(registryOwner);
        registry.register(address(fresh), address(evil), makeAddr("feed"), false, "");
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        (bool ok, bytes4 sel) = _keeperUnwind(address(fresh), 1);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAssetNotAllowed.selector);
        assertEq(cbbtc.balanceOf(thief), 0);
    }

    function test_theOwnerIsNotBoundByTheAllowance() public {
        _openBorrowOnly(1);
        bytes memory data = abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(weth), new uint256[](0), 0, 0)));
        vm.prank(alice);
        (bool ok, bytes memory r) = address(acct).call(
            abi.encodeWithSignature("execWithCallback(address,uint256,bytes)", address(router), 0, data)
        );
        ok;
        assertTrue(_sel(r) != StrategyRouter.KeeperAssetNotAllowed.selector);
    }
}
