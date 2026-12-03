# Money-path review backfill — a7f8bf4 and afca338 (2026-12-03, RT-20261128-13)

RT-20261128-13 (Low, process) found two money-path commits whose messages had no `Money-path: yes` line, so they
skipped the fresh-eyes money-path review that line triggers. This page is that review, run now on each commit's
diff by a reviewer that saw only the diff and the code it touches. It also checked whether each finding still holds
on `main` at `bc51f90`. HF = health factor; LTV = loan-to-value; LLTV = Morpho's liquidation loan-to-value.

## a7f8bf4 — cbZEC on Morpho Blue in the shared venue map

The commit pins the Morpho cbZEC/USDC market in `packages/shared` and moves the cbZEC row to `morpho-blue`. The row
uses `switch: "registry"`. Only `4909d06` (the floor change) touched these files afterwards.

**Verdict: no High or Medium defect.** Every way this commit can go wrong shuts the cbZEC lane; none opens it.

Checked and clean:

- **The market's numbers match Addendum 30.** Loan token, collateral, oracle, IRM (interest rate model) and LLTV
  0.625 are as recorded. `keccak256(abi.encode(params))` recomputes to `0xe458a501…1327`.
- **Nothing still reads the old single 0.86 LLTV.** The only reader is `web/lib/cbzec.ts`, which uses
  `MORPHO_BLUE.cbZecMarket.lltv`. Before that, `checkPinnedMarket` requires the venue's live `marketParamsOf` to
  equal the pinned parameters.
- **Only the registry switch offers cbZEC.** It is offered only in live mode, with
  `registryEnabled.cbZEC === true` and an open lane read. Every other consumer treats it as disabled.
- **The multiplier check is exact.** It compares the bigint with `1e18`, and `null` refuses.
- **The keeper is unaffected.** It prices collateral by `aaveReserves`, not by the row's venue.

Findings (none fixed here; queued for the orchestrator):

| # | Severity | Where (main) | Finding |
|---|---|---|---|
| A-1 | Low | `packages/shared/src/chains.ts:247`, `web/lib/cbzec.ts:43,89-99` | Sepolia gives cbZEC a Morpho data source, but the lane compares it against the mainnet token and market. Sepolia has no such market (VERIFIED-BASE-FACTS), so the lane always reads shut there. It fails closed and puts no money at risk, but the cbZEC lane cannot be rehearsed on Sepolia. DEPLOY-SEPOLIA should say so. |
| A-2 | Info | `prototype/test/verify-toggle.mjs:35` | Stale comment: it says `markets[].lltvWad`, but the field is now `lltvWad.{market}`. |
| A-3 | Info | `web/app/docs/page.tsx:93` | The docs badge reads `asset.enabled` only, so cbZEC shows "not yet" even after the registry switches it on. Copy only. |
| A-4 | Info | yield `gate.ts:140` | The forecast returns `collateral_disabled` for cbZEC for good. The wizard sizes cbZEC from its own lane read, so no money path depends on it. Confirm this is intended under D4/D5, where the forecast is not a gate. |

## afca338 — the Solana open states and gates on the whole loan's health

The commit adds `accountAfterOpen`, `hfForAcknowledgment` and `accountOpenProblem` (`web/lib/solana/plan.ts`) and
the gates in `web/app/solana/new/page.tsx`. That code is unchanged on main.

Checked and clean:

- **The formula matches the program and the keeper.** It is `health.rs` `hf_bps`, Kamino's threshold-weighted
  value ÷ debt, as in `agent/src/solana/valuation.ts`. Debt is valued at the USDC Scope price.
- **Units round conservatively.** ZEC has 8 decimals and USDC 6. Collateral rounds down and debt rounds up.
- **The price is Scope's.** It is cross-checked on chain by `priceProblem`.
- **The ladder constants come from shared.**
- **First opens and deposit-only opens behave as before.** A first open returns null. A deposit-only open is never
  refused.
