// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {ICollateralVenue} from "../../src/interfaces/ICollateralVenue.sol";
import {IOilskinAccount} from "../../src/interfaces/IOilskinAccount.sol";

/// @notice Next up 98 (fresh-eyes review of afbc3bb): since Next up 22 the venues refuse a keeper-driven withdraw
///         themselves, so `StrategyRouter.unwind`'s own `KeeperCannotWithdraw` is no longer reached by any test — and
///         a venue the registry later points at may not carry the check. This proves the router's backstop alone.
///
///         The venue is made blind with `vm.mockCalls` on the account's `keeperActor()`: the router asks it ONCE, at
///         the top of `unwind`, and caches the answer (the keeper); every later ask — the venue's — answers "nobody".
///         Deleting the router's line makes `test_routerBackstop_refusesAKeeperWithdrawABlindVenueWouldPay` fail.
contract RouterKeeperWithdrawBackstopTest is RedTeamBase {
    function setUp() public override {
        super.setUp();
        _openBorrowOnly(1); // 1 cbBTC in, 10,000 USDC borrowed into the account: HF ~6.2
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6);
    }

    /// The first ask of `keeperActor()` answers `first`; every later ask answers nobody.
    function _keeperActorAnswers(address first) internal {
        bytes[] memory answers = new bytes[](2);
        answers[0] = abi.encode(first);
        answers[1] = abi.encode(address(0));
        vm.mockCalls(address(acct), abi.encodeCall(IOilskinAccount.keeperActor, ()), answers);
    }

    /// Control: with `keeperActor()` answering nobody, the venue's own check is blind, and a keeper's direct venue
    /// withdraw goes through — so the case below really rests on the router alone.
    function test_control_theMockBlindsTheVenue() public {
        vm.prank(alice);
        acct.grant(keeper, _perm(address(aaveVenue), ICollateralVenue.withdraw.selector, _limits1(address(cbbtc), 1), 0));
        _keeperActorAnswers(address(0));
        uint256 held = aaveVenue.collateral(address(acct), address(cbbtc));
        (bool ok,) = _keeperTry(
            keeper, acct, _one(_call(address(aaveVenue), abi.encodeCall(ICollateralVenue.withdraw, (address(cbbtc), 1e6))))
        );
        assertTrue(ok, "control: a blind venue pays a keeper-driven withdraw");
        assertEq(aaveVenue.collateral(address(acct), address(cbbtc)), held - 1e6);
    }

    /// The router knows the keeper is driving (its one ask answered the keeper); the venue does not. The router's
    /// own check refuses, and nothing moves.
    function test_routerBackstop_refusesAKeeperWithdrawABlindVenueWouldPay() public {
        _keeperActorAnswers(keeper);
        uint256 held = aaveVenue.collateral(address(acct), address(cbbtc));
        (bool ok, bytes4 sel) = _keeperTry(
            keeper,
            acct,
            _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 0, 1e6)))))
        );
        assertFalse(ok, "the router let a keeper withdraw collateral through a venue without the check");
        assertEq(sel, StrategyRouter.KeeperCannotWithdraw.selector);
        assertEq(aaveVenue.collateral(address(acct), address(cbbtc)), held, "nothing left the venue");
    }
}
