// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// RT-20261126-22 (red team, 2026-11-26). Attacker: none needed — a third party (Hyperliquid) changing the
/// market. The venue's health model is cross margin only (PERPS-DESIGN: "no isolated margin"), and the keeper
/// refuses both isolated signals by name (agent/src/perps/valuation.ts P1 and P4). The contract decodes the
/// same two signals and ignores both: `_live` compares only szDecimals and maxLeverage from perpAssetInfo
/// (onlyIsolated is never read), and `_short` never reads the position's isIsolated. So `open` sends a short
/// into an isolated-only market and records a cross-margin distance (~50 %) for a position that is liquidated
/// on a move of about one leverage step, and every later health read prices an isolated position as if it
/// were cross. Passing = the attack fails: both are refused by the contract, as the keeper refuses them.

import {HyperCorePerpAssetInfo, HyperCorePrecompiles} from "../../src/interfaces/IHyperCore.sol";
import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {PerpVenueRig} from "./PerpEntryLifetime.t.sol";

contract RedTeamPerpIsolatedTest is PerpVenueRig {
    uint64 constant MARK = 15_389_417;
    uint64 constant SZ = 500;
    int64 constant A0 = 3_900_000_000;

    function _isolatedOnly(bool only) internal {
        _pre(HyperCorePrecompiles.PERP_ASSET_INFO).script(
            abi.encode(ZEC),
            abi.encode(
                HyperCorePerpAssetInfo({coin: "ZEC", marginTableId: 52, szDecimals: SZ_DEC, maxLeverage: MAX_LEV, onlyIsolated: only})
            )
        );
    }

    function _tryOpen() internal returns (bool ok) {
        vm.roll(block.number + 1);
        vm.prank(alice);
        (ok,) = address(acct).call(
            abi.encodeCall(
                OilskinAccount.execWithCallback,
                (
                    address(venue),
                    0,
                    abi.encodeCall(
                        HyperliquidPerpVenue.open,
                        (HyperliquidPerpVenue.OpenParams({sz: SZ, maxSlippageBps: 50, deadline: uint40(block.timestamp + 600)}))
                    )
                )
            )
        );
    }

    function test_control_openIntoACrossMarket_isSent() public {
        _scene(MARK, 0, A0);
        uint256 n = coreWriter.count();
        assertTrue(_tryOpen(), "control: a cross-margin open goes through");
        assertEq(coreWriter.count(), n + 1, "control: the order was sent");
    }

    function test_openIntoAnIsolatedOnlyMarket_isRefused() public {
        _isolatedOnly(true);
        _scene(MARK, 0, A0);
        uint256 n = coreWriter.count();
        bool ok = _tryOpen();
        assertFalse(ok, "open was accepted in an isolated-only market, recording a cross-margin distance for an isolated short");
        assertEq(coreWriter.count(), n, "a short was sent into an isolated-only market");
    }

    function test_anIsolatedPosition_isNotPricedAsCross() public {
        _scene(MARK, 0, A0);
        assertTrue(_tryOpen(), "control: the open went through");
        // HyperCore reports the filled short as ISOLATED; the summary is otherwise consistent.
        _pre(HyperCorePrecompiles.POSITION).script(
            abi.encode(address(acct), uint16(ZEC)), abi.encode(-int64(SZ), uint64(0), int64(0), uint32(MAX_LEV), true)
        );
        uint64 ntl = SZ * MARK;
        _pre(HyperCorePrecompiles.ACCOUNT_MARGIN_SUMMARY).script(
            abi.encode(uint32(0), address(acct)), abi.encode(A0, uint64(0), ntl, A0)
        );
        (bool ok,) = address(venue).staticcall(abi.encodeWithSignature("health(address)", address(acct)));
        assertFalse(ok, "an isolated position was priced with the cross-margin distance: the venue reports a health the keeper itself refuses (P4)");
    }
}
