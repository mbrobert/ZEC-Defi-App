// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {stdStorage, StdStorage} from "forge-std/Test.sol";
import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {PriceBand} from "../../src/interfaces/ILpVenue.sol";
import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {PerpHealthLib} from "../../src/libraries/PerpHealthLib.sol";
import {ICollateralVenue} from "../../src/interfaces/ICollateralVenue.sol";
import {exitVenuesHash} from "../ExitVenuesHash.sol";

/// @notice MASTER-PLAN Next up 10 (founder's decisions 2026-11-27). Before this, a keeper's `unwind` closed any
///         account's LP (liquidity provision) — a HEALTHY one included — and sold its leg against the LP pool's own
///         price (RT-20261124-30: 88.7 % of fair after one held TWAP window). Now, on the keeper path, an `unwind`
///         that names position ids is refused `KeeperAccountHealthy` unless the account's lending HF (health factor)
///         on the asset's exit venues is below the repay rung's DISARM of the ladder its recorded entry HF derives —
///         the keeper's own rule (`healthMonitor.ts` `resolveLadder`). No record, or one under 1.10, runs the fixed
///         1.25 floor ladder (disarm 1.18), never the registry's live floor. A venue reading 0 (a Morpho market
///         whose oracle reverts) or owing only dust is unreadable, not unhealthy. A keeper `closeLpAndBurn` is refused
///         while the account owes on Base — otherwise it was a way round the gate (RT-20261127-4). Repay-only keeper calls and every
///         owner call are unchanged.
contract KeeperUnwindHealthGateTest is RedTeamBase {
    using stdStorage for StdStorage;

    bytes32 constant RECIPIENT = bytes32(uint256(0x50a1));
    uint256 constant WETH_FEE = 5e18;
    /// The fixture's open (1 cbBTC, 30,000 USDC borrowed) records an entry above 2.00, so its ladder is the 2.00-capped
    /// one: repay 1.64, disarm 1.73 (shared `ladderFor`, pinned for perps in HyperliquidPerpVenue.t.sol).
    uint256 constant DISARM_CAPPED = 1.73e18;
    uint256 constant TRIGGER_CAPPED = 1.64e18;
    /// The fixed floor ladder (entry 1.13 since Next up 89; 1.25 before): repay 1.09, disarm 1.11.
    uint256 constant DISARM_FLOOR = 1.11e18;

    uint256 cbbtcPrice = PRICE_CBBTC_E8;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    // ------------------------------------------------------------ helpers

    function _open() internal returns (uint256 id) {
        StrategyRouter.OpenParams memory p;
        p.collateralAsset = address(cbbtc);
        p.collateralAmount = COLLATERAL;
        p.permit = StrategyRouter.Permit2Pull({
            nonce: 1,
            deadline: block.timestamp + 10 minutes,
            signature: _signPermit(address(cbbtc), COLLATERAL, 1, block.timestamp + 10 minutes, address(acct))
        });
        p.borrowAmount = 30_000e6;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
        (id,) = abi.decode(
            _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLeveragedLp, (p))), (uint256, uint256)
        );
        engine.setPendingFee(id, address(weth), WETH_FEE);
        vm.prank(alice);
        acct.grant(
            keeper,
            _perm(address(router), StrategyRouter.unwind.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0)
        );
    }

    function _ids(uint256 a) internal pure returns (uint256[] memory arr) {
        arr = new uint256[](1);
        arr[0] = a;
    }

    /// The honest keeper's close: quote at spot, 200 bps, the LP pool's spacing, repay everything it raises.
    function _u(uint256 id) internal view returns (StrategyRouter.UnwindParams memory u) {
        u = _unwindP(address(cbbtc), _ids(id), type(uint256).max, 0);
        u.band = _band(poolWethUsdc, 1000);
        uint256 s = poolWethUsdc.sqrtPriceX96();
        u.swap = StrategyRouter.SwapQuote({
            quotedIn: 1e18,
            quotedOut: Math.mulDiv(Math.mulDiv(1e18, s, 2 ** 96), s, 2 ** 96),
            maxSlippageBps: 200,
            routeData: abi.encode(int24(100))
        });
    }

    function _keeperUnwind(uint256 id) internal returns (bool ok, bytes4 sel) {
        return _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_u(id))))));
    }

    /// Move the Aave cbBTC price so the account's HF lands just at or under `targetWad` (HF is linear in price).
    function _setAaveHf(uint256 targetWad) internal returns (uint256 hf) {
        uint256 now_ = aaveVenue.healthFactor(address(acct));
        cbbtcPrice = (cbbtcPrice * targetWad) / now_;
        aave.setPrice(address(cbbtc), cbbtcPrice);
        hf = aaveVenue.healthFactor(address(acct));
        assertLe(hf, targetWad, "set-up: HF at or under the target");
        assertGt(hf, targetWad - 0.005e18, "set-up: HF within 0.005 of the target");
    }

    function _setRecord(uint256 wad) internal {
        stdstore.target(address(router)).sig("entryHfWad(address)").with_key(address(acct)).checked_write(wad);
    }

    // ------------------------------------------------------------ the threshold

    function test_threshold_isTheRecordedLaddersRepayDisarm_orTheFixedFloorLadders() public {
        assertEq(router.keeperGateThresholdWad(address(acct)), DISARM_FLOOR, "no record: the fixed 1.13 ladder");
        _open();
        assertGt(router.entryHfWad(address(acct)), 2e18, "set-up: the fixture opens above 2.00");
        assertEq(router.keeperGateThresholdWad(address(acct)), DISARM_CAPPED, "an entry above 2.00: the capped ladder");
        _setRecord(1.1299e18);
        assertEq(router.keeperGateThresholdWad(address(acct)), DISARM_FLOOR, "a record under 1.13: the floor ladder");
        _setRecord(1.13e18);
        assertEq(router.keeperGateThresholdWad(address(acct)), DISARM_FLOOR, "entry 1.13 is the floor ladder itself");
        _setRecord(1.25e18);
        assertEq(router.keeperGateThresholdWad(address(acct)), 1.18e18, "a 1.25 record keeps its own ladder: repay 1.16, disarm 1.18");
        // the registry's live floor does not move it (decision of 2026-11-27)
        _setRecord(0);
        vm.prank(registryOwner);
        registry.setEntryHfFloor(1.6e18);
        assertEq(router.keeperGateThresholdWad(address(acct)), DISARM_FLOOR, "the registry floor is not read");
    }

    /// The router's threshold is the keeper's: shared `ladderFor` on the record truncated to 4 decimals, the floor
    /// ladder under 1.13. It never reverts, and stays between the smallest repay disarm (1.11, entry 1.13) and 1.73.
    function testFuzz_threshold_neverRevertsAndMatchesTheLadder(uint256 wad) public {
        wad = bound(wad, 0, 100e18);
        _setRecord(wad);
        uint256 t = router.keeperGateThresholdWad(address(acct));
        uint256 bps = wad / 1e14;
        uint256 expected = bps < PerpHealthLib.MIN_LADDER_ENTRY_HF_BPS
            ? DISARM_FLOOR
            : uint256(PerpHealthLib.ladderFor(bps).disarm[PerpHealthLib.RUNG_REPAY]) * 1e14;
        assertEq(t, expected);
        assertGe(t, 1.11e18);
        assertLe(t, DISARM_CAPPED);
    }

    // ------------------------------------------------------------ the gate on unwind

    function test_keeperClose_ofAHealthyAccount_isRefusedByName_withItsHfAndThreshold() public {
        uint256 id = _open();
        uint256 hf = aaveVenue.healthFactor(address(acct));
        Call[] memory calls = _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_u(id)))));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(StrategyRouter.KeeperAccountHealthy.selector, address(acct), hf, DISARM_CAPPED));
        acct.execAsKeeper(calls);
    }

    function test_keeperClose_justAtTheDisarm_refused_justUnder_passes() public {
        uint256 id = _open();
        cbbtcPrice = (cbbtcPrice * DISARM_CAPPED) / aaveVenue.healthFactor(address(acct)) + 1e6;
        aave.setPrice(address(cbbtc), cbbtcPrice);
        assertGe(aaveVenue.healthFactor(address(acct)), DISARM_CAPPED, "set-up: at or over the disarm");
        (bool ok, bytes4 sel) = _keeperUnwind(id);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector);
        _setAaveHf(DISARM_CAPPED - 0.001e18);
        (ok,) = _keeperUnwind(id);
        assertTrue(ok, "under the repay rung's disarm the keeper closes");
    }

    function test_keeperClose_betweenTheTriggerAndTheDisarm_passes_soARetryFinishes() public {
        uint256 id = _open();
        uint256 hf = _setAaveHf((TRIGGER_CAPPED + DISARM_CAPPED) / 2);
        assertGt(hf, TRIGGER_CAPPED);
        (bool ok,) = _keeperUnwind(id);
        assertTrue(ok);
    }

    function test_keeperClose_withNoRecord_usesTheFloorLadder() public {
        uint256 id = _open();
        _setRecord(0);
        _setAaveHf(1.12e18);
        (bool ok, bytes4 sel) = _keeperUnwind(id);
        assertFalse(ok, "1.12 is over the floor ladder's 1.11 disarm");
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector);
        _setAaveHf(1.10e18);
        (ok,) = _keeperUnwind(id);
        assertTrue(ok);
    }

    function test_keeperClose_aboveTheFloorLadder_isRefusedEvenWhenTheRecordIsThin() public {
        uint256 id = _open();
        _setRecord(1.05e18); // under 1.13: no ladder derives from it
        _setAaveHf(1.30e18);
        (bool ok, bytes4 sel) = _keeperUnwind(id);
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector);
    }

    function test_keeperClose_aMorphoOracleThatReverts_readsUnreadable_notUnhealthy() public {
        _switchToMorpho(address(cbbtc));
        uint256 id = _open();
        bytes32 listHash = exitVenuesHash(registry, address(cbbtc)); // read before the prank: a staticcall uses it up
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), listHash))); // Next up 44: a list with a previous venue needs the owner's explicit allow
        morphoOracleCbbtc.setRevert(true);
        assertEq(morphoVenue.healthFactor(address(acct)), 0, "set-up: Morpho reads HF 0 on an oracle revert");
        (bool ok, bytes4 sel) = _keeperUnwind(id);
        assertFalse(ok, "an unreadable HF must not open the gate");
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector);
    }

    function test_keeperClose_aDustDebtMarket_doesNotOpenTheGate() public {
        _switchToMorpho(address(cbbtc));
        uint256 id = _open();
        bytes32 listHash = exitVenuesHash(registry, address(cbbtc)); // read before the prank: a staticcall uses it up
        vm.prank(alice);
        acct.exec(address(router), 0, abi.encodeCall(StrategyRouter.setKeeperAsset, (address(cbbtc), listHash))); // Next up 44: a list with a previous venue needs the owner's explicit allow
        // the owner repays all but 50 units (dust) from USDC already in the account
        uint256 owed = morphoVenue.debt(address(acct), address(usdc));
        usdc.mint(address(acct), owed);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwindP(address(cbbtc), new uint256[](0), owed - 50, 0))));
        assertLe(morphoVenue.debt(address(acct), address(usdc)), 100, "set-up: only dust is owed");
        // a collapse in the market's price: the dust market's HF falls under 1 while it owes nothing that matters
        morphoOracleCbbtc.setPrice(50e28);
        uint256 hf = morphoVenue.healthFactor(address(acct));
        assertGt(hf, 0, "set-up: a readable HF");
        assertLt(hf, 1e18, "set-up: the dust market reads under 1");
        (bool ok, bytes4 sel) = _keeperUnwind(id);
        assertFalse(ok, "a dust market must not open the gate");
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector);
    }

    function test_keeperRepayOnly_onAHealthyAccount_isNotGated() public {
        _open();
        usdc.mint(address(acct), 1_000e6);
        StrategyRouter.UnwindParams memory u = _unwindP(address(cbbtc), new uint256[](0), 1_000e6, 0);
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
        assertTrue(ok, "repaying from the account's own USDC closes nothing and stays open to the keeper");
    }

    function test_ownerClose_ofAHealthyAccount_isNotGated() public {
        uint256 id = _open();
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_u(id))));
    }

    // ------------------------------------------------------------ closeLpAndBurn

    function _burnP(uint256 id) internal view returns (StrategyRouter.BurnParams memory b) {
        b.positionIds = _ids(id);
        b.band = _band(poolWethUsdc, 1000);
        uint256 s = poolWethUsdc.sqrtPriceX96();
        b.swap = StrategyRouter.SwapQuote({
            quotedIn: 1e18,
            quotedOut: Math.mulDiv(Math.mulDiv(1e18, s, 2 ** 96), s, 2 ** 96),
            maxSlippageBps: 200,
            routeData: abi.encode(int24(100))
        });
        b.burnAmount = type(uint256).max;
        b.maxFee = 0;
        b.minFinalityThreshold = 2000;
        b.deadline = block.timestamp + 10 minutes;
    }

    function _lpOnly() internal returns (uint256 id) {
        usdc.mint(address(acct), 10_000e6);
        StrategyRouter.LpOnlyParams memory p;
        p.usdcAmount = 10_000e6;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
        id = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openLpOnly, (p))), (uint256));
    }

    function _burnGrant() internal {
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (RECIPIENT)));
        vm.prank(alice);
        acct.grant(
            keeper,
            _perm(address(router), StrategyRouter.closeLpAndBurn.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0)
        );
    }

    function test_keeperBurn_onAnAccountThatOwesOnBase_isRefusedByName_idsOrNot() public {
        uint256 lev = _open();
        _burnGrant();
        uint256 owed = aaveVenue.debt(address(acct), address(usdc));
        Call[] memory calls = _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(lev)))));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(StrategyRouter.KeeperBurnWithBaseDebt.selector, address(acct), address(aaveVenue), owed));
        acct.execAsKeeper(calls);
        // idle USDC is the Base keeper's remedy too: a keeper burn with no ids is refused the same way
        usdc.mint(address(acct), 1_000e6);
        StrategyRouter.BurnParams memory b = _burnP(lev);
        b.positionIds = new uint256[](0);
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (b)))));
        assertFalse(ok);
        assertEq(sel, StrategyRouter.KeeperBurnWithBaseDebt.selector);
    }

    function test_keeperBurn_ofCrossChainLp_passes_evenAfterTheEngineReKeysIt() public {
        uint256 only = _lpOnly();
        _burnGrant();
        // A re-key REPLACES the id (ISnuggleVault FACT 2) and the record with it (Next up 70). Mid-fight — an id that is
        // not the loop's, every last resort's by construction and not tied to an id since item 10 — the burn still runs:
        // with the account owing nothing on Base, a burn is refused only an id the router KNOWS is a Base position's.
        uint256 rekeyed = engine.rekey(only);
        assertTrue(rekeyed != only);
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(rekeyed))))));
        assertTrue(ok, "the cross-chain mirror still closes the LP it opened, whatever its id is now");
        assertTrue(router.lpOnlyId(address(acct), rekeyed), "the burned id is re-recorded as the loop's");
    }

    function test_keeperBurn_aDebtViewThatReverts_whereTheAccountHolds_isRefusedAsMax() public {
        _switchToMorpho(address(cbbtc));
        _open(); // the leveraged book is on Morpho
        _burnGrant();
        vm.mockCallRevert(address(morphoVenue), abi.encodeWithSelector(ICollateralVenue.debt.selector), "debt unreadable");
        StrategyRouter.BurnParams memory b = _burnP(0);
        b.positionIds = new uint256[](0);
        usdc.mint(address(acct), 1_000e6);
        Call[] memory calls = _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (b))));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(StrategyRouter.KeeperBurnWithBaseDebt.selector, address(acct), address(morphoVenue), type(uint256).max));
        acct.execAsKeeper(calls);
    }

    /// Review N2: a broken venue the account never used does not switch every account's burn off.
    function test_keeperBurn_aDebtViewThatReverts_whereTheAccountHoldsNothing_passes() public {
        uint256 only = _lpOnly();
        _burnGrant();
        _switchToMorpho(address(cbbtc)); // Aave is now a previous venue
        vm.mockCallRevert(address(aaveVenue), abi.encodeWithSelector(ICollateralVenue.debt.selector), "debt unreadable");
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(only))))));
        assertTrue(ok);
    }

    /// Review N1: an asset still waiting out its registration delay (`activeConfig` reverts) does not stop the burn.
    function test_keeperBurn_whileAnAssetWaitsOutItsRegistration_passes() public {
        uint256 only = _lpOnly();
        _burnGrant();
        vm.prank(registryOwner);
        registry.register(address(aero), address(aaveVenue), makeAddr("feed-aero"), false, "pending");
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(only))))));
        assertTrue(ok, string(abi.encodePacked("refused: ", sel)));
    }

    /// RT-20261127-23: a pending registration is skipped, so the only way the registry owner can switch the burn off
    /// with a venue of its choosing is to wait out the timelock in public.
    function test_keeperBurn_aJunkVenueCountsOnlyOnceItsRegistrationIsActive() public {
        uint256 only = _lpOnly();
        _burnGrant();
        address junk = address(new ClaimsEveryoneOwesForGate());
        vm.prank(registryOwner);
        registry.register(address(aero), junk, makeAddr("feed-junk"), false, "");
        (bool ok,) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(only))))));
        assertTrue(ok, "pending: skipped");
        vm.warp(registry.activeFrom(address(aero)));
        uint256 again = _lpOnly();
        (bool ok2, bytes4 sel) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(again))))));
        assertFalse(ok2, "active after the timelock: counted again");
        assertEq(sel, StrategyRouter.KeeperBurnWithBaseDebt.selector);
    }

    function test_ownerBurn_onAnAccountThatOwesOnBase_isUnchanged() public {
        uint256 lev = _open();
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (RECIPIENT)));
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnP(lev))));
    }
}

/// A venue that says every account owes it (RT-20261127-23's shape).
contract ClaimsEveryoneOwesForGate {
    function debt(address, address) external pure returns (uint256) {
        return 1e9;
    }

    function collateral(address, address) external pure returns (uint256) {
        return 1;
    }
}
