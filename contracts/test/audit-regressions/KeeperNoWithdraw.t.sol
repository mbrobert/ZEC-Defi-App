// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261126-12 (High): the fix's own edges (the red team's exploit is RedTeamKeeperWithdrawFloor.t.sol).
///         On the keeper path `unwind` refuses ANY collateral withdraw — the keeper's planner never sends one, and the
///         only bound it had was a floor the registry owner moves at once. The owner's own withdraw is unchanged.
contract KeeperNoWithdrawTest is RedTeamBase {
    function setUp() public override {
        super.setUp();
        _openBorrowOnly(1); // 1 cbBTC in, 10,000 USDC borrowed into the account: HF ~6.2
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
    }

    function _keeperUnwind(uint256 repay, uint256 withdraw) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(
            keeper,
            acct,
            _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), repay, withdraw)))))
        );
    }

    /// A withdraw that keeps HF far above any floor is refused all the same: the keeper does not move collateral.
    function test_keeper_smallWithdraw_farAboveTheFloor_refused() public {
        uint256 held = aaveVenue.collateral(address(acct), address(cbbtc));
        (bool ok, bytes4 sel) = _keeperUnwind(0, 1e6); // 0.01 cbBTC
        assertFalse(ok, "a keeper withdraw of any size is refused");
        assertEq(sel, StrategyRouter.KeeperCannotWithdraw.selector);
        assertEq(aaveVenue.collateral(address(acct), address(cbbtc)), held, "nothing moved");
    }

    /// With no debt the venue's floor check never runs (`_withdrawGated` skips it), so before the fix a keeper could
    /// withdraw everything; now it is refused.
    function test_keeper_withdrawWithNoDebt_refused() public {
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, 0))));
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "setup: the owner repaid everything");
        (bool ok, bytes4 sel) = _keeperUnwind(0, type(uint256).max);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperCannotWithdraw.selector);
    }

    function test_owner_withdraw_unchanged() public {
        uint256 before = cbbtc.balanceOf(address(acct));
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 0, 1e6))));
        assertEq(cbbtc.balanceOf(address(acct)), before + 1e6, "the owner's withdraw lands in the account, as before");
    }
}
