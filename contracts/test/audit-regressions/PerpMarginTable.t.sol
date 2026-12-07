// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// RT-20261127-16 (Suspected, narrowed by the triage verifier to the venue). The venue's tier-0 maintenance rate is
/// that of the margin table it was deployed against (ZEC: 52). `perpAssetInfo` names the market's table but not its
/// rates, so on another table the venue's distance may be overstated. The venue now pins the table and refuses, by name,
/// the two actions that SPEND distance on that number: `open`, and a perp -> spot `withdrawToEvm` while a short is open.
/// A spot-only withdrawal goes out (RT-20261203-5): it takes idle spot margin, never the short's, and is the owner's
/// route home for a dust short the venue's $10 minimum order cannot reduce. It refuses nowhere else: the owner's
/// `reduce` and `addMargin`, the keeper's `protect`, a withdrawal from a flat account and the `health` view still go
/// out, because each only takes risk off (or reads), and refusing them would strand the short. The residual
/// (protect's rung gate still judges on tier 0) is in docs/RISKS.md.

import {HyperCorePerpAssetInfo, HyperCorePrecompiles} from "../../src/interfaces/IHyperCore.sol";
import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {PerpHealthLib} from "../../src/libraries/PerpHealthLib.sol";
import {PerpVenueRig} from "./PerpEntryLifetime.t.sol";

contract PerpMarginTableTest is PerpVenueRig {
    uint64 constant MARK = 15_389_417;
    uint64 constant SZ = 500;
    int64 constant A0 = 3_900_000_000;
    uint64 constant MARK_20 = 18_467_300;
    int64 constant A_20 = 2_361_058_500;
    uint32 constant MOVED = 53;

    function _table(uint32 id) internal {
        _pre(HyperCorePrecompiles.PERP_ASSET_INFO).script(
            abi.encode(ZEC), abi.encode(HyperCorePerpAssetInfo({coin: "ZEC", marginTableId: id, szDecimals: SZ_DEC, maxLeverage: MAX_LEV, onlyIsolated: false}))
        );
    }

    function _openCall() internal view returns (bytes memory) {
        return abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: SZ, maxSlippageBps: 50, deadline: uint40(block.timestamp + 600)})));
    }

    function test_theDeployedTableIsPinned() public view {
        assertEq(venue.MARGIN_TABLE_ID(), 52);
    }

    function test_anOpenOnAMovedTable_isRefusedByName_andSendsNothing() public {
        _table(MOVED);
        _scene(MARK, 0, A0);
        uint256 n = coreWriter.count();
        vm.roll(block.number + 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MarginTableChanged.selector, MOVED, uint32(52)));
        acct.execWithCallback(address(venue), 0, _openCall());
        assertEq(coreWriter.count(), n, "nothing was sent");
        // control: back on the deployed table the same open goes out
        _table(52);
        _open(SZ);
        assertEq(coreWriter.count(), n + 1, "control: the open was sent");
    }

    function test_aPerpToSpotWithdrawalWhileAShortIsOpen_onAMovedTable_isRefusedByName() public {
        _scene(MARK, 0, A0);
        _open(SZ);
        _scene(MARK, -int64(SZ), A0);
        _table(MOVED);
        uint256 n = coreWriter.count();
        vm.roll(block.number + 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MarginTableChanged.selector, MOVED, uint32(52)));
        acct.execWithCallback(address(venue), 0, abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (1e6, 0)));
        // RT-20261203-5: a spot-only withdrawal removes idle spot margin, never the short's, and goes out even here.
        _owner(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (0, 1e6)));
        assertEq(coreWriter.count(), n + 1, "the spot-only withdrawal was sent on the moved table");
        // control: the perp -> spot withdrawal on the deployed table goes out
        _table(52);
        _owner(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (1e6, 0)));
        assertEq(coreWriter.count(), n + 2, "control: the withdrawal was sent");
    }

    /// Nothing that takes risk off is gated: the owner can reduce, add margin, and once flat withdraw everything; the
    /// keeper's protect still acts; the health view still answers.
    function test_exitsTheKeeperAndTheView_areNotGated() public {
        _scene(MARK, 0, A0);
        _open(SZ);
        _grantKeeper(0x0E, 1_000e6, 200);
        _scene(MARK_20, -int64(SZ), A_20); // past the derisk rung
        _table(MOVED);
        (bool has,,,,,,,) = venue.health(address(acct));
        assertTrue(has, "health still reads");
        uint256 n = coreWriter.count();
        _protect(PerpHealthLib.RUNG_DERISK, 0, 104);
        assertEq(coreWriter.count(), n + 1, "the keeper's protect was sent");
        _owner(abi.encodeCall(HyperliquidPerpVenue.addMargin, (1e6)));
        assertEq(coreWriter.count(), n + 2, "the owner's addMargin was sent");
        _reduce(SZ);
        assertEq(coreWriter.count(), n + 3, "the owner's reduce-only buy was sent");
        _scene(MARK, 0, A0); // the buy filled: flat
        _owner(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (1e6, 1e6)));
        assertEq(coreWriter.count(), n + 5, "a flat account withdraws on any table");
    }
}
