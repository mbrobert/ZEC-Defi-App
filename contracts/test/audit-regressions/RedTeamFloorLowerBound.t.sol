// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261126-13. The registry accepts an entry floor anywhere above 1.0 at once
///         (`CollateralRegistry._setEntryHfFloor`), although `packages/shared/src/health.ts` says a floor must
///         sit at or above MIN_LADDER_ENTRY_HF = 1.10, the lowest entry HF the keeper can derive a ladder for.
///         A floor under it lets users enter where the keeper's least ladder cannot protect them, and it was the
///         lever RT-20261126-12 used. Passing = a floor under 1.10 is refused, and at the lowest floor the bound
///         allows the keeper still cannot withdraw (the RT-20261126-12 regression, carried over once this lands:
///         RT-12's original test lowers the floor to 1e18 + 1, which this fix refuses in its setup).
contract RedTeamFloorLowerBoundTest is RedTeamBase {
    // packages/shared/src/health.ts MIN_LADDER_ENTRY_HF: 1.13 since Next up 89 (founder, 2026-11-28; 1.10 when this
    // proof was written). Only this constant and the messages naming it moved; every assertion is the red team's.
    uint256 constant MIN_LADDER_ENTRY_HF_WAD = 1.13e18;

    function _setFloor(uint256 wad) internal returns (bool ok) {
        vm.prank(registryOwner);
        (ok,) = address(registry).call(abi.encodeWithSignature("setEntryHfFloor(uint256)", wad));
    }

    function test_floorUnderTheLadderMinimum_refused() public {
        assertFalse(_setFloor(1e18 + 1), "the registry owner set the entry floor to 1.0000...01");
        assertFalse(_setFloor(MIN_LADDER_ENTRY_HF_WAD - 1), "the registry owner set the entry floor under 1.13");
    }

    function test_control_floorAtTheLadderMinimum_accepted() public {
        assertTrue(_setFloor(MIN_LADDER_ENTRY_HF_WAD), "a floor of exactly 1.13 must stay settable");
    }

    /// RT-20261126-12, at the lowest floor the bound allows: the keeper still cannot withdraw.
    function test_rt12_atTheLowestAllowedFloor_keeperCannotWithdraw() public {
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 20_000e6);
        assertTrue(_setFloor(MIN_LADDER_ENTRY_HF_WAD), "setup: lower the floor as far as the bound allows");
        (bool ok,) = _keeperTry(
            keeper,
            acct,
            _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 0, COLLATERAL / 2)))))
        );
        assertFalse(ok, "the keeper withdrew collateral at a lowered floor");
        assertEq(aaveVenue.collateral(address(acct), address(cbbtc)), COLLATERAL, "collateral stays with the venue");
    }
}
