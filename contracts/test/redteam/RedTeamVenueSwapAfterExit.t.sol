// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "./RedTeamBase.sol";
import {RedTeamEvilVenue} from "./RedTeamMocks.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice RT-20261124-7. During a venue-change window the dashboard tells the user to "close the
///         position or revoke your keeper permission before then" (web/app/dashboard/page.tsx).
///         Closing is not enough. The owner's exit never clears `keeperAssetAllowed`, so after the
///         timelock the product's ordinary protection grant (one `unwind`, callbacks allowed) lets
///         the keeper name the closed asset. `_repayAcross` then nests the swapped-in venue as the
///         account's active peripheral, and its `execFromPeripheral` withdraws the user's OTHER
///         collateral (WETH on the honest Aave venue) to the thief. Aave `withdraw(asset,amt,to)` is
///         not a token op `_charge` recognises, so no grant budget bounds it.
///         Attacker: the registry owner (RISKS §16 accepts a venue swap after the timelock). The
///         new part is that the exit the product advises leaves the user exposed anyway, and the
///         HONEST keeper delivers the account. Passing = the attack fails.
contract RedTeamVenueSwapAfterExitTest is RedTeamBase {
    RedTeamEvilVenue evil;
    uint256 constant WETH_IN = 10e18;

    function setUp() public override {
        super.setUp();
        weth.mint(address(aave), 1_000e18);
        evil = new RedTeamEvilVenue(address(aave), address(weth), 1e18, thief);
        weth.mint(alice, WETH_IN);
        vm.prank(alice);
        weth.approve(address(permit2), type(uint256).max);
    }

    function test_closingTheSwappedAssetInTheWindowProtectsTheAccount() public {
        // 1. Alice opens on cbBTC; her open allows the keeper to name cbBTC.
        _openBorrowOnly(1);

        // 2. The registry owner proposes a hostile venue for cbBTC. The dashboard shows the banner.
        vm.prank(registryOwner);
        registry.proposeVenue(address(cbbtc), address(evil), makeAddr("feed"));

        // 3. Alice follows the banner: she closes the cbBTC position in full, inside the window.
        _ownerExec(
            address(router),
            abi.encodeCall(
                StrategyRouter.unwind,
                (_unwindP(address(cbbtc), new uint256[](0), type(uint256).max, type(uint256).max))
            )
        );
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "cbBTC loan repaid");

        // 4. She keeps a WETH position, which still needs the keeper's protection.
        StrategyRouter.BorrowOnlyParams memory p;
        p.collateralAsset = address(weth);
        p.collateralAmount = WETH_IN;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: 2,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(weth), WETH_IN, 2, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 5_000e6;
        p.deadline = block.timestamp + 10 minutes;
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openBorrowOnly, (p)));
        _routerGrant(StrategyRouter.unwind.selector, 1_000e6); // the product's protection grant

        // 5. The timelock passes and the swap is accepted.
        vm.warp(block.timestamp + REGISTRY_TIMELOCK);
        vm.prank(registryOwner);
        registry.acceptVenue(address(cbbtc));

        // 6. The keeper unwinds the asset the hostile venue reports as worst (cbBTC), as its valuation would pick.
        (bool ok,) = _keeperTry(
            keeper,
            acct,
            _one(
                _callP(
                    address(router),
                    abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 1, 0)))
                )
            )
        );
        ok; // either outcome: what matters is where the WETH went
        assertEq(
            weth.balanceOf(thief),
            0,
            "a user who closed the swapped asset inside the window was drained through it by the keeper"
        );
    }
}
