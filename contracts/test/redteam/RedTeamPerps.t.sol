// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OilskinAccount} from "../../src/account/OilskinAccount.sol";
import {Call, Permission, TokenLimit} from "../../src/interfaces/IOilskinAccount.sol";
import {HyperCorePerpAssetInfo, HyperCorePrecompiles} from "../../src/interfaces/IHyperCore.sol";
import {HyperCoreLib} from "../../src/libraries/HyperCoreLib.sol";
import {PerpHealthLib} from "../../src/libraries/PerpHealthLib.sol";
import {HyperliquidPerpVenue} from "../../src/venues/HyperliquidPerpVenue.sol";
import {MockCoreWriter} from "../mocks/MockHyperCore.sol";
import {PerpVenueRig} from "../audit-regressions/PerpEntryLifetime.t.sol";

/// @dev A contract that answers the two account reads the venue makes (keeperActor, grantEpoch) and accepts
///      execFromPeripheral without doing anything: a stranger dressed as an account.
contract RedTeamFakePerpAccount {
    address public keeperActor;
    uint256 public grantEpoch;

    function setActor(address a) external {
        keeperActor = a;
    }

    function execFromPeripheral(Call[] calldata calls) external pure returns (bytes[] memory results) {
        results = new bytes[](calls.length);
    }
}

/// @dev Exposes the two libraries' edges for expectRevert.
contract RedTeamPerpMathHarness {
    function distance(int256 a, uint256 n, uint256 m) external pure returns (uint256) {
        return PerpHealthLib.distanceBps(a, n, m);
    }

    function hfEq(uint256 d) external pure returns (uint256) {
        return PerpHealthLib.equivalentHfBps(d);
    }

    function dForHf(uint256 hf) external pure returns (uint256) {
        return PerpHealthLib.distanceBpsForHf(hf);
    }

    function ntl(int64 szi, uint64 mark, uint8 szDec) external pure returns (uint256) {
        return PerpHealthLib.notionalE6(szi, mark, szDec);
    }

    function ladder(uint256 e) external pure returns (PerpHealthLib.Ladder memory) {
        return PerpHealthLib.ladderFor(e);
    }
}

