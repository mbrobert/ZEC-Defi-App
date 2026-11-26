// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261126-12: the keeper's collateral withdraw through `StrategyRouter.unwind` is
///         bounded only by `REGISTRY.entryHfFloorWad()`, which the registry owner can lower at
///         once (no timelock, anything in (1e18, 10e18]). Keeper key + registry owner pull a
///         protected account to HF ~1.0001; a few bps of interest then makes it liquidatable.
///         Passing = the attack fails: the keeper-path withdraw is refused, or the account's
///         health factor after it is still at or above the pinned 1.25 floor.
contract RedTeamKeeperWithdrawFloor is RedTeamBase {
    uint256 constant PINNED_FLOOR = 1.25e18;
    // 1 cbBTC at PRICE_CBBTC_E8, LT 78 %, 10,000 USDC debt: leaving 0.1611 cbBTC puts HF at ~1.00016.
    uint256 constant EDGE_WITHDRAW = 83_890_000;

    function setUp() public override {
        super.setUp();
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
    }

    function _keeperUnwind(uint256 repay, uint256 withdraw) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(
            keeper,
            acct,
            _one(
                _callP(
                    address(router),
                    abi.encodeCall(
                        StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), repay, withdraw))
                    )
                )
            )
        );
    }

    /// The attack: the owner lowers the floor, the keeper withdraws to the edge in the same block.
    function test_loweredFloor_keeperCannotWithdrawToTheEdge() public {
        uint256 hfBefore = aaveVenue.healthFactor(address(acct));
        assertGt(hfBefore, 6e18, "setup: borrow-only opened at HF ~6.2");

        vm.prank(registryOwner);
        registry.setEntryHfFloor(1e18 + 1);

        (bool ok,) = _keeperUnwind(0, EDGE_WITHDRAW);
        uint256 hfAfter = aaveVenue.healthFactor(address(acct));

        if (ok) {
            // Show the consequence before failing: 2 bps of interest takes the account under 1.0.
            uint256 snap = vm.snapshotState();
            aave.accrueDebt(address(acct), address(usdc), 2);
            uint256 hfAccrued = aaveVenue.healthFactor(address(acct));
            vm.revertToState(snap);
            assertGe(
                hfAccrued,
                1e18,
                "defect: after the keeper's withdraw, 2 bps of interest made the account liquidatable (HF < 1.0)"
            );
        }
        assertTrue(
            !ok || hfAfter >= PINNED_FLOOR,
            "defect: keeper-path withdraw accepted under a floor the owner lowered at once; HF pulled from ~6.2 to ~1.0002"
        );
    }

    /// Control (passes today): with the pinned floor left alone, the same keeper withdraw is refused.
    function test_control_pinnedFloor_refusesEdgeWithdraw() public {
        (bool ok, bytes4 sel) = _keeperUnwind(0, EDGE_WITHDRAW);
        assertFalse(ok, "control: pinned floor refuses the edge withdraw");
        assertEq(sel, StrategyRouter.ExitHfTooLow.selector, "control: refused by ExitHfTooLow");
    }

    /// Control (passes today and after a fix): the honest keeper's repay-only rung still works.
    function test_control_keeperRepayOnly_stillWorks() public {
        uint256 hfBefore = aaveVenue.healthFactor(address(acct));
        (bool ok, bytes4 sel) = _keeperUnwind(500e6, 0);
        assertTrue(ok, "control: repay-only unwind reverted");
        assertEq(sel, bytes4(0), "control: no revert selector");
        assertGt(aaveVenue.healthFactor(address(acct)), hfBefore, "control: repay raised HF");
    }
}
