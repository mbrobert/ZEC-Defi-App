// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// Red team 2026-11-29 — RT-20261129-1 (found reviewing afbc3bb, Next up 22): the keeper may no longer WITHDRAW from a
/// venue, but nothing stops it BORROWING. With a grant on `router.openBorrowOnly` (one the product never issues), a
/// keeper key calls it with collateralAmount = 0: `_supplyAndBorrow` borrows on the owner's account and re-records
/// `entryHfWad` from the HF the keeper chose — the ladder it is judged against — while `_rerecordEntryHf` deliberately
/// skips the keeper ("marking its own homework"). The prize is the owner's HF pushed toward the floor with the
/// keeper's protection loosened to match.
/// Passing = the attack fails: the keeper's call is refused, the debt and the recorded entry HF are unchanged.
contract RedTeamKeeperBorrowTest is RedTeamBase {
    function test_keeper_cannotBorrowThroughOpenBorrowOnly_norRewriteItsLadder() public {
        uint256 hf0 = _openBorrowOnly(1);
        uint256 entry0 = router.entryHfWad(address(acct));
        uint256 debt0 = aaveVenue.debt(address(acct), address(usdc));
        assertEq(entry0, hf0, "control: the owner's open recorded its HF");

        _routerGrant(StrategyRouter.openBorrowOnly.selector, 1e12);
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = 0; // nothing pulled: the path the Permit2 test does not cover
        p.borrowAmount = BORROW / 10; // keeps the account above the floor, so the venue's own check passes
        p.deadline = block.timestamp + 10 minutes;
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p)))));

        assertFalse(ok, "a keeper borrowed on the owner's account through openBorrowOnly");
        assertEq(aaveVenue.debt(address(acct), address(usdc)), debt0, "the owner's debt grew");
        assertEq(router.entryHfWad(address(acct)), entry0, "the keeper re-recorded the entry HF its ladder is judged against");
    }
}
