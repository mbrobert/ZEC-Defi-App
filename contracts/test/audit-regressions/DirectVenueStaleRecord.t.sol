// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {ILpVenue} from "../../src/interfaces/ILpVenue.sol";
import {ISlipstreamGauge} from "../../src/interfaces/ISlipstream.sol";

/// @notice Red team RT-20261127-11 (Low): the direct venue's own record of what it staked (7b302e7, review F1) keeps
///         an id that left Aero's gauge any other way. `_ownedBy` (SlipstreamLpVenue.sol:881-884) answers from
///         `GAUGE.stakedContains` whenever the record holds the id and never falls back to the NPM owner; the only
///         removals (close :277, closeMany :312) sit behind that same check, and the record's own comment (:97-101)
///         says such a stake "drops out by itself". So after the account's stake leaves the gauge outside the venue
///         (the owner's raw exec, or Aero's emergencyWithdraw once enabled), `positionsOf` still lists the NFT the
///         account now holds while `ownedPool` says it is not owned: close refuses it, the router's unwind closes
///         nothing, and the keeper skips it without a word (keeperDispatcher.ts `if (!owned) continue;`).
///         Asserts the SAFE outcome: an id `positionsOf` lists for the account is closable through the venue.
contract RedTeamDirectVenueStaleRecordTest is Fixture {
    function _open(uint256 a0) internal returns (uint256 id) {
        usdc.mint(address(acct), a0);
        bytes memory ret = _ownerExec(address(directVenue), abi.encodeCall(ILpVenue.open, (_openParams(POOL_ID_DIRECT, a0, 0, poolCbzecUsdc))));
        id = abi.decode(ret, (uint256));
    }

    function _listed(uint256 id) internal view returns (bool) {
        uint256[] memory ids = directVenue.positionsOf(address(acct));
        for (uint256 i = 0; i < ids.length; i++) if (ids[i] == id) return true;
        return false;
    }

    function test_control_aStakedPositionIsOwnedAndCloses() public {
        uint256 id = _open(10_000e6);
        assertTrue(gaugeCbzec.stakedContains(address(acct), id), "harness: staked by the venue");
        (, bool owned) = directVenue.ownedPool(id, address(acct));
        assertTrue(owned, "harness: owned while staked");
        _ownerExec(address(directVenue), abi.encodeCall(ILpVenue.close, (id, _band(poolCbzecUsdc, 1000))));
        assertFalse(_listed(id), "closed");
    }

    function test_anIdUnstakedOutsideTheVenue_isStillClosableThroughIt() public {
        uint256 id = _open(10_000e6);
        // The stake leaves the gauge outside the venue: the owner's own raw exec (the documented escape hatch).
        _ownerExecPlain(address(gaugeCbzec), abi.encodeCall(ISlipstreamGauge.withdraw, (id)));
        assertFalse(gaugeCbzec.stakedContains(address(acct), id), "harness: no longer staked");
        assertEq(npmCbzec.ownerOf(id), address(acct), "harness: the account holds the NFT");
        assertTrue(_listed(id), "harness: positionsOf still lists it");

        (, bool owned) = directVenue.ownedPool(id, address(acct));
        assertTrue(owned, "positionsOf lists an id that ownedPool disowns: the router closes nothing and the keeper skips it silently");
        // Setup (triage 2026-12-02): the band is read before the prank, whose one call `_band`'s slot0 read took.
        bytes memory closeCall = abi.encodeCall(ILpVenue.close, (id, _band(poolCbzecUsdc, 1000)));
        vm.prank(alice);
        (bool ok,) = address(acct).call(abi.encodeWithSignature("execWithCallback(address,uint256,bytes)", address(directVenue), 0, closeCall));
        assertTrue(ok, "the venue refuses to close an NFT the account holds and positionsOf lists");
    }

    /// The fix (triage 2026-12-02): the stale id is owned through the NPM, listed once, and its close drops the record,
    /// so a stake made again later is the record's only entry.
    function test_fix_theStaleIdIsListedOnceAndItsCloseDropsTheRecord() public {
        uint256 id = _open(10_000e6);
        _ownerExecPlain(address(gaugeCbzec), abi.encodeCall(ISlipstreamGauge.withdraw, (id)));
        uint256[] memory ids = directVenue.positionsOf(address(acct));
        assertEq(ids.length, 1, "listed once (from the NPM), not twice");
        assertEq(ids[0], id);
        _ownerExec(address(directVenue), abi.encodeCall(ILpVenue.close, (id, _band(poolCbzecUsdc, 1000))));
        assertEq(directVenue.positionsOf(address(acct)).length, 0, "closed and gone");
        uint256 id2 = _open(10_000e6);
        assertTrue(gaugeCbzec.stakedContains(address(acct), id2), "a later open stakes");
        ids = directVenue.positionsOf(address(acct));
        assertEq(ids.length, 1);
        assertEq(ids[0], id2);
    }
}
