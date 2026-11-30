// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {ICollateralVenue} from "../../src/interfaces/ICollateralVenue.sol";
import {IMorphoBlue} from "../../src/interfaces/IMorphoBlue.sol";

/// @notice MASTER-PLAN Next up 122 (founder's answer 2026-11-29): the keeper needs each Morpho market's own debt and
///         health, in the order the venue's `repay` pays them, to judge an account with two owing markets and to size a
///         repay. `marketsOf(account)` is that view, built by the same worst-first ordering `repay` uses.
contract MorphoMarketsOfTest is Fixture {
    uint256 constant ONE_CBBTC = 1e8;

    function setUp() public override {
        super.setUp();
        cbbtc.mint(address(acct), 10e8);
        weth.mint(address(acct), 100e18);
        _switchToMorpho(address(cbbtc));
        _switchToMorpho(address(weth));
    }

    function _supply(address asset, uint256 amount) internal {
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.supply, (asset, amount)));
    }

    function _debtIn(bytes32 id) internal view returns (uint256) {
        (, uint128 shares,) = morpho.position(id, address(acct));
        (,, uint128 totalBorrowAssets, uint128 totalBorrowShares,,) = morpho.market(id);
        if (shares == 0) return 0;
        return (uint256(shares) * (uint256(totalBorrowAssets) + 1) + (uint256(totalBorrowShares) + 1e6 - 1))
            / (uint256(totalBorrowShares) + 1e6);
    }

    /// Two owing markets: cbBTC 30,000 (made the worst by halving its price), WETH 5,000 (borrowed straight at Morpho).
    function _twoOwing() internal {
        _supply(address(cbbtc), ONE_CBBTC);
        _supply(address(weth), 10e18);
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.borrow, (address(usdc), 30_000e6)));
        vm.startPrank(alice);
        acct.exec(
            address(morpho),
            0,
            abi.encodeCall(IMorphoBlue.borrow, (morphoVenue.marketParamsOf(address(weth)), 5_000e6, 0, address(acct), address(acct)))
        );
        vm.stopPrank();
        morphoOracleCbbtc.setPrice(_morphoPrice36(PRICE_CBBTC_E8 / 2, 8));
    }

    function test_marketsOf_isWorstFirst_withEachMarketsDebtAndHealth() public {
        _twoOwing();
        (address[] memory assets, uint256[] memory owed, uint256[] memory hf) = morphoVenue.marketsOf(address(acct));
        assertEq(assets.length, 2);
        assertEq(assets[0], address(cbbtc), "the worst market first");
        assertEq(assets[1], address(weth));
        assertEq(owed[0], _debtIn(morphoIdCbbtc));
        assertEq(owed[1], _debtIn(morphoIdWeth));
        assertEq(owed[0] + owed[1], morphoVenue.debt(address(acct), address(usdc)), "the rows sum to debt()");
        assertLt(hf[0], hf[1]);
        assertEq(hf[0], morphoVenue.healthFactor(address(acct)), "the venue's HF is the first row's");
    }

    function test_marketsOf_isTheOrderRepayPays() public {
        _twoOwing();
        (address[] memory assets, uint256[] memory owed,) = morphoVenue.marketsOf(address(acct));
        bytes32 first = morphoVenue.marketIdOf(assets[0]);
        bytes32 second = morphoVenue.marketIdOf(assets[1]);
        // A partial repay lands on row 0 only …
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.repay, (address(usdc), 1_000e6)));
        assertEq(_debtIn(first), owed[0] - 1_000e6);
        assertEq(_debtIn(second), owed[1]);
        // … and one past what row 0 owes clears it, then pays row 1.
        (, uint256[] memory owedNow,) = morphoVenue.marketsOf(address(acct));
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.repay, (address(usdc), owedNow[0] + 2_000e6)));
        assertEq(_debtIn(first), 0);
        assertEq(_debtIn(second), owed[1] - 2_000e6);
    }

    function test_marketsOf_debtFreeIsMax_andAnUnreadableOracleIsZero() public {
        _supply(address(cbbtc), ONE_CBBTC);
        _ownerExec(address(morphoVenue), abi.encodeCall(ICollateralVenue.borrow, (address(usdc), 10_000e6)));
        (address[] memory assets, uint256[] memory owed, uint256[] memory hf) = morphoVenue.marketsOf(address(acct));
        // cbBTC owes; WETH owes nothing → MAX, and sorts after it
        assertEq(assets[0], address(cbbtc));
        assertEq(owed[1], 0);
        assertEq(hf[1], type(uint256).max);
        morphoOracleCbbtc.setRevert(true);
        (, , uint256[] memory hf2) = morphoVenue.marketsOf(address(acct));
        assertEq(hf2[0], 0, "an owing market whose oracle cannot be read is 0, never a revert");
    }
}