/// @notice Red team 2026-11-22: the perps venue (HyperliquidPerpVenue, HyperCoreLib, PerpHealthLib). Each test is one
///         attack by a patient, well-funded attacker; passing means the attack is refused. A test named
///         test_EXPLOIT_* asserts the safe outcome for an attack believed to succeed (it is expected to FAIL until fixed).
contract RedTeamPerpsTest is PerpVenueRig {
    // the D2 scene (HyperliquidPerpVenue.t.sol): 5.00 ZEC short against $3,900 of perp balance
    uint64 constant MARK = 15_389_417;
    uint64 constant SZ = 500;
    int64 constant A0 = 3_900_000_000;
    uint32 constant HF0 = 17_699; // the LIVE HF at the mark; the open RECORDS 17_550 (SC-2: worst fill of its 50 bp band)
    uint64 constant MARK_10 = 16_928_359;
    int64 constant A_10 = 3_130_529_000;
    uint64 constant MARK_20 = 18_467_300;
    int64 constant A_20 = 2_361_058_500;
    uint64 constant MARK_40 = 21_545_184;
    int64 constant A_40 = 822_116_500;

    address bob = makeAddr("bob");
    address stranger = makeAddr("stranger");

    function setUp() public override {
        super.setUp();
        _scene(MARK, 0, A0);
        _open(SZ);
        _scene(MARK, -int64(SZ), A0); // the open filled
    }

    // ------------------------------------------------------------ helpers

    function _deadline() internal view returns (uint40) {
        return uint40(block.timestamp + 600);
    }

    /// ABI word i of an encoded CoreWriter action (after the 4-byte version + id prefix).
    function _word(bytes memory action, uint256 i) internal pure returns (uint256 w) {
        assembly ("memory-safe") {
            w := mload(add(action, add(36, mul(i, 32))))
        }
    }

    function _protectN(uint8 rung, uint64 topUp, uint64 reduceSz, uint256 n) internal view returns (Call[] memory calls) {
        calls = new Call[](n);
        for (uint256 i = 0; i < n; i++) {
            calls[i] = Call({target: address(venue), value: 0, data: abi.encodeCall(HyperliquidPerpVenue.protect, (rung, topUp, reduceSz)), callback: false});
        }
    }

    function _misgrant(bytes4 sel) internal {
        vm.prank(alice);
        acct.grant(
            keeper,
            Permission({target: address(venue), selector: sel, maxValuePerPeriod: 0, tokenLimits: new TokenLimit[](0), period: 1 days, expiry: uint40(block.timestamp + 30 days), allowCallback: true})
        );
    }

    function _keeperCallExpectNotOwner(bytes memory data) internal {
        Call[] memory calls = new Call[](1);
        calls[0] = Call({target: address(venue), value: 0, data: data, callback: false});
        vm.prank(keeper);
        vm.expectRevert(HyperliquidPerpVenue.NotOwnerPath.selector);
        acct.execAsKeeper(calls);
    }

    function _assertSameEntry(HyperliquidPerpVenue.Entry memory a, HyperliquidPerpVenue.Entry memory b) internal {
        assertEq(a.distanceBps, b.distanceBps, "entry distance");
        assertEq(a.hfBps, b.hfBps, "entry hf");
        assertEq(a.sz, b.sz, "entry size");
        assertEq(a.reserveE6, b.reserveE6, "entry reserve");
        assertEq(a.at, b.at, "entry time");
    }

    function _hf() internal view returns (uint256 hf) {
        (,,,,,, hf,) = venue.health(address(acct));
    }

    function _venueWithMessenger() internal returns (HyperliquidPerpVenue v) {
        HyperliquidPerpVenue.Config memory c;
        c.coreWriter = address(coreWriter);
        c.usdc = address(usdc);
        c.usdcAdapter = address(adapter);
        c.cctpMessenger = makeAddr("cctp-messenger-placeholder");
        c.perpAsset = ZEC;
        c.szDecimals = SZ_DEC;
        c.maxLeverage = MAX_LEV;
        c.usdcWeiDecimals = 8;
        c.usdcEvmDecimals = 6;
        c.baseDomain = 6;
        c.minEntryMarginBps = 5_000;
        c.maxNotionalE6 = 25_000e6;
        c.maxMarkOracleDeviationBps = 100;
        c.defaultReserveMultipleBps = 10_000;
        c.marginTableId = 52; // the table the mocked perpAssetInfo names (facts: ZEC is on 52)
        v = new HyperliquidPerpVenue(c);
    }

    // ============================================================ strangers and wrong callers

    /// An EOA calls every external mutating function directly: the account read fails on an address with no code.
    function test_stranger_EOA_cannotCallAnyVenueFunction() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        HyperliquidPerpVenue.Entry memory before = _entry();
        bytes[] memory datas = new bytes[](11);
        datas[0] = abi.encodeCall(HyperliquidPerpVenue.fundCore, (1e6, 0));
        datas[1] = abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: SZ, maxSlippageBps: 50, deadline: _deadline()})));
        datas[2] = abi.encodeCall(HyperliquidPerpVenue.addMargin, (1e6));
        datas[3] = abi.encodeCall(HyperliquidPerpVenue.reduce, (100, 50, _deadline()));
        datas[4] = abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (1e6, 1e6));
        datas[5] = abi.encodeCall(HyperliquidPerpVenue.burnToBase, (1e6, 0));
        datas[6] = abi.encodeCall(HyperliquidPerpVenue.setBaseRecipient, (bytes32(uint256(uint160(stranger)))));
        datas[7] = abi.encodeCall(HyperliquidPerpVenue.setReserveMultipleBps, (1));
        datas[8] = abi.encodeCall(HyperliquidPerpVenue.setPerpGrant, (stranger, uint40(block.timestamp + 1 days), 1 days, 0x0E, 1, 1, 50));
        datas[9] = abi.encodeCall(HyperliquidPerpVenue.clearPerpGrant, ());
        datas[10] = abi.encodeCall(HyperliquidPerpVenue.protect, (PerpHealthLib.RUNG_EMERGENCY, 0, SZ));
        for (uint256 i = 0; i < datas.length; i++) {
            vm.prank(stranger);
            (bool ok,) = address(venue).call(datas[i]);
            assertFalse(ok, "a stranger's direct call is refused");
        }
        _assertSameEntry(_entry(), before);
        assertEq(coreWriter.count(), 1, "nothing sent beyond the open");
        assertEq(venue.perpGrantOf(address(acct)).keeper, keeper);
    }

    /// A contract that answers like an account can only ever write its OWN slots, and cannot reach alice's grant.
    function test_spoofedAccountContract_onlyTouchesItsOwnSlots() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        RedTeamFakePerpAccount fake = new RedTeamFakePerpAccount();
        vm.prank(address(fake));
        venue.setBaseRecipient(bytes32(uint256(1)));
        vm.prank(address(fake));
        venue.setReserveMultipleBps(1);
        vm.prank(address(fake));
        venue.setPerpGrant(keeper, uint40(block.timestamp + 30 days), 1 days, 0x0E, type(uint64).max, type(uint64).max, 500);
        assertEq(venue.baseRecipient(address(acct)), bytes32(0), "alice's burn destination untouched");
        assertEq(venue.reserveMultipleBps(address(acct)), 0);
        HyperliquidPerpVenue.PerpGrant memory g = venue.perpGrantOf(address(acct));
        assertEq(g.reduceSzPerPeriod, 200, "alice's grant untouched");
        assertEq(g.maxSlippageBps, 50);
        // the fake now claims the real keeper as its actor: protect judges the FAKE's own (empty) record
        fake.setActor(keeper);
        vm.prank(address(fake));
        vm.expectRevert(HyperliquidPerpVenue.NoEntry.selector);
        venue.protect(PerpHealthLib.RUNG_EMERGENCY, 0, 100);
        // and its clearPerpGrant clears only its own grant
        fake.setActor(address(0));
        vm.prank(address(fake));
        venue.clearPerpGrant();
        assertEq(venue.perpGrantOf(address(acct)).keeper, keeper);
        assertEq(venue.perpGrantOf(address(acct)).reduceSpent, 0);
    }

    /// A keeper the owner (mis)granted on EVERY owner selector still cannot reach one: the actor slot is set.
    function test_keeper_misgrantedOnEveryOwnerSelector_isRefusedNotOwnerPath() public {
        bytes4[10] memory sels = [
            HyperliquidPerpVenue.fundCore.selector,
            HyperliquidPerpVenue.open.selector,
            HyperliquidPerpVenue.addMargin.selector,
            HyperliquidPerpVenue.reduce.selector,
            HyperliquidPerpVenue.withdrawToEvm.selector,
            HyperliquidPerpVenue.burnToBase.selector,
            HyperliquidPerpVenue.setBaseRecipient.selector,
            HyperliquidPerpVenue.setReserveMultipleBps.selector,
            HyperliquidPerpVenue.setPerpGrant.selector,
            HyperliquidPerpVenue.clearPerpGrant.selector
        ];
        for (uint256 i = 0; i < sels.length; i++) {
            _misgrant(sels[i]);
        }
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.fundCore, (1e6, 0)));
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: SZ, maxSlippageBps: 50, deadline: _deadline()}))));
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.addMargin, (1e6)));
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.reduce, (100, 50, _deadline())));
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (1e6, 1e6)));
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.burnToBase, (1e6, 0)));
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.setBaseRecipient, (bytes32(uint256(uint160(keeper))))));
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.setReserveMultipleBps, (1)));
        _keeperCallExpectNotOwner(
            abi.encodeCall(HyperliquidPerpVenue.setPerpGrant, (keeper, uint40(block.timestamp + 30 days), 1 days, 0x0E, type(uint64).max, type(uint64).max, 500))
        );
        _keeperCallExpectNotOwner(abi.encodeCall(HyperliquidPerpVenue.clearPerpGrant, ()));
        assertEq(venue.baseRecipient(address(acct)), bytes32(0));
        assertEq(venue.perpGrantOf(address(acct)).keeper, address(0), "the keeper wrote itself no grant");
        assertEq(coreWriter.count(), 1);
    }

    /// The keeper alice granted cannot act on bob's account: no account permission there, and with one, no PerpGrant.
    function test_keeper_cannotProtectAnotherUsersAccount() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        OilskinAccount bobAcct = OilskinAccount(payable(factory.createAccount(bob)));
        Call[] memory calls = _protectN(PerpHealthLib.RUNG_EMERGENCY, 0, 100, 1);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(OilskinAccount.NotGranted.selector, keeper, address(venue), HyperliquidPerpVenue.protect.selector));
        bobAcct.execAsKeeper(calls);
        vm.prank(bob);
        bobAcct.grant(
            keeper,
            Permission({target: address(venue), selector: HyperliquidPerpVenue.protect.selector, maxValuePerPeriod: 0, tokenLimits: new TokenLimit[](0), period: 1 days, expiry: uint40(block.timestamp + 30 days), allowCallback: true})
        );
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.NotGrantedKeeper.selector, keeper));
        bobAcct.execAsKeeper(calls);
        assertEq(venue.perpGrantOf(address(acct)).reduceSpent, 0, "alice's budget untouched");
    }

    // ============================================================ the entry record

    /// D9: no sequence of keeper actions, at any rung, rewrites the ladder it is judged against.
    function test_protect_neverWritesTheEntry_atAnyRung() public {
        _grantKeeper(0x0E, 1_000e6, 1_000);
        HyperliquidPerpVenue.Entry memory before = _entry();
        _scene(MARK_10, -int64(SZ), A_10);
        _protect(PerpHealthLib.RUNG_REPAY, 100e6, 0);
        _assertSameEntry(_entry(), before);
        _scene(MARK_20, -int64(SZ), A_20);
        _protect(PerpHealthLib.RUNG_DERISK, 50e6, 100);
        _assertSameEntry(_entry(), before);
        _scene(MARK_40, -int64(SZ), A_40);
        _protect(PerpHealthLib.RUNG_EMERGENCY, 0, 300);
        _assertSameEntry(_entry(), before);
        assertEq(coreWriter.count(), 5);
    }

    /// PV-1 leftover record, then a LONG opened through the owner's raw hatch: the keeper cannot "protect" a long.
    function test_staleRecord_longPosition_keeperAndOwnerPathsRefuse() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        _reduce(SZ);
        _scene(MARK, 300, A0); // flipped long outside the venue
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(PerpHealthLib.NotAShort.selector, int64(300)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_REPAY, 1e6, 0));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(PerpHealthLib.NotAShort.selector, int64(300)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_EMERGENCY, 0, 100));
        assertEq(coreWriter.count(), 2, "only the open and the reduce");
    }

    /// PV-1 leftover record, then a NEW short opened through the hatch: the keeper is still bound by the live health,
    /// the old ladder's rungs and its budget, and still never writes the record.
    function test_staleRecord_newShortThroughTheHatch_keeperBoundByLiveHealthAndBudget() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        HyperliquidPerpVenue.Entry memory old = _entry();
        _reduce(SZ);
        _scene(MARK, 0, 3_880_000_000); // the close filled
        // the owner's own hatch: a raw sell straight to CoreWriter, outside `open`
        vm.prank(alice);
        acct.exec(address(coreWriter), 0, abi.encodeCall(MockCoreWriter.sendRawAction, (HyperCoreLib.encodeLimitOrder(ZEC, false, 150_000_000_000, 300_000_000, false, HyperCoreLib.TIF_IOC))));
        _scene(MARK, -300, A0);
        PerpHealthLib.Ladder memory l = venue.ladderOf(address(acct));
        uint256 hf = _hf();
        assertGe(hf, l.hf[PerpHealthLib.RUNG_REPAY], "healthy by the old ladder");
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.RungNotCrossed.selector, PerpHealthLib.RUNG_DERISK, hf, l.hf[PerpHealthLib.RUNG_DERISK]));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_DERISK, 0, 100));
        // stressed: the keeper acts, inside its budget only
        _scene(MARK_20, -300, 600_000_000);
        assertLt(_hf(), l.hf[PerpHealthLib.RUNG_EMERGENCY]);
        _protect(PerpHealthLib.RUNG_EMERGENCY, 0, 200);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceBudgetExceeded.selector, uint64(1), uint64(0)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_EMERGENCY, 0, 1));
        _assertSameEntry(_entry(), old);
    }

    /// PV-2 keeps the previous ladder when an owner's reduce lands under 1.10. Try to use that kept ladder to grow
    /// risk: every risk-growing path re-checks the floor against LIVE health and is refused.
    function test_PV2_keptLadder_cannotBeUsedToGrowRisk() public {
        // SC-2: open measures from the worst fill its 50 bp band allows, A - ceil(10_000e6 x 50 / 10^4) = A - 50e6;
        // A = 5_050e6 leaves 5_000e6, the same d 4285 / HF 1.7497 this scene recorded at the mark with A = 5_000e6.
        _scene(10_000_000, 0, 5_050_000_000);
        _open(1_000);
        _scene(10_000_000, -1_000, 1_000_000_000);
        _reduce(250);
        _scene(10_000_000, -750, 1_000_000_000);
        assertEq(_entry().hfBps, 17_497, "the kept ladder");
        uint256 floor_ = venue.minEntryDistanceBps();
        uint256 dOut = PerpHealthLib.distanceBps(int256(999_000_000), 7_500_000_000, MMR);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ExitDistanceTooLow.selector, dOut, floor_));
        _owner(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (1e6, 0)));
        uint256 dLive = PerpHealthLib.distanceBps(int256(1_000_000_000), 7_500_000_000, MMR);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ExitDistanceTooLow.selector, dLive, floor_));
        _owner(abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (0, 1e6)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.PositionOpen.selector, int64(-750)));
        acct.execWithCallback(address(venue), 0, abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: 100, maxSlippageBps: 50, deadline: _deadline()}))));
        HyperliquidPerpVenue.Entry memory e = _entry();
        assertEq(e.hfBps, 17_497);
        assertEq(e.sz, 750);
        assertEq(coreWriter.count(), 3, "the two opens and the reduce, nothing else");
    }

    // ============================================================ order construction

    /// Two full reduces against the same live read (one block): both are reduce-only IOC buys of exactly the size,
    /// so HyperCore cannot flip the account long; a reduce over the size is refused; PV-1 keeps the record.
    function test_ownerReduceTwiceInOneBlock_bothReduceOnly_noFlip() public {
        HyperliquidPerpVenue.Entry memory before = _entry();
        _reduce(SZ);
        _reduce(SZ);
        for (uint256 i = 1; i <= 2; i++) {
            bytes memory a = coreWriter.actions(i);
            assertEq(_word(a, 0), ZEC, "asset");
            assertEq(_word(a, 1), 1, "a buy");
            assertEq(_word(a, 3), uint256(SZ) * 1e6, "exactly the size, 10^8");
            assertEq(_word(a, 4), 1, "reduce-only");
            assertEq(_word(a, 5), HyperCoreLib.TIF_IOC, "IOC");
            assertEq(coreWriter.senders(i), address(acct));
        }
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceExceedsPosition.selector, uint64(SZ + 1), SZ));
        _reduce(SZ + 1);
        _assertSameEntry(_entry(), before);
    }

    /// The keeper batches two emergency reduces whose sum exceeds the position: each is under the stale size, both
    /// pass, and both carry reduce-only, so the venue's engine caps the total at the position.
    function test_protect_twoReducesOverTheSizeInOneTransaction_bothReduceOnly() public {
        _grantKeeper(0x0E, 1_000e6, 2_000);
        _scene(MARK_40, -int64(SZ), A_40);
        vm.prank(keeper);
        acct.execAsKeeper(_protectN(PerpHealthLib.RUNG_EMERGENCY, 0, 300, 2));
        assertEq(coreWriter.count(), 3);
        for (uint256 i = 1; i <= 2; i++) {
            bytes memory a = coreWriter.actions(i);
            assertEq(_word(a, 1), 1, "a buy");
            assertEq(_word(a, 4), 1, "reduce-only");
            assertEq(_word(a, 3), 300 * 1e6);
        }
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceExceedsPosition.selector, uint64(501), SZ));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_EMERGENCY, 0, 501));
    }

    /// A top-up and a reduce in one protect: the class transfer goes first, then the reduce-only buy, both sent by
    /// the account itself (margin cannot be routed elsewhere).
    function test_protect_topUpThenReduce_orderedAndSentByTheAccount() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        _scene(MARK_20, -int64(SZ), A_20);
        _protect(PerpHealthLib.RUNG_DERISK, 100e6, 50);
        assertEq(coreWriter.count(), 3);
        assertEq(coreWriter.actions(1), HyperCoreLib.encodeUsdClassTransfer(100e6, true), "spot to perp, first");
        assertEq(_word(coreWriter.actions(2), 1), 1);
        assertEq(_word(coreWriter.actions(2), 4), 1);
        assertEq(coreWriter.senders(1), address(acct));
        assertEq(coreWriter.senders(2), address(acct));
    }

    // ============================================================ protect: rungs, budgets, price

    /// The rung test is strict: HF one step above the threshold is refused, one step below acts.
    function test_protect_rungBoundary_strictlyUnderTheThreshold() public {
        _scene(10_000_000, 0, 3_900_000_000);
        _open(SZ); // entry HF above 2.00: the acting rungs are capped at 1.64 / 1.36 / 1.09
        _grantKeeper(0x0E, 1_000e6, 200);
        assertEq(venue.ladderOf(address(acct)).hf[PerpHealthLib.RUNG_REPAY], 16_400);
        _scene(10_000_000, -int64(SZ), 2_299_500_000);
        assertEq(_hf(), 16_401);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.RungNotCrossed.selector, PerpHealthLib.RUNG_REPAY, uint256(16_401), uint256(16_400)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_REPAY, 1e6, 0));
        _scene(10_000_000, -int64(SZ), 2_299_000_000);
        assertEq(_hf(), 16_398);
        _protect(PerpHealthLib.RUNG_REPAY, 1e6, 0);
        assertEq(coreWriter.count(), 3);
    }

    /// Rung spoofing: naming a deeper rung than the live HF has crossed is refused; naming a shallower one only buys a
    /// top-up, never a reduce; a healthy account refuses every rung.
    function test_protect_rungSpoofing_overstatedRefused_understatedCannotReduce() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        assertEq(_hf(), HF0);
        for (uint8 r = 1; r <= 3; r++) {
            uint32 threshold = venue.ladderOf(address(acct)).hf[r];
            vm.prank(keeper);
            vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.RungNotCrossed.selector, r, uint256(HF0), threshold));
            acct.execAsKeeper(_protectCall(r, 1e6, 0));
        }
        _scene(MARK_10, -int64(SZ), A_10);
        assertEq(_hf(), 14_378);
        // SC-2: setUp's open records HF 1.7550 (worst fill of its 50 bp band; HyperliquidPerpVenue.t.sol HF_OPEN), so
        // derisk = round100(10^6 + 7550 x 36) = 12_700 and emergency = round100(10^6 + 7550 x 9) = 10_700.
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.RungNotCrossed.selector, PerpHealthLib.RUNG_DERISK, uint256(14_378), uint256(12_700)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_DERISK, 0, 67));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.RungNotCrossed.selector, PerpHealthLib.RUNG_EMERGENCY, uint256(14_378), uint256(10_700)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_EMERGENCY, 0, 67));
        _scene(MARK_40, -int64(SZ), A_40);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceNotAllowedAtRung.selector, PerpHealthLib.RUNG_REPAY));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_REPAY, 0, 67));
        _protect(PerpHealthLib.RUNG_REPAY, 1e6, 0);
        assertEq(coreWriter.count(), 2, "only the open and the one top-up");
    }

    /// Budget bypass by batching calls in one transaction, by waiting just under the period, and by re-sending.
    function test_protect_budgetBypassByBatching_isRefused() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        uint256 t0 = block.timestamp;
        _scene(MARK_20, -int64(SZ), A_20);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceBudgetExceeded.selector, uint64(100), uint64(0)));
        acct.execAsKeeper(_protectN(PerpHealthLib.RUNG_DERISK, 0, 100, 3));
        vm.prank(keeper);
        acct.execAsKeeper(_protectN(PerpHealthLib.RUNG_DERISK, 0, 100, 2));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceBudgetExceeded.selector, uint64(1), uint64(0)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_DERISK, 0, 1));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.TopUpBudgetExceeded.selector, uint64(600e6), uint64(400e6)));
        acct.execAsKeeper(_protectN(PerpHealthLib.RUNG_DERISK, 600e6, 0, 2));
        vm.warp(t0 + 1 days - 1);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceBudgetExceeded.selector, uint64(1), uint64(0)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_DERISK, 0, 1));
        vm.warp(t0 + 1 days);
        _protect(PerpHealthLib.RUNG_DERISK, 0, 100);
        assertEq(coreWriter.count(), 4, "the open, two reduces, one after the roll");
    }

    /// A stolen keeper key is cut off with revokeAll; re-granting the same keeper inside the period does not refill it.
    function test_protect_revokeAllThenRegrant_doesNotRefillTheBudget() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        _scene(MARK_20, -int64(SZ), A_20);
        _protect(PerpHealthLib.RUNG_DERISK, 0, 200);
        vm.prank(alice);
        acct.revokeAll();
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(OilskinAccount.NotGranted.selector, keeper, address(venue), HyperliquidPerpVenue.protect.selector));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_DERISK, 0, 1));
        _grantKeeper(0x0E, 1_000e6, 200);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReduceBudgetExceeded.selector, uint64(1), uint64(0)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_DERISK, 0, 1));
    }

    /// The keeper's buy is never priced above the grant's band (rounded DOWN) and never under the mark, at marks of
    /// very different magnitudes.
    function test_protect_buyPrice_insideTheBand_atEveryMagnitude() public {
        _grantKeeper(0x0E, 1_000e6, 10_000);
        uint64[4] memory marks = [uint64(50_001), uint64(15_389_417), uint64(123_456_789), uint64(999_999_999)];
        for (uint256 i = 0; i < marks.length; i++) {
            uint64 m = marks[i];
            int64 a = int64(int256((uint256(SZ) * m * 6) / 100)); // about 6 % margin: under the emergency rung
            _scene(m, -int64(SZ), a);
            _protect(PerpHealthLib.RUNG_EMERGENCY, 0, 200);
            bytes memory act = coreWriter.last();
            uint256 px = _word(act, 2);
            uint256 edge = (uint256(m) * 1e4 * 10_050) / 10_000;
            assertEq(px, HyperCoreLib.roundOrderPxE8(uint64(edge), SZ_DEC, false), "the band's ceiling rounded down");
            assertLe(px, edge, "never above the band");
            assertGe(px, uint256(m) * 1e4, "never under the mark");
            assertEq(_word(act, 4), 1, "reduce-only");
        }
    }

    /// The $10 minimum cannot be used to strand an account: a remnant under $10 with nothing left of its balance can
    /// still be topped up, though its reduce is refused by name.
    function test_protect_remnantUnderTheMinimum_canStillBeToppedUp() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        _scene(8_000_000, -1, 0);
        assertEq(_hf(), 10_000, "a wiped account is at zero distance");
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.OrderBelowMinimum.selector, uint256(8_000_000), uint256(10_000_000)));
        acct.execAsKeeper(_protectCall(PerpHealthLib.RUNG_EMERGENCY, 0, 1));
        _protect(PerpHealthLib.RUNG_EMERGENCY, 5e6, 0);
        assertEq(coreWriter.last(), HyperCoreLib.encodeUsdClassTransfer(5e6, true));
    }

    /// Precompile answers the venue must not trust: a zero mark, zero mark and oracle, a 2 % disagreement, a
    /// wrong-length answer, changed asset parameters, an int64.min size, a failing summary. Each fails closed.
    function test_protect_untrustedPrecompileReads_failClosed() public {
        _grantKeeper(0x0E, 1_000e6, 1_000);
        _scene(MARK_40, -int64(SZ), A_40);
        Call[] memory c = _protectCall(PerpHealthLib.RUNG_EMERGENCY, 0, 100);

        _pre(HyperCorePrecompiles.MARK_PX).script(abi.encode(ZEC), abi.encode(uint64(0)));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MarkOracleDeviation.selector, uint64(0), MARK_40, uint256(10_000)));
        acct.execAsKeeper(c);

        _pre(HyperCorePrecompiles.ORACLE_PX).script(abi.encode(ZEC), abi.encode(uint64(0)));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MarkOracleDeviation.selector, uint64(0), uint64(0), uint256(10_000)));
        acct.execAsKeeper(c);

        uint64 lo = uint64((uint256(MARK_40) * 98) / 100);
        _pre(HyperCorePrecompiles.MARK_PX).script(abi.encode(ZEC), abi.encode(MARK_40));
        _pre(HyperCorePrecompiles.ORACLE_PX).script(abi.encode(ZEC), abi.encode(lo));
        uint256 dev = ((uint256(MARK_40) - lo) * 10_000) / lo;
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MarkOracleDeviation.selector, MARK_40, lo, dev));
        acct.execAsKeeper(c);

        _pre(HyperCorePrecompiles.ORACLE_PX).script(abi.encode(ZEC), abi.encode(MARK_40));
        _pre(HyperCorePrecompiles.MARK_PX).script(abi.encode(ZEC), abi.encode(MARK_40, uint64(0)));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperCoreLib.PrecompileReadFailed.selector, HyperCorePrecompiles.MARK_PX));
        acct.execAsKeeper(c);

        _pre(HyperCorePrecompiles.MARK_PX).script(abi.encode(ZEC), abi.encode(MARK_40));
        HyperCorePerpAssetInfo memory info = HyperCorePerpAssetInfo({coin: "ZEC", marginTableId: 52, szDecimals: 3, maxLeverage: MAX_LEV, onlyIsolated: false});
        _pre(HyperCorePrecompiles.PERP_ASSET_INFO).script(abi.encode(ZEC), abi.encode(info));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.VenueParamsChanged.selector, uint8(3), MAX_LEV));
        acct.execAsKeeper(c);

        info.szDecimals = SZ_DEC;
        _pre(HyperCorePrecompiles.PERP_ASSET_INFO).script(abi.encode(ZEC), abi.encode(info));
        _pre(HyperCorePrecompiles.POSITION).script(
            abi.encode(address(acct), uint16(ZEC)), abi.encode(type(int64).min, uint64(0), int64(0), uint32(MAX_LEV), false)
        );
        vm.prank(keeper);
        vm.expectRevert();
        acct.execAsKeeper(c);

        _scene(MARK_40, -int64(SZ), A_40);
        _pre(HyperCorePrecompiles.ACCOUNT_MARGIN_SUMMARY).setFailAll(true);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(HyperCoreLib.PrecompileReadFailed.selector, HyperCorePrecompiles.ACCOUNT_MARGIN_SUMMARY));
        acct.execAsKeeper(c);

        assertEq(coreWriter.count(), 1, "nothing sent on an untrusted read");
        assertEq(venue.perpGrantOf(address(acct)).reduceSpent, 0);
    }

    // ============================================================ margin and withdrawals

    /// The floor gate reads LIVE HyperCore state, and a CoreWriter action lands only after the block: two
    /// perp-to-spot withdrawals against the same read would each pass the gate and together take the balance under
    /// the entry floor. Closed by AUDIT-2026-11-22 SC-1 (one owner action per account per block); this is the
    /// attack, written before that fix was known to this file, and it must stay refused.
    function test_withdrawTwiceAgainstOneRead_cannotDodgeTheFloor() public {
        bytes memory w = abi.encodeCall(HyperliquidPerpVenue.withdrawToEvm, (uint64(40e6), uint64(0)));
        _owner(w);
        assertLt(
            PerpHealthLib.distanceBps(int256(A0) - 80e6, uint256(SZ) * MARK, MMR), venue.minEntryDistanceBps(), "two withdrawals together land under the floor"
        );
        vm.prank(alice);
        (bool ok,) = address(acct).call(abi.encodeCall(OilskinAccount.execWithCallback, (address(venue), 0, w)));
        assertFalse(ok, "a second withdrawal against the same live read must be refused");
    }

    /// addMargin with zero, with more than the spot holds; the margin moves by a class transfer the account itself
    /// sends (there is no destination to route it elsewhere).
    function test_addMargin_zeroOrOverSpotRefused_andSentByTheAccount() public {
        vm.expectRevert(HyperliquidPerpVenue.ZeroAmount.selector);
        _owner(abi.encodeCall(HyperliquidPerpVenue.addMargin, (0)));
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.ReserveShort.selector, uint256(50_000e6), uint256(50_000e6 + 1)));
        _owner(abi.encodeCall(HyperliquidPerpVenue.addMargin, (uint64(50_000e6 + 1))));
        _owner(abi.encodeCall(HyperliquidPerpVenue.addMargin, (10e6)));
        assertEq(coreWriter.count(), 2);
        assertEq(coreWriter.actions(1), HyperCoreLib.encodeUsdClassTransfer(10e6, true));
        assertEq(coreWriter.senders(1), address(acct));
    }

    /// burnToBase: only the account's own recorded recipient (another account's record does not leak), the 1 % fee
    /// cap on any amount including "the whole balance", a fee at or over the amount, a tiny burn whose cap is zero.
    function test_burnToBase_recipientAndFeeCap_cannotBeBypassed() public {
        HyperliquidPerpVenue v2 = _venueWithMessenger();
        usdc.mint(address(acct), 1_000e6);
        bytes memory burn = abi.encodeCall(HyperliquidPerpVenue.burnToBase, (100e6, 0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.NoBaseRecipient.selector, address(acct)));
        acct.execWithCallback(address(v2), 0, burn);
        // bob records a recipient: only his own slot
        OilskinAccount bobAcct = OilskinAccount(payable(factory.createAccount(bob)));
        vm.prank(bob);
        bobAcct.execWithCallback(address(v2), 0, abi.encodeCall(HyperliquidPerpVenue.setBaseRecipient, (bytes32(uint256(uint160(bob))))));
        assertEq(v2.baseRecipient(address(acct)), bytes32(0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.NoBaseRecipient.selector, address(acct)));
        acct.execWithCallback(address(v2), 0, burn);
        // alice's own recipient; then the fee cap
        vm.prank(alice);
        acct.execWithCallback(address(v2), 0, abi.encodeCall(HyperliquidPerpVenue.setBaseRecipient, (bytes32(uint256(uint160(makeAddr("alice-base-account")))))));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MaxFeeTooLarge.selector, uint256(10_000_001), uint256(10_000_000)));
        acct.execWithCallback(address(v2), 0, abi.encodeCall(HyperliquidPerpVenue.burnToBase, (1_000e6, 10_000_001)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MaxFeeTooLarge.selector, uint256(10_000_001), uint256(10_000_000)));
        acct.execWithCallback(address(v2), 0, abi.encodeCall(HyperliquidPerpVenue.burnToBase, (type(uint256).max, 10_000_001)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MaxFeeNotBelowAmount.selector, uint256(1), uint256(1)));
        acct.execWithCallback(address(v2), 0, abi.encodeCall(HyperliquidPerpVenue.burnToBase, (1, 1)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.MaxFeeTooLarge.selector, uint256(1), uint256(0)));
        acct.execWithCallback(address(v2), 0, abi.encodeCall(HyperliquidPerpVenue.burnToBase, (99, 1)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(HyperliquidPerpVenue.UsdcShort.selector, uint256(2_000e6), uint256(1_000e6)));
        acct.execWithCallback(address(v2), 0, abi.encodeCall(HyperliquidPerpVenue.burnToBase, (2_000e6, 0)));
        assertEq(usdc.balanceOf(address(acct)), 1_000e6);
    }

    // ============================================================ arithmetic

    /// open with a size that wraps the signed cast is refused (NotAShort or a checked-arithmetic panic), not recorded.
    function test_open_sizeThatWrapsTheSignedCast_isRefused() public {
        HyperliquidPerpVenue.Entry memory before = _entry();
        _scene(MARK, 0, A0);
        // SC-1: one owner action per account per block; the rig's own open used this block.
        vm.roll(block.number + 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(PerpHealthLib.NotAShort.selector, int64(1)));
        acct.execWithCallback(address(venue), 0, abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: type(uint64).max, maxSlippageBps: 50, deadline: _deadline()}))));
        vm.prank(alice);
        vm.expectRevert();
        acct.execWithCallback(address(venue), 0, abi.encodeCall(HyperliquidPerpVenue.open, (HyperliquidPerpVenue.OpenParams({sz: uint64(1) << 63, maxSlippageBps: 50, deadline: _deadline()}))));
        _assertSameEntry(_entry(), before);
        assertEq(coreWriter.count(), 1);
    }

    /// The libraries at their edges: distance clamps both ways at int64 extremes, the HF map refuses past 0.99,
    /// notional refuses empty, zero and int64.min, the ladder holds at exactly 1.10 and refuses one bp under, and
    /// the acting rungs are capped at 2.00.
    function test_math_edges() public {
        RedTeamPerpMathHarness m = new RedTeamPerpMathHarness();
        assertEq(m.distance(type(int64).max, 1, MMR), 9_900);
        assertEq(m.distance(type(int64).min, type(uint64).max, MMR), 0);
        assertEq(m.distance(0, 1, MMR), 0);
        assertEq(m.hfEq(9_900), 1_000_000);
        vm.expectRevert(bytes("distance"));
        m.hfEq(9_901);
        vm.expectRevert(bytes("hf"));
        m.dForHf(9_999);
        vm.expectRevert(abi.encodeWithSelector(PerpHealthLib.NotAShort.selector, int64(0)));
        m.ntl(0, 1, SZ_DEC);
        vm.expectRevert(PerpHealthLib.ZeroNotional.selector);
        m.ntl(-1, 0, SZ_DEC);
        vm.expectRevert();
        m.ntl(type(int64).min, 1, SZ_DEC);
        assertEq(m.ntl(-type(int64).max, type(uint64).max, SZ_DEC), uint256(uint64(type(int64).max)) * uint256(type(uint64).max), "no overflow");
        // the ladder minimum: 1.13 since Next up 89 (1.10 when this was written; then warn 1.09)
        PerpHealthLib.Ladder memory atMin = m.ladder(11_300);
        assertEq(atMin.hf[0], 11_200);
        assertEq(atMin.hf[3], 10_500);
        vm.expectRevert(abi.encodeWithSelector(PerpHealthLib.EntryTooThinForLadder.selector, uint256(11_299)));
        m.ladder(11_299);
        PerpHealthLib.Ladder memory atCap = m.ladder(20_000);
        PerpHealthLib.Ladder memory far = m.ladder(1_000_000);
        for (uint256 r = 1; r < 4; r++) {
            assertEq(atCap.hf[r], far.hf[r], "acting rungs capped");
            assertEq(atCap.disarm[r], far.disarm[r]);
        }
    }

    /// An absurd reserve multiple (an owner's own setting) overflows the owner's reserve math, but never the keeper's
    /// path, and the owner can undo it.
    function test_absurdReserveMultiple_neverBlocksTheKeeper_andIsUndoable() public {
        _grantKeeper(0x0E, 1_000e6, 200);
        _owner(abi.encodeCall(HyperliquidPerpVenue.setReserveMultipleBps, (type(uint256).max)));
        _scene(MARK_20, -int64(SZ), A_20);
        _protect(PerpHealthLib.RUNG_DERISK, 0, 104);
        assertEq(coreWriter.count(), 2, "the keeper acted");
        vm.expectRevert();
        _reduce(100);
        _owner(abi.encodeCall(HyperliquidPerpVenue.setReserveMultipleBps, (0)));
        _reduce(100);
        assertEq(coreWriter.count(), 3);
    }
}
