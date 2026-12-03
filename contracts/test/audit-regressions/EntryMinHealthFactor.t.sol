// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261126-23 (Low, red team 2026-11-26): nothing tied the HF the user was shown to the HF the open landed
///         at — the borrow is a fixed USDC amount sized from the page's price read, and the router checked only the
///         registry floor. Both opens now carry `minHealthFactor` (WAD, signed by the owner): the router refuses
///         `EntryHfTooLow(hf, required)` below max(floor, min(minHealthFactor, the venue's HF before the borrow)).
///         Review of bd2b43c: "the venue's HF" is the book the loan goes into. On Morpho Blue that is the supplied
///         collateral's own isolated market (`marketHealthFactor`), not the venue's worst market.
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

    function _pa(address asset, uint256 amount, uint256 nonce, uint256 borrow, uint256 minHf)
        internal
        view
        returns (StrategyRouter.BorrowOnlyParams memory p)
    {
        p = _p(nonce, borrow, minHf);
        p.collateralAsset = asset;
        p.collateralAmount = amount;
        p.permit.signature = _signPermit(asset, amount, nonce, block.timestamp + 10 minutes, address(acct));
    }

    /// Review of bd2b43c: on an isolated-market venue (Morpho Blue) the venue's `healthFactor` is its WORST market. An
    /// open of a second collateral there goes into its OWN market, so another market owing lower must neither cap the
    /// signed minimum nor stand in for the new market's HF: the shown 1.55 may not land at 1.46 because the cbBTC market
    /// already sits at 1.37.
    function _twoMorphoMarkets() internal {
        _switchToMorpho(address(cbbtc));
        _switchToMorpho(address(weth));
        weth.mint(alice, 100e18);
        vm.prank(alice);
        weth.approve(address(permit2), type(uint256).max);
        // 1 cbBTC (about 68,450 USDC of borrowing at the 86 % LLTV) against 50,000 USDC: that market at about 1.37.
        (bool ok,) = _open(_pa(address(cbbtc), COLLATERAL, 1, 50_000e6, 0));
        assertTrue(ok, "setup: the cbBTC market opens");
    }

    function test_RT23_isolatedMarket_otherMarketLower_doesNotCapTheMinimum() public {
        _twoMorphoMarkets();
        uint256 cbbtcHf = morphoVenue.healthFactor(address(acct));
        // 10 WETH (about 21,100 USDC of borrowing) against 14,500 USDC: the WETH market lands at about 1.455, under the
        // 1.55 the owner signed, while above the cbBTC market's 1.37.
        (bool ok, bytes memory ret) = _open(_pa(address(weth), 10e18, 2, 14_500e6, 1.55e18));
        assertFalse(ok, "RT-20261126-23: the WETH market landed under the HF the owner signed");
        assertEq(bytes4(ret), StrategyRouter.EntryHfTooLow.selector);
        (uint256 landed, uint256 required) = abi.decode(_args(ret), (uint256, uint256));
        assertEq(required, 1.55e18, "held to the signed minimum, not capped at the other market's HF");
        assertGt(landed, cbbtcHf, "the HF reported is the WETH market's own");
        assertLt(landed, 1.55e18);
    }

    function test_isolatedMarket_otherMarketLower_openAtItsOwnMinimumLands() public {
        _twoMorphoMarkets();
        uint256 cbbtcHf = morphoVenue.healthFactor(address(acct));
        // The same WETH open signed at 1.45: its own market lands at about 1.455, so it goes through although the
        // venue's worst market (cbBTC, about 1.37) is under that minimum.
        (bool ok,) = _open(_pa(address(weth), 10e18, 2, 14_500e6, 1.45e18));
        assertTrue(ok, "the new market's own HF decides, not the venue's worst");
        assertEq(morphoVenue.healthFactor(address(acct)), cbbtcHf, "the venue's worst is still the cbBTC market");
    }

    function _args(bytes memory ret) internal pure returns (bytes memory a) {
        a = new bytes(ret.length - 4);
        for (uint256 i = 0; i < a.length; i++) a[i] = ret[i + 4];
    }
}
