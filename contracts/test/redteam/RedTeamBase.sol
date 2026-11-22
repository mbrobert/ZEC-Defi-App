// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Fixture} from "../Fixture.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice Shared helpers for the red-team suites (2026-11-21).
abstract contract RedTeamBase is Fixture {
    address mallory = makeAddr("mallory");
    address thief = makeAddr("thief");

    uint256 constant COLLATERAL = 1e8; // 1 cbBTC
    uint256 constant BORROW = 10_000e6; // HF well above the floor

    function setUp() public virtual override {
        super.setUp();
        // A launched deployment: the deploy script's hand-over closes the registry's launch window
        // (AUDIT-2026-11-22 RC-1). Attacks are run against that state, not against the bootstrap.
        vm.prank(registryOwner);
        registry.closeBootstrap();
        cbbtc.mint(alice, 10e8);
        vm.prank(alice);
        cbbtc.approve(address(permit2), type(uint256).max);
    }

    function _sel(bytes memory r) internal pure returns (bytes4 s) {
        if (r.length >= 4) s = bytes4(r);
    }

    /// Alice opens borrow-only on Aave: 1 cbBTC in, 10,000 USDC out into her account.
    function _openBorrowOnly(uint256 nonce) internal returns (uint256 hf) {
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: nonce,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, nonce, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = BORROW;
        p.deadline = block.timestamp + 10 minutes;
        hf = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p))), (uint256));
    }

    function _unwindP(address asset, uint256[] memory ids, uint256 repay, uint256 withdraw)
        internal
        view
        returns (StrategyRouter.UnwindParams memory u)
    {
        u.collateralAsset = asset;
        u.positionIds = ids;
        u.band = PriceBand({minSqrtPriceX96: 0, maxSqrtPriceX96: 0});
        u.repayAmount = repay;
        u.withdrawAmount = withdraw;
        u.deadline = block.timestamp + 10 minutes;
    }

    /// The keeper runs `calls`; returns (ok, revert selector).
    function _keeperTry(address k, OilskinAccount a, Call[] memory calls) internal returns (bool ok, bytes4 sel) {
        vm.prank(k);
        bytes memory r;
        (ok, r) = address(a).call(abi.encodeCall(OilskinAccount.execAsKeeper, (calls)));
        sel = _sel(r);
    }

    function _routerGrant(bytes4 sel, uint256 usdcLimit) internal {
        vm.prank(alice);
        acct.grant(keeper, _perm(address(router), sel, _limits1(address(usdc), usdcLimit), 0));
    }
}
