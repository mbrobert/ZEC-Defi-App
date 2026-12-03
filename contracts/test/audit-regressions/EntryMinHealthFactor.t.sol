// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261126-23 (Low, red team 2026-11-26): nothing tied the HF the user was shown to the HF the open landed
///         at — the borrow is a fixed USDC amount sized from the page's price read, and the router checked only the
///         registry floor. Both opens now carry `minHealthFactor` (WAD, signed by the owner): the router refuses
///         `EntryHfTooLow(hf, required)` below max(floor, min(minHealthFactor, the venue's HF before the borrow)).
contract EntryMinHealthFactorTest is RedTeamBase {
    function _p(uint256 nonce, uint256 borrow, uint256 minHf) internal view returns (StrategyRouter.BorrowOnlyParams memory p) {
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: nonce,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, nonce, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = borrow;
        p.minHealthFactor = minHf;
        p.deadline = block.timestamp + 10 minutes;
    }

    function _open(StrategyRouter.BorrowOnlyParams memory p) internal returns (bool ok, bytes memory ret) {
        vm.prank(alice);
        (ok, ret) = address(acct).call(abi.encodeWithSignature(
            "execWithCallback(address,uint256,bytes)", address(router), 0, abi.encodeCall(StrategyRouter.openBorrowOnly, (p))
        ));
    }

    /// What the HF lands at for this borrow, measured on a snapshot (the same open with no minimum).
    function _landedHf(uint256 borrow) internal returns (uint256 hf) {
        uint256 snap = vm.snapshotState();
        (bool ok, bytes memory ret) = _open(_p(99, borrow, 0));
        assertTrue(ok, "setup: the open lands with no minimum");
        hf = abi.decode(abi.decode(ret, (bytes)), (uint256));
        vm.revertToState(snap);
    }

    function test_RT23_openBelowTheSignedMinimum_refusedByName() public {
        uint256 hf = _landedHf(BORROW);
        // The page showed (and the owner signed) a higher HF than this borrow lands at: the price read lied, or fell.
        uint256 shown = hf + 0.2e18;
        (bool ok, bytes memory ret) = _open(_p(1, BORROW, shown));
        assertFalse(ok, "RT-20261126-23: the open landed under the HF the owner signed");
        assertEq(ret, abi.encodeWithSelector(StrategyRouter.EntryHfTooLow.selector, hf, shown));
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "nothing borrowed");
    }

    function test_openAtOrAboveTheSignedMinimum_lands() public {
        uint256 hf = _landedHf(BORROW);
        (bool ok,) = _open(_p(1, BORROW, hf));
        assertTrue(ok, "landing exactly at the signed minimum is accepted");
        assertEq(router.entryHfWad(address(acct)), hf);
    }

    function test_zeroMinimum_isTheFloorAlone() public {
        (bool ok,) = _open(_p(1, BORROW, 0));
        assertTrue(ok);
    }

    /// A top-up of a book that already owes LOWER than the new loan alone: capped at the book's HF before the borrow,
    /// so the top-up is held to that book, not refused for landing between the two.
    function test_topUpOfALowerBook_heldToThatBookOnly() public {
        // A first open, deep: 1 cbBTC against 30,000 USDC (HF about 2.07, a low book).
        (bool ok,) = _open(_p(1, BORROW * 3, 0));
        assertTrue(ok, "setup: the low book opens");
        uint256 bookHf = aaveVenue.healthFactor(address(acct));
        // A second, shallow loan (1 cbBTC against 1,000 USDC: about 62 on its own), signed at a minimum far above where
        // the merged book can land. Held to the book it joins instead, it lands.
        (ok,) = _open(_p(2, BORROW / 10, 100e18));
        assertTrue(ok, "a top-up of a lower book is held to that book's HF, not the new loan's");
        uint256 merged = aaveVenue.healthFactor(address(acct));
        assertGt(merged, bookHf, "the merged book sits between the two");
        // ...but never below the book it joins: a third loan that drags the book under where it was is refused.
        (ok,) = _open(_p(3, BORROW * 2, 100e18));
        assertFalse(ok, "a top-up that drags the book under its HF before the borrow is refused");
    }
}
