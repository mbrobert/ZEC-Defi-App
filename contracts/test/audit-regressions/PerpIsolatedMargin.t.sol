// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Next up 56 / RT-20261126-22. The venue's health model is cross margin only (D28). It now refuses, by name, the two
/// places it would rely on cross-margin maths for an isolated position — an `open` into an isolated-only market, and a
/// `health` read or keeper `protect` of an isolated position — and refuses nowhere else: the owner's `reduce` of an
/// isolated short still goes out, because an exit is never gated. The red team's proof is `RedTeamPerpIsolated.t.sol`.

import {HyperCorePerpAssetInfo, HyperCorePrecompiles} from "../../src/interfaces/IHyperCore.sol";
import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {PerpHealthLib} from "../../src/libraries/PerpHealthLib.sol";
import {PerpVenueRig} from "./PerpEntryLifetime.t.sol";

contract PerpIsolatedMarginTest is PerpVenueRig {
    uint64 constant MARK = 15_389_417;
    uint64 constant SZ = 500;
    int64 constant A0 = 3_900_000_000;
    uint64 constant MARK_20 = 18_467_300;
    int64 constant A_20 = 2_361_058_500;

    function _onlyIsolated(bool only) internal {
        _pre(HyperCorePrecompiles.PERP_ASSET_INFO).script(
            abi.encode(ZEC),
            abi.encode(HyperCorePerpAssetInfo({coin: "ZEC", marginTableId: 52, szDecimals: SZ_DEC, maxLeverage: MAX_LEV, onlyIsolated: only}))
        );
    }

    /// The open short, as HyperCore reports it after the fill: `isolated` sets the position's flag.
    function _filled(uint64 mark, int64 a, bool isolated) internal {
        _scene(mark, -int64(SZ), a);
        _pre(HyperCorePrecompiles.POSITION).script(
            abi.encode(address(acct), uint16(ZEC)), abi.encode(-int64(SZ), uint64(0), int64(0), uint32(MAX_LEV), isolated)
        );
    }

    function test_anOpenIntoAnIsolatedOnlyMarket_isRefusedByName_andSendsNothing() public {
        _onlyIsolated(true);
        _scene(MARK, 0, A0);
        uint256 n = coreWriter.count();
        vm.roll(block.number + 1);
        vm.prank(alice);
        vm.expectRevert(HyperliquidPerpVenue.IsolatedMarginOnly.selector);
        acct.execWithCallback(
            address(venue),
            0,
            abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: SZ, maxSlippageBps: 50, deadline: uint40(block.timestamp + 600)})))
        );
        assertEq(coreWriter.count(), n, "nothing was sent");
    }

    function test_healthAndTheKeepersProtect_refuseAnIsolatedPositionByName() public {
        _scene(MARK, 0, A0);
        _open(SZ);
        _grantKeeper(0x0E, 1_000e6, 200);
        _filled(MARK_20, A_20, true); // past the derisk rung, and isolated
        vm.expectRevert(HyperliquidPerpVenue.PositionIsolated.selector);
        venue.health(address(acct));
        uint256 n = coreWriter.count();
        vm.prank(keeper);
        vm.expectRevert(HyperliquidPerpVenue.PositionIsolated.selector);
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_DERISK, 0, 104));
        assertEq(coreWriter.count(), n, "the keeper sent nothing on cross-margin maths for an isolated short");
        // control: the same short on cross margin is protected
        _filled(MARK_20, A_20, false);
        _protect(PerpHealthLib.RUNG_DERISK, 0, 104);
        assertEq(coreWriter.count(), n + 1, "control: protect acts on a cross short");
    }

    /// Pins that THIS change gates no exit: neither isolated flag stops the owner's reduce. What it does not prove: the
    /// rig's margin summary carries the isolated short's notional; if HyperCore's `accountMarginSummary` is the cross
    /// summary and leaves isolated positions out, `_short`'s `OtherPositionsOpen` check would refuse this reduce on
    /// chain — older than this change, an unread fact (review of Next up 56; MASTER-PLAN item 154).
    function test_theOwnersReduceOfAnIsolatedShort_isNotGated() public {
        _scene(MARK, 0, A0);
        _open(SZ);
        _filled(MARK, A0, true);
        _onlyIsolated(true); // the market flipped too: an exit still goes out
        uint256 n = coreWriter.count();
        _reduce(SZ);
        assertEq(coreWriter.count(), n + 1, "the owner's reduce-only buy was sent");
    }
}
