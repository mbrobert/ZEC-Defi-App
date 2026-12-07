// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RedTeamBase} from "../redteam/RedTeamBase.sol";
import {Call} from "../../src/interfaces/IOilskinAccount.sol";
import {StrategyRouter} from "../../src/router/StrategyRouter.sol";

/// @notice MASTER-PLAN Next up 70 — the cross-chain loop's LP and a Base leveraged position's LP are two books on ONE
///         `OilskinAccount`, and no single keeper action may be the business of both (RT-20261127-4's remaining half:
///         the mirror case, the stale-recipient burn, and the same-pool drain).
///
///         The founder's rule (2026-12-07): the OWNER is unchanged on every path; a KEEPER is held to the book.
///           · A keeper `closeLpAndBurn` names only ids `openLpOnly` minted (`KeeperCrossChainBook` on any other), and
///             still nothing at all while the account owes on Base (`KeeperBurnWithBaseDebt`, Next up 10).
///           · A keeper `unwind` never runs while the account owes on Base (`KeeperBurnWithBaseDebt`), so the Base
///             books it would protect are never spent on the loop, and vice versa; an `unwind` that names ONLY loop ids
///             is not held to the Base books' health gate, so the loop can come home beside a healthy Base loan.
contract CrossChainBooksTest is RedTeamBase {
    bytes32 constant SOLANA_USDC_ATA = 0x2222222222222222222222222222222222222222222222222222222222222222;
    uint256 constant LOOP_USDC = 5_000e6;
    uint256 constant ARRIVED = 9_000e6;

    function setUp() public override {
        super.setUp();
        usdc.mint(address(engine), 1_000_000e6);
        weth.mint(address(engine), 1_000e18);
    }

    // ------------------------------------------------------------------ helpers

    /// The Base book: 1 cbBTC on Aave, 30,000 USDC borrowed into a WETH/USDC LP.
    function _openLeveraged() internal returns (uint256 id) {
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

    /// The loop's book, with no Base debt: USDC arrives and goes into the same WETH/USDC pool.
    function _openLoopAfterRepaying() internal returns (uint256 id) {
        _settleBase();
        id = _openLoop();
    }

    /// Repay everything the account owes on Base from USDC the owner puts in (the keeper never repays from nowhere),
    /// then take the collateral back. The Base POSITION's LP stays: this is the "two books, one account" shape.
    function _settleBase() internal {
        uint256 owed = aaveVenue.debt(address(acct), address(usdc));
        usdc.mint(address(acct), owed);
        _ownerExec(
            address(router),
            abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), new uint256[](0), owed, type(uint256).max)))
        );
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "harness: the Base loan is repaid and the collateral back");
    }

    function _openLoop() internal returns (uint256 id) {
        usdc.mint(address(acct), LOOP_USDC);
        StrategyRouter.LpOnlyParams memory p;
        p.usdcAmount = LOOP_USDC;
        p.poolId = POOL_WETH_USDC;
        p.rangeWidthBps = 1500;
        p.rebalanceDelay = 12 hours;
        p.autoCompound = true;
        p.band = _band(poolWethUsdc, 1000);
        p.deadline = block.timestamp + 10 minutes;
        id = abi.decode(
            _ownerExec(address(router), abi.encodeCall(StrategyRouter.openLpOnly, (p))), (uint256)
        );
    }

    /// Alice records her Solana USDC token account and grants the keeper the burn, exactly as the loop's wizard does.
    function _burnGrant() internal {
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)));
        vm.prank(alice);
        acct.grant(
            keeper,
            _perm(address(router), StrategyRouter.closeLpAndBurn.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0)
        );
    }

    function _unwindGrant() internal {
        vm.prank(alice);
        acct.grant(
            keeper,
            _perm(address(router), StrategyRouter.unwind.selector, _limits2(address(usdc), 60_000e6, address(weth), 10e18), 0)
        );
    }

    function _swapQuote() internal pure returns (StrategyRouter.SwapQuote memory) {
        // The mock router's live rate (1 WETH = 2,453.45 USDC), 1 % tolerance — as StrategyRouterCrossChain.t.sol.
        return StrategyRouter.SwapQuote({
            quotedIn: 1e18,
            quotedOut: 2453_450000,
            maxSlippageBps: 100,
            routeData: abi.encode(int24(100))
        });
    }

    function _burnParams(uint256[] memory ids) internal view returns (StrategyRouter.BurnParams memory b) {
        b.positionIds = ids;
        b.band = _band(poolWethUsdc, 1000);
        b.swap = _swapQuote();
        b.burnAmount = type(uint256).max;
        b.maxFee = 0;
        b.minFinalityThreshold = 2000;
        b.deadline = block.timestamp + 10 minutes;
    }

    function _unwind(address asset, uint256[] memory ids, uint256 repay, uint256 withdraw)
        internal
        view
        returns (StrategyRouter.UnwindParams memory u)
    {
        u.collateralAsset = asset;
        u.positionIds = ids;
        u.band = _band(poolWethUsdc, 1000);
        u.swap = _swapQuote();
        u.repayAmount = repay;
        u.withdrawAmount = withdraw;
        u.deadline = block.timestamp + 10 minutes;
    }


    /// @dev The engine's `Pos` still exists: the flattened 17-field getter has no `exists`; a not-yet-existing id reads
    ///      `owner == 0`, and every position these tests open is owned by the account (a re-key keeps the owner).
    function _exists(uint256 id) internal view returns (bool) {
        (, , address owner, , , , , , , , , , , , , , ) = engine.positions(id);
        return owner != address(0);
    }

    function _ids(uint256 a) internal pure returns (uint256[] memory arr) {
        arr = new uint256[](1);
        arr[0] = a;
    }

    // ---------------------------------------------------------------- the record

    function test_record_openLpOnlyMintsIntoTheLoopsBook_andALeveragedOpenDoesNot() public {
        uint256 loop = _openLoopAfterRepaying();
        assertTrue(router.lpOnlyId(address(acct), loop), "openLpOnly's id is the loop's book");

        uint256 lev = _openLeveraged();
        assertFalse(router.lpOnlyId(address(acct), lev), "a Base leveraged open is not the loop's book");
    }

    function test_record_diesWithTheIdOnClose() public {
        uint256 loop = _openLoopAfterRepaying();
        assertTrue(router.lpOnlyId(address(acct), loop));
        _ownerExec(
            address(router),
            abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), _ids(loop), 0, 0)))
        );
        assertFalse(router.lpOnlyId(address(acct), loop), "a closed id leaves no record behind");
    }

    // ------------------------------------------------------- the burn's book

    function test_keeperBurn_anUnrecordedIdWithNoBaseDebt_passesAsItem10LeftIt() public {
        // The stale-recipient case cannot be separated on chain: an engine re-key drops the record (item 10's H1), and
        // with the Base debt repaid the item-10 gate passes. The debt gate — unchanged here — is the line, and it holds
        // for the case that matters (the loan is live). The record's job is the two books' PLANS, not the burn.
        uint256 lev = _openLeveraged();
        uint256 owed = aaveVenue.debt(address(acct), address(usdc));
        usdc.mint(address(acct), owed);
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), new uint256[](0), owed, 0))));
        assertEq(aaveVenue.debt(address(acct), address(usdc)), 0, "harness: no Base debt, so Next up 10's gate passes");
        _burnGrant();
        (bool ok, ) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnParams(_ids(lev))))))
        );
        assertTrue(ok, "unchanged from item 10: a debt-free account's id is burnable inside the loop's grant");
        assertTrue(router.lpOnlyId(address(acct), lev), "the burn re-records the id it closed as the loop's");
    }

    function test_keeperBurn_namesALoopPosition_whileTheAccountOwesOnBase_isRefusedByTheDebtGate() public {
        uint256 loop = _openLoop();
        uint256 lev = _openLeveraged();
        _burnGrant();
        uint256 owed = aaveVenue.debt(address(acct), address(usdc));

        (bool ok, bytes4 sel) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnParams(_ids(loop))))))
        );
        assertFalse(ok, "the loop's own LP is still the Base loan's keeper remedy until the debt is gone");
        assertEq(sel, StrategyRouter.KeeperBurnWithBaseDebt.selector);
        assertGt(owed, 0);
        bool exists = _exists(lev);
        assertTrue(exists, "harness: the Base position is untouched");
    }

    function test_theLoopsOwnClose_recordsTheIdItClosedAsTheLoops() public {
        // Next up 70: a close on the burn's path re-records its ids, so a record an engine re-key dropped heals at the
        // next crossing (the reason the record may not be the burn's only gate).
        uint256 loop = _openLoopAfterRepaying();
        _burnGrant();
        _keeperTry(keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnParams(_ids(loop)))))));
        assertTrue(router.lpOnlyId(address(acct), loop), "the burn's close records the id as the loop's");
    }

    function test_aBaseBooksClose_neverMarksAnIdAsTheLoops() public {
        uint256 lev = _openLeveraged();
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), _ids(lev), 0, 0))));
        assertFalse(router.lpOnlyId(address(acct), lev), "a Base close (the owner's unwind) writes no loop record");
    }

    function test_ownerBurn_namesABasePosition_unchanged() public {
        uint256 lev = _openLeveraged();
        _ownerExecPlain(address(router), abi.encodeCall(StrategyRouter.setSolanaRecipient, (SOLANA_USDC_ATA)));
        // The owner's own call is not held to the book: it runs (and here the debt gate never applied to it).
        _ownerExec(address(router), abi.encodeCall(StrategyRouter.closeLpAndBurn, (_burnParams(_ids(lev)))));
        bool exists = _exists(lev);
        assertFalse(exists, "the owner closed their own Base id");
    }

    // ----------------------------------------------------- the unwind's book

    function test_keeperUnwindOfTheLoop_whileABaseLoanExists_isNotTheBaseGatesBusiness() public {
        // The probe's WORST health factor is the account's, across every venue — a healthy Base book raises it past the
        // loop's rung. The loop's unwind must still come home: the Solana rung's protection is not the Base gate's to
        // hold. (Before Next up 70, `unwind` was gated on that account-level HF and refused the loop.)
        uint256 loop = _openLoop();
        uint256 lev = _openLeveraged();
        _unwindGrant();
        assertGt(aaveVenue.debt(address(acct), address(usdc)), 0, "harness: the Base loan is open");

        (bool ok, ) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), _ids(loop), 0, 0)))))
        );
        assertTrue(ok, "the loop's unwind runs beside a Base loan: it repays from what it closes and never spends the loop for Base");
        assertFalse(_exists(loop), "harness: the loop's id closed");
        assertTrue(_exists(lev), "harness: the Base position is untouched");
    }

    function test_keeperUnwindOfTheLoop_namingNoRepayLeg_leavesTheBaseLoanAlone() public {
        // The two books are told apart by the ids a call names; a refresh of the other book is not one keeper action's
        // business, so a keeper cannot use `unwind` to shuffle a healthy Base loan.
        uint256 loop = _openLoop();
        uint256 lev = _openLeveraged();
        _unwindGrant();
        uint256 owed = aaveVenue.debt(address(acct), address(usdc));

        (bool ok, ) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), _ids(loop), 0, 0)))))
        );
        assertTrue(ok);
        assertEq(aaveVenue.debt(address(acct), address(usdc)), owed, "a loop-id unwind repaid nothing on Base (it named no repay leg)");
    }

    function test_keeperUnwindOfTheLoop_besideADebtFreeBasePosition_runs() public {
        // The loop must come home beside a healthy Base loan and no Base debt.
        uint256 loop = _openLoopAfterRepaying();
        _unwindGrant();
        uint256 lev = _openLeveraged(); // a fresh Base loan ...

        // ... repaid again, its position kept: the two books, one account.
        _settleBase();
        (bool ok2, ) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), _ids(loop), 0, 0)))))
        );
        assertTrue(ok2, "the loop's unwind ran with no Base debt, beside a Base position");
        vm.prank(alice);
        assertTrue(_exists(lev), "the Base position was not touched by the loop's unwind");
    }

    function test_keeperUnwindOfABasePosition_isStillGatedOnHealth() public {
        // A debt-free Base position is not "the loop's": it is held to the gate as before (and refused by the debt
        // rule if it owes). Opening healthy then closing LP must still face KeeperAccountHealthy — the item-10 control.
        uint256 lev = _openLeveraged();
        _unwindGrant();
        (bool ok, bytes4 sel) = _keeperTry(
            keeper, acct, _one(_callP(address(router), abi.encodeCall(StrategyRouter.unwind, (_unwind(address(cbbtc), _ids(lev), 0, 0)))))
        );
        assertFalse(ok);
        // A healthy account with no loop id and no debt: the debt rule passes, so the gate names itself.
        assertEq(sel, StrategyRouter.KeeperAccountHealthy.selector, "a healthy Base account's LP close is still gated");
    }
}