- **A failed or pending read blocks.** It blocks the review and the start of signing.

Findings:

| # | Severity | Where (main) | Finding | Status |
|---|---|---|---|---|
| M-1 | **Medium** | `web/app/solana/new/page.tsx:114-116` | The "under Sheltered" tick was asked only at the HF step (step 2); the review (step 4) never re-asked it. A returning wallet whose position read failed or was still loading at step 2 sees the slice alone (1.629: no tick needed). Retried at step 4, the position loads: 10 ZEC deposited, $4,800 owed, ZEC $1,000, threshold 65 %; adding 1 ZEC borrows about $399. The whole loan is 7,150 ÷ 5,199 ≈ 1.375, above the 1.13 floor (so no `accountProblem`) but under Sheltered 1.55, and was signable with no tick. The "review again" bounce reaches the same state. | **Fixed in this commit:** `hfAcknowledgmentProblem` re-checks the tick at step 4, blocks Continue to sign and says to go back to the HF step. Test: `web/test/solana-account-health.test.ts` "the 'under Sheltered' acknowledgment is re-checked at the review" (it failed before the fix). |
| L-3 | Low | `web/lib/solana/plan.ts:140` | The whole-loan floor was `view.entryHfFloor \|\| ENTRY_HF_FLOOR`, and the service fills it from the Base registry's floor. The program enforces the shared constant. A Base floor below 1.13 would let the web pass a borrow the program refuses, after the init, deposit and grant had landed. | **Fixed in this commit:** `Math.max(view.entryHfFloor \|\| 0, ENTRY_HF_FLOOR)`. Test: "the whole-loan floor is never below the shared entry floor" (it failed before the fix). `solanaHfBounds` (`plan.ts:47`, which predates afca338) has the same form and is left for the queue. |
| L-2 | Low | `web/lib/solana/plan.ts:141-143` | The floor and LTV-cap checks have no margin, and the LTV is `Math.round`ed. The slider's cap side has `VENUE_CAP_MARGIN_BPS` after localnet showed klend values a hair under the plan. A whole loan reviewed at 1.131, or about 39.97 % LTV, can then be refused (`EntryHfTooLow`, `BorrowTooLarge`) by a tick of price or accrual, after init, deposit and grant land. This affects returning accounts only, and costs no money, only fees. | Queued. The margin is a number, so it is not chosen here. |
| L-4 | Low | `plan.ts:126`, `HfStep.tsx:152-155` | On a deposit-only top-up to an account with debt, the screen shows the ladder from the HF after the deposit and says the program records it as the entry. `deposit` does not re-record `entry_hf_bps`; only borrow, repay and withdraw do. So the keeper keeps the old ladder. Copy is wrong; no money moves differently. | Queued. |
| L-5 | Low | `HfStep.tsx:50-56` | Same deposit-only case. When the whole loan is under 1.55 the tick is required, but its text is empty (`plan.drawdownPct` is null), so the owner ticks a blank box. | Queued. |
| I-6 | Info | `plan.ts` formula | Kamino's `borrowFactorPct` is not read or pinned. It is correct today (USDC 100 %, VERIFIED-SOLANA-FACTS), but nothing would notice a change. | Queued. |

## The process gap

`scripts/check-money-path-lines.mjs <rev-range>` (added with this review) lists every commit that touches a
money-path file without a `Money-path: yes` (or `Money-path: no — <reason>`) line. Its pattern list covers
contracts, the deploy script, the keeper, the program, shared's venue/route/quote modules and the signing web. It
installs no hook; adding it to CI or to the builder's close step is the founder's call. Run over the last 60
commits on main (to `bc51f90`) it flags 13 more commits. Some are true misses, for example `bc51f90`, `156aff9`
and `2771ac2` (router and venue changes). Others are fixes whose message says "review" but has no line. The red
team can triage that list from its cursor.
