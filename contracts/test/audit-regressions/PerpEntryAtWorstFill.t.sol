// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PerpHealthLib} from "../../src/libraries/PerpHealthLib.sol";
import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {PerpVenueRig} from "./PerpEntryLifetime.t.sol";

/// @notice AUDIT-2026-11-22 SC-2 (Low). `open` measured the entry distance from the account value and the notional at
///         the MARK, then sent an IOC sell that may fill up to `maxSlippageBps` (≤ 500) below it: an immediate loss of
///         up to ntl × band the mark-priced figures never saw. At the floor with a 5 % band the floor check passed and
///         the record said HF 1.75 for a short that could be standing at 1.62. `open` now measures from the worst fill
///         the band allows — account value less ceil(ntl × band / 10^4) — for the floor, the record and the reserve;
///         `reduce` re-records from its buy's worst fill by the same rule.
contract PerpEntryAtWorstFillRegressionTest is PerpVenueRig {
    uint64 constant MARK = 10_000_000; // 1000.0000
    uint64 constant SZ = 1_000; // 10.00 ZEC: $10,000 of notional at the mark
    uint256 constant NTL = 10_000e6;
    int64 constant A_FLOOR = 5_000_000_000; // the floor exactly at the mark: d 4285

    function _openAt(uint16 bandBps) internal returns (bytes memory) {
        return abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: SZ, maxSlippageBps: bandBps, deadline: uint40(block.timestamp + 600)})));
    }

    function test_atTheMarksFloor_aFivePercentBand_isRefused() public {
        _scene(MARK, 0, A_FLOOR);
        assertEq(PerpHealthLib.distanceBps(A_FLOOR, NTL, MMR), 4285, "at the mark the old check passed");
        // worst fill: $5,000 less ceil($10,000 x 500 / 10^4) = $4,500 -> floor((4500 - 500) x 10^4 / 10500) = 3809
        assertEq(PerpHealthLib.distanceBps(A_FLOOR - 500e6, NTL, MMR), 3809);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.EntryDistanceTooLow.selector, 3809, 4285));
        _owner(_openAt(500));
        assertEq(coreWriter.count(), 0, "no sell was sent");
    }

    function test_atTheMarksFloor_aZeroBand_opensAsBefore() public {
        _scene(MARK, 0, A_FLOOR);
        (uint32 d, uint32 hf) = abi.decode(_owner(_openAt(0)), (uint32, uint32));
        assertEq(d, 4285);
        assertEq(hf, 17_497);
        assertEq(coreWriter.count(), 1);
        assertEq(_entry().distanceBps, 4285);
    }

    function test_theRecordedHfAndReserve_areTheWorstFills() public {
        // the reference: a zero band at the floor's account value records d 4285 and its reserve
        _scene(MARK, 0, A_FLOOR);
        _owner(_openAt(0));
        HyperliquidPerpVenue.Entry memory atFloor = _entry();
        // a fresh account state: $5,500 with a 5 % band. At the mark that is d 4761, HF 1.9087; at the worst fill it is
        // $5,500 - $500 = $5,000, the floor's own figures
        _scene(MARK, 0, A_FLOOR + 500e6);
        assertEq(PerpHealthLib.distanceBps(A_FLOOR + 500e6, NTL, MMR), 4761);
        (uint32 d, uint32 hf) = abi.decode(_owner(_openAt(500)), (uint32, uint32));
        assertEq(d, 4285, "the distance the worst fill leaves, not the mark's 4761");
        assertEq(hf, 17_497, "the recorded HF is the worst fill's 1.7497, not the mark's 1.9087");
        HyperliquidPerpVenue.Entry memory e = _entry();
        assertEq(e.distanceBps, 4285);
        assertEq(e.hfBps, 17_497);
        assertEq(e.reserveE6, atFloor.reserveE6, "the reserve is sized from the worst fill too");
    }

    function test_aBandThatCanEatTheWholeBalance_isRefusedByName() public {
        // $400 against a $10,000 notional: a 5 % band can lose $500, leaving -$100
        _scene(MARK, 0, 400e6);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.AccountValueNotPositive.selector, int64(-100e6)));
        _owner(_openAt(500));
    }

    function test_reduce_reRecordsFromTheBuysWorstFill() public {
        _scene(MARK, 0, A_FLOOR + 500e6);
        _owner(_openAt(0));
        _scene(MARK, -int64(SZ), A_FLOOR + 500e6);
        // half off with a 5 % band: $5,500 less ceil($5,000 bought x 500 / 10^4) = $5,250 against $5,000 left
        _owner(abi.encodeCall(HyperliquidPerpVenue.reduce, (500, 500, uint40(block.timestamp + 600))));
        uint256 want = PerpHealthLib.distanceBps(A_FLOOR + 250e6, 5_000e6, MMR);
        assertEq(want, 9523);
        assertEq(_entry().distanceBps, want);
        assertEq(_entry().hfBps, PerpHealthLib.equivalentHfBps(want));
        assertTrue(want != PerpHealthLib.distanceBps(A_FLOOR + 500e6, 5_000e6, MMR), "the mark's figure would be higher");
    }
}
