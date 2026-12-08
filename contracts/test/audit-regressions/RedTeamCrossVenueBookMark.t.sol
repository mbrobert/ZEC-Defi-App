// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {ITokenMessengerV2} from "../../src/interfaces/ICctpV2.sol";
import {PerpsRouter} from "../../src/router/PerpsRouter.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";
import {CctpMessageV2} from "../mocks/MockCctpV2.sol";

/// @notice Red team, commits 8900ca9..4fae30b, focus 4f54249 (Next up 70).
///
///         Candidate 1 — the new `lpOnlyId` record is keyed by a BARE NUMERIC id, but the router has always
///         had TWO LP venues whose id counters are independent (`_lpVenueForIds`, W3-LOW-1). A loop id on one
///         venue marks the NUMBER; a later Base leveraged id on the OTHER venue that happens to carry the same
///         number inherits the mark. `_allLpOnly` then says "all the loop's", `_gateKeeperLp` skips the health
///         gate, and a keeper closes a HEALTHY Base LP position it is not allowed to touch.
///
///         The test asserts the SAFE outcome (a keeper's unwind of a healthy Base position is refused), so it
///         FAILS on today's code because the bypass works. The state built here is exactly the one the commit's
///         own burn path leaves: `_closeAndSettle(loopClose=true)` re-marks a closed loop id and never clears it.
///
///         Candidate 2 — the perps rail on its own contract: verify the moved code is behaviour-identical
///         (recipient gate, CCTP args). These are expected to pass.
///
///         QUEUED (MASTER-PLAN Next up 160): the attack test fails on 4fae30b and must pass after the fix, which makes
///         `lpOnlyId` venue-aware (or clears it on the burn). Until then it is EXPECTED RED — it is imported unchanged
///         from the reviewer's proof, and this file is not on a green suite's match path; run it by hand.
contract RedTeamCrossVenueBookMarkTest is RedTeamBase {
    bytes32 constant SOLANA_USDC_ATA = 0x2222222222222222222222222222222222222222222222222222222222222222;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    // ------------------------------------------------------------------ helpers

    function _ids(uint256 a) internal pure returns (uint256[] memory arr) {
        arr = new uint256[](1);
        arr[0] = a;
    }

    function _engineExists(uint256 id) internal view returns (bool) {
        (,, address owner,,,,,,,,,,,,,,) = engine.positions(id);
        return owner != address(0);
    }

    function _directExists(uint256 id) internal view returns (bool) {
        (, bool owned) = directVenue.ownedPool(id, address(acct));
        return owned;
    }

    /// The cross-chain loop's LP, opened through `openLpOnly` on the DIRECT (Slipstream) venue. Its id is the
    /// NPM counter (1 on a fresh fixture); `openLpOnly` records it as the loop's.
    function _openLoopOnDirect() internal returns (uint256 id) {
        usdc.mint(address(acct), 10_000e6);
        StrategyRouter.LpOnlyParams memory p;
        p.usdcAmount = 10_000e6;
        p.poolId = POOL_ID_DIRECT;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolCbzecUsdc, 1000);
        p.deadline = block.timestamp + 15 minutes;
        id = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openLpOnly, (p))), (uint256));
    }

    /// The loop's own exit (the burn rung), on the direct venue: `_closeAndSettle(..., loopClose=true)` sets
    /// `lpOnlyId[acct][id] = true` for the id it closed. Closing the position frees that NUMBER on the direct venue
    /// while the mark stays.
    function _burnDirectLoop(uint256 id) internal {
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)));
        StrategyRouter.BurnParams memory b;
        b.positionIds = _ids(id);
        b.band = _band(poolCbzecUsdc, 1000);
        b.swap = StrategyRouter.SwapQuote({
            quotedIn: 1e8,
            quotedOut: 1_000_000_000,
            maxSlippageBps: 100,
            routeData: abi.encode(int24(200))
        });
        b.burnAmount = type(uint256).max;
        b.maxFee = 0;
        b.minFinalityThreshold = 2000;
        b.deadline = block.timestamp + 15 minutes;
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (b)));
    }

    /// A Base leveraged position on the ENGINE venue (WETH/USDC), as the Base wizard opens. Its engine id is the
    /// engine counter (1 on a fresh fixture) — the same number the direct venue just freed.
    function _openBaseOnEngine() internal returns (uint256 id) {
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
    }

    function _keeperUnwindGrant() internal {
        vm.prank(alice);
        acct.grant(
            keeper,
            _perm(
                address(router),
                StrategyRouter.unwind.selector,
                _limits2(address(usdc), 1_000_000e6, address(weth), 1_000e18),
                0
            )
        );
    }

    /// An honest keeper close of an engine WETH/USDC position: quote at spot, the pool's own spacing.
    function _u(uint256 id) internal view returns (StrategyRouter.UnwindParams memory u) {
        u = _unwindP(address(cbbtc), _ids(id), 0, 0);
        u.band = _band(poolWethUsdc, 1000);
        uint256 s = poolWethUsdc.sqrtPriceX96();
        u.swap = StrategyRouter.SwapQuote({
            quotedIn: 1e18,
            quotedOut: Math.mulDiv(Math.mulDiv(1e18, s, 2 ** 96), s, 2 ** 96),
            maxSlippageBps: 200,
            routeData: abi.encode(int24(100))
        });
    }

    // ------------------------------------------------------------------ candidate 1

    /// The bypass: a stale loop mark on NUMBER 1 (direct venue, closed) unlocks a live Base position NUMBER 1
    /// on the engine venue, so a keeper closes a healthy Base LP through `unwind` with the health gate skipped.
    /// SAFE outcome asserted: refused `KeeperAccountHealthy`, and the Base position survives.
    function test_staleLoopMarkOnOneVenue_doesNotUnlockAHealthyBasePositionOnTheOther() public {
        // 1. The loop's LP on the DIRECT venue: NPM id 1, recorded as the loop's.
        uint256 loopId = _openLoopOnDirect();
        assertEq(loopId, 1, "harness: the direct venue's first id");
        assertTrue(router.lpOnlyId(address(acct), loopId), "harness: openLpOnly records the loop's id");

        // 2. The loop's own exit (the burn) closes it and re-records it, so the NUMBER stays marked.
        _burnDirectLoop(loopId);
        assertFalse(_directExists(loopId), "harness: the loop position is closed");
        assertTrue(router.lpOnlyId(address(acct), loopId), "harness: the burn leaves the number marked");

        // 3. A Base leveraged position on the ENGINE venue gets the same NUMBER (independent counters).
        uint256 baseId = _openBaseOnEngine();
        assertEq(baseId, 1, "harness: the engine venue's first id collides with the freed direct id");
        assertTrue(_engineExists(baseId), "harness: a live Base position");
        assertTrue(router.lpOnlyId(address(acct), baseId), "the Base position inherits the stale loop mark");

        _keeperUnwindGrant();
        (bool ok, bytes4 sel) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_u(baseId)))))
        );

        // SAFE outcome: the account is healthy, so the keeper may not close its Base LP.
        assertFalse(ok, "a keeper closed a HEALTHY Base LP because a closed loop id left the same NUMBER marked");
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector, "the health gate must name itself");
        assertTrue(_engineExists(baseId), "the healthy Base position must survive");
    }

    /// Control: the identical Base open, no stale mark on the number, is refused by the gate as designed.
    function test_control_liveBasePositionWithNoStaleMark_isRefusedByTheHealthGate() public {
        uint256 baseId = _openBaseOnEngine();
        assertEq(baseId, 1, "harness: engine id 1");
        assertFalse(router.lpOnlyId(address(acct), baseId), "harness: no loop record for a Base position");

        _keeperUnwindGrant();
        (bool ok, bytes4 sel) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_u(baseId)))))
        );
        assertFalse(ok, "control: a healthy Base close is gated");
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector, "control: the gate names itself");
        assertTrue(_engineExists(baseId), "control: the position survives");
    }

    /// Q1's mixed-list question: one loop id plus one Base id is NOT "all the loop's", so the gate runs. It does
    /// (all-or-nothing fails closed) — a mixed list does not skip the gate.
    function test_mixedLoopAndBaseIds_areStillHeldToTheHealthGate() public {
        // The loop's LP on the engine, and a Base leveraged LP on the same engine pool: ids 1 and 2, no collision.
        usdc.mint(address(acct), 5_000e6);
        StrategyRouter.LpOnlyParams memory lp;
        lp.usdcAmount = 5_000e6;
        lp.poolId = POOL_WETH_USDC;
        lp.rangeWidthBps = 1500;
        lp.rebalanceDelay = 12 hours;
        lp.autoCompound = true;
        lp.band = _band(poolWethUsdc, 1000);
        lp.deadline = block.timestamp + 15 minutes;
        uint256 loopId = abi.decode(_ownerExec(address(router), abi.encodeCall(StrategyRouter.openLpOnly, (lp))), (uint256));

        uint256 baseId = _openBaseOnEngine();
        assertTrue(router.lpOnlyId(address(acct), loopId), "harness: the loop id is marked");
        assertFalse(router.lpOnlyId(address(acct), baseId), "harness: the Base id is not");

        uint256[] memory mixed = new uint256[](2);
        mixed[0] = loopId;
        mixed[1] = baseId;

        _keeperUnwindGrant();
        StrategyRouter.UnwindParams memory u = _u(baseId);
        u.positionIds = mixed;
        (bool ok, bytes4 sel) = _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (u)))));
        assertFalse(ok, "a mixed list must not skip the gate");
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector, "all-or-nothing: the gate runs on a mixed list");
        assertTrue(_engineExists(loopId), "harness: the loop id untouched");
        assertTrue(_engineExists(baseId), "harness: the Base id untouched");
    }

    // ------------------------------------------------- candidate 2: PerpsRouter parity

    /// The perps rail moved to PerpsRouter; the recipient gate and the CCTP args must be identical to the old
    /// router's. (Expected to pass: this pins the move, it is not a finding on its own.)
    function test_perpsRouter_movedCodeIsBehaviourIdentical() public {
        address perpAcct = makeAddr("hyperevm-account");
        usdc.mint(address(acct), 5_000e6);
        _ownerExecPlain(address(perpsRouter), abi.encodeCall(PerpsRouter.setPerpRecipient, (perpAcct)));
        assertEq(perpsRouter.perpRecipient(address(acct)), perpAcct, "the account's record, not the wallet's");

        PerpsRouter.BurnToPerpParams memory p;
        p.amount = 3_000e6;
        p.maxFee = 1e6;
        p.minFinalityThreshold = 1000;
        p.deadline = block.timestamp + 10 minutes;

        uint256 burnsBefore = cctpMessenger.burnCount();
        vm.expectEmit(true, true, false, false, address(cctpMessenger));
        emit ITokenMessengerV2.DepositForBurn(
            address(usdc),
            0,
            address(acct),
            CctpMessageV2.toBytes32(perpAcct),
            CCTP_DOMAIN_HYPEREVM,
            HYPEREVM_TOKEN_MESSENGER_B32,
            bytes32(0),
            1e6,
            1000,
            ""
        );
        uint256 burned = abi.decode(
            _ownerExec(address(perpsRouter), abi.encodeCall(PerpsRouter.burnToPerp, (p))), (uint256)
        );
        assertEq(burned, 3_000e6, "fixed amount burned");
        assertEq(cctpMessenger.burnCount(), burnsBefore + 1, "the burn went out to the messenger");
        assertEq(usdc.allowance(address(acct), address(cctpMessenger)), 0, "approval reset");

        // No recipient -> the named refusal, exactly as before.
        _ownerExecPlain(address(perpsRouter), abi.encodeCall(PerpsRouter.setPerpRecipient, (address(0))));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(PerpsRouter.NoPerpRecipient.selector, address(acct)));
        acct.execWithCallback(address(perpsRouter), 0, abi.encodeCall(PerpsRouter.burnToPerp, (p)));
    }
}
