// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Red team pass 13 (ctr-venues), against 27d04b6 (RT-20261127-16's fix). Place in contracts/test/redteam/.
/// A moved margin table refuses `withdrawToEvm` while ANY short is open; RISKS §23 names the way out as "reduce, then
/// withdrawToEvm once flat". A residual short under the venue's $10 minimum order (an IOC partly filled, a partial
/// reduce, a price fall; AUDIT-2026-09-26 P-2: "a whole short under $10 cannot be closed by an order at all") cannot be
/// reduced through the venue (`OrderBelowMinimum`), so on a moved table the owner's whole perp balance and spot reserve
/// have no venue exit at all, where on the pinned table the same withdrawal goes out.
/// Property asserted (fails on main): with a dust short on a moved table the owner can still take USDC home through the
/// venue (reduce it or withdraw).

import {HyperCorePerpAssetInfo, HyperCorePrecompiles} from "../../src/interfaces/IHyperCore.sol";
import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {PerpVenueRig} from "../audit-regressions/PerpEntryLifetime.t.sol";

contract RedTeamWfCtrVenuesDustShortTableTest is PerpVenueRig {
    uint64 constant MARK = 15_389_417; // the D2 scene's 1538.9417
    uint64 constant SZ = 500; // 5.00 ZEC
    int64 constant A0 = 3_900_000_000;
    uint64 constant MARK_LOW = 8_000_000; // $800 (AUDIT-2026-09-26 P-2's own example: one raw unit is $8 there)
    int64 constant A_DUST = 5_000_000_000; // the short gained as the price fell; $5,000 of perp balance
    uint32 constant MOVED = 53;

    function _table(uint32 id) internal {
        _pre(HyperCorePrecompiles.PERP_ASSET_INFO).script(
            abi.encode(ZEC), abi.encode(HyperCorePerpAssetInfo({coin: "ZEC", marginTableId: id, szDecimals: SZ_DEC, maxLeverage: MAX_LEV, onlyIsolated: false}))
        );
    }

    function _try(bytes memory data) internal returns (bool ok) {
        vm.roll(block.number + 1);
        vm.prank(alice);
        try acct.execWithCallback(address(venue), 0, data) {
            ok = true;
        } catch {}
    }

    function _dust() internal {
        _scene(MARK, 0, A0);
        _open(SZ);
        // the owner's full reduce IOC filled 499 of 500 raw units; ZEC then fell to $800: 0.01 ZEC short, $8 notional
        _scene(MARK_LOW, -1, A_DUST);
    }

    function test_attack_aDustShortOnAMovedTable_hasNoVenueExit() public {
        _dust();
        _table(MOVED);
        uint256 n = coreWriter.count();
        bool reduced = _try(abi.encodeCall(HyperliquidPerpVenue.reduce, (1, 50, uint40(block.timestamp + 600))));
        bool withdrew = _try(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (4_000e6, 4_000e6)));
        bool spotOnly = _try(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (0, 40_000e6)));
        assertTrue(reduced || withdrew || spotOnly, "the owner has a venue route home for $45,000 held beside an $8 short");
        assertGt(coreWriter.count(), n, "something was sent");
    }

    /// Control: the same scene on the pinned table withdraws (and the dust reduce is refused there too, so the only
    /// difference is the table pin).
    function test_control_aDustShortOnThePinnedTable_withdraws() public {
        _dust();
        uint256 n = coreWriter.count();
        assertFalse(_try(abi.encodeCall(HyperliquidPerpVenue.reduce, (1, 50, uint40(block.timestamp + 600)))), "dust reduce refused on any table");
        assertTrue(_try(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (4_000e6, 4_000e6))), "control: the withdrawal goes out");
        assertEq(coreWriter.count(), n + 2, "perp -> spot and spot -> EVM sent");
    }
}
