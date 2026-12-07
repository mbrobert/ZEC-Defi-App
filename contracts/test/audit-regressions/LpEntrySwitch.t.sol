// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {CollateralRegistry} from "../../src/registry/CollateralRegistry.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {PerpsRouter} from "../../src/router/PerpsRouter.sol";
import {PriceBand} from "../../src/interfaces/ILpVenue.sol";

/// @notice MASTER-PLAN Next up 24 / D26 (founder, 2026-11-26; answers 2026-11-29): the registry owner's switch that
///         closes NEW liquidity positions — every LP entry at once, enforced in the router, with a note the site shows.
///         Entry only: borrow-only opens, closes, unwinds, burns and sweeps are never gated, for the owner or the keeper.
contract LpEntrySwitchTest is RedTeamBase {
    bytes32 constant RECIPIENT = bytes32(uint256(0xbeef));

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    function _openParams(uint256 nonce) internal view returns (StrategyRouter.OpenParams memory p) {
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: nonce,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, nonce, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 10_000e6;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
    }

    function _lpOnlyParams() internal view returns (StrategyRouter.LpOnlyParams memory p) {
        p.usdcAmount = 1_000e6;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
    }

    function _close(uint8 reason) internal {
        vm.prank(registryOwner);
        registry.setLpEntriesClosed(true, reason);
    }

    function _ownerCall(bytes memory data) internal returns (bool ok, bytes4 sel) {
        vm.prank(alice);
        try acct.execWithCallback(address(router), 0, data) {
            ok = true;
        } catch (bytes memory r) {
            sel = _sel(r);
        }
    }

    function test_closed_bothLpEntriesRefusedByName() public {
        _close(1);
        (bool ok, bytes4 sel) = _ownerCall(abi.encodeCall(StrategyRouter.openLeveragedLp, (_openParams(1))));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.LpEntriesClosed.selector);
        usdc.mint(address(acct), 1_000e6);
        (ok, sel) = _ownerCall(abi.encodeCall(StrategyRouter.openLpOnly, (_lpOnlyParams())));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.LpEntriesClosed.selector);
    }

    function test_closed_noExitAndNoBorrowOnlyOpenIsGated() public {
        // an LP opened while the switch is open
        uint256 id = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (_openParams(1)))), (uint256));
        _close(1);
        // a borrow-only open is not an LP entry
        _openBorrowOnly(2);
        // the owner's unwind with and without ids
        StrategyRouter.UnwindParams memory u = _unwindP(address(cbbtc), new uint256[](0), 1e6, 0);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        u = _unwindP(address(cbbtc), ids, type(uint256).max, 0);
        u.band = _band(poolWethUsdc, 1000);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (u)));
        // the burn and the sweep
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (RECIPIENT)));
        StrategyRouter.BurnParams memory b;
        b.positionIds = new uint256[](0);
        b.band = PriceBand({minSqrtPriceX96: 0, maxSqrtPriceX96: 0});
        b.burnAmount = 1e6;
        b.minFinalityThreshold = 2000;
        b.deadline = block.timestamp + 10 minutes;
        usdc.mint(address(acct), 1e6);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (b)));
        address[] memory tokens = new address[](1);
        tokens[0] = address(usdc);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.sweep, (tokens)));
    }

    function test_closed_aKeeperRepayStillRuns() public {
        _openBorrowOnly(1);
        _routerGrant(StrategyRouter.unwind.selector, 1_000_000e6);
        _close(1);
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), 1e6, 0))))));
        assertTrue(ok, "protection never waits on the switch");
    }

    /// Next up 105: the two exits item 24's review left unpinned. `_requireLpEntryOpen` has two call sites (the two LP
    /// opens), so these are ungated by construction; the pins keep it that way.
    function test_closed_theOwnersBurnToPerpStillRuns() public {
        _ownerExecPlain(address(perpsRouter), abi.encodeCall(PerpsRouter.setPerpRecipient, (makeAddr("perp-account"))));
        usdc.mint(address(acct), 1_000e6);
        _close(1);
        PerpsRouter.BurnToPerpParams memory p =
            PerpsRouter.BurnToPerpParams({amount: 1_000e6, maxFee: 0, minFinalityThreshold: 2000, deadline: block.timestamp + 10 minutes});
        uint256 burned = abi.decode(_ownerExec(address(perpsRouter), abi.encodeCall(PerpsRouter.burnToPerp, (p))), (uint256));
        assertEq(burned, 1_000e6, "the perp margin crossing is an exit path, never gated by the LP-entry switch");
    }

    function test_closed_aKeeperCloseLpAndBurnStillRuns() public {
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (RECIPIENT)));
        _routerGrant(StrategyRouter.closeLpAndBurn.selector, 5_000e6);
        usdc.mint(address(acct), 1_000e6);
        _close(1);
        StrategyRouter.BurnParams memory b;
        b.positionIds = new uint256[](0);
        b.band = PriceBand({minSqrtPriceX96: 0, maxSqrtPriceX96: 0});
        b.burnAmount = 1_000e6;
        b.minFinalityThreshold = 2000;
        b.deadline = block.timestamp + 10 minutes;
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (b)))));
        assertTrue(ok, "the keeper's cross-chain rung never waits on the switch");
    }

    function test_reopened_theOpensWorkAgain() public {
        _close(1);
        vm.prank(registryOwner);
        registry.setLpEntriesClosed(false, 0);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (_openParams(1))));
        usdc.mint(address(acct), 1_000e6);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLpOnly, (_lpOnlyParams())));
    }

    /// RT-20261129-8: the reason is a code the site maps to its own fixed sentence; the registry carries no owner text.
    function test_onlyTheOwnerFlipsIt_andTheEventCarriesTheReasonCode() public {
        vm.prank(mallory);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, mallory));
        registry.setLpEntriesClosed(true, 1);
        vm.expectEmit(address(registry));
        emit CollateralRegistry.LpEntriesClosed(true, 1);
        _close(1);
        assertTrue(registry.lpEntriesClosed());
        assertEq(registry.lpEntriesReason(), 1);
        vm.prank(registryOwner);
        registry.setLpEntriesClosed(false, 0);
        assertFalse(registry.lpEntriesClosed());
        assertEq(registry.lpEntriesReason(), 0);
    }
}
