// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Red team pass 13 (ctr-venues). Adjacent to 27d04b6, OLDER code: 27d04b6 keeps every exit and `protect` open on a
/// moved margin table because "refusing them would leave the short with no exit and no rung" (RISKS §23). The same
/// re-tiering event can lower the market's maxLeverage, and `_live` (HyperliquidPerpVenue.sol, `VenueParamsChanged`)
/// then refuses EVERYTHING that reads it: the owner's reduce, addMargin, withdrawToEvm and the keeper's protect.
/// Property asserted (fails on main): after Hyperliquid lowers ZEC's max leverage, the owner's reduce-only buy and the
/// keeper's protect still go out. Place in contracts/test/redteam/.

import {HyperCorePerpAssetInfo, HyperCorePrecompiles} from "../../src/interfaces/IHyperCore.sol";
import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {PerpHealthLib} from "../../src/libraries/PerpHealthLib.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {PerpVenueRig} from "../audit-regressions/PerpEntryLifetime.t.sol";

contract RedTeamWfCtrVenuesLeverageMoveTest is PerpVenueRig {
    uint64 constant MARK = 15_389_417;
    uint64 constant SZ = 500;
    int64 constant A0 = 3_900_000_000;
    uint64 constant MARK_20 = 18_467_300; // +20 %: past the derisk rung (PerpMarginTable's scene)
    int64 constant A_20 = 2_361_058_500;

    function _lev(uint8 lev) internal {
        _pre(HyperCorePrecompiles.PERP_ASSET_INFO).script(
            abi.encode(ZEC), abi.encode(HyperCorePerpAssetInfo({coin: "ZEC", marginTableId: 52, szDecimals: SZ_DEC, maxLeverage: lev, onlyIsolated: false}))
        );
    }

    function _scenePastDerisk() internal {
        _scene(MARK, 0, A0);
        _open(SZ);
        _grantKeeper(0x0E, 1_000e6, 200);
        _scene(MARK_20, -int64(SZ), A_20);
    }

    function _tryProtect() internal returns (bool ok) {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({target: address(venue), value: 0, data: abi.encodeCall(HyperliquidPerpVenue.protect, (PerpHealthLib.RUNG_DERISK, 0, 104)), callback: false});
        vm.prank(keeper);
        try acct.execAsKeeper(calls) {
            ok = true;
        } catch {}
    }

    function _tryReduce() internal returns (bool ok) {
        vm.roll(block.number + 1);
        vm.prank(alice);
        try acct.execWithCallback(address(venue), 0, abi.encodeCall(HyperliquidPerpVenue.reduce, (SZ, 50, uint40(block.timestamp + 600)))) {
            ok = true;
        } catch {}
    }

    function test_attack_aLowerMaxLeverage_refusesTheExitAndTheRung() public {
        _scenePastDerisk();
        _lev(5); // Hyperliquid re-tiers ZEC to 5x
        assertTrue(_tryProtect(), "the keeper's protect still acts");
        assertTrue(_tryReduce(), "the owner's reduce-only buy still goes out");
    }

    function test_control_samePositionOnTheDeployedLeverage() public {
        _scenePastDerisk();
        assertTrue(_tryProtect(), "control: protect");
        assertTrue(_tryReduce(), "control: reduce");
    }
}
