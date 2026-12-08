# Backlog — everything deliberately deferred, in one place

`docs/ROADMAP.md` rule 3: *a bug is "safety" only if it can lose or lock a user's funds, or let the keeper
exceed its grant. Everything else waits.* This file is where "waits" is written down, so that deferring is a
decision with a record rather than a thing that quietly happens. It is **not** a wish list: every entry was
found by a pass that could have fixed it and chose not to, and each says why.

Nothing here is a safety defect. Safety defects are fixed the day they are found, with a regression test, and
recorded in a dated `docs/AUDIT-*.md`. Six were found and fixed on 2026-09-13 alone.

Abbreviations: HF = health factor; LTV = loan-to-value; LP = liquidity provision; CCTP = Circle's
Cross-Chain Transfer Protocol; ATA = associated token account; RPC = remote procedure call.

**Status:** created 2026-09-13 at `59e3198`, from the observations already recorded in the audit ledgers.
Add to it from a pass; remove from it when the thing is done, naming the commit.

---

## 1 · Cross-chain, from `AUDIT-2026-09-13.md` Part 1

| # | What | Why it waits |
|---|---|---|
| **O-1** | A bridged rung crosses the *whole* need while the Solana-side USDC reserve sits unspent (`agent/src/solana/dispatcher.ts`) | Spending the reserve first would be cheaper and faster, but the reserve exists to make the repay rung atomic on Solana; draining it to save a bridge hop is a design change, not a fix, and it needs the Monte Carlo that sizes the reserve first — **run 2026-09-19** (`docs/MODEL-RESERVE-2026-09-19.md`); the decision is still the founder's |
| **O-4** | `setSolanaRecipient` cannot tell a user's own token account from anyone else's — the router stores 32 opaque bytes (`contracts/src/router/StrategyRouter.sol`) | Base cannot verify a Solana ATA's owner. The mitigation is the UI deriving it and the user confirming; a contract-side fix would need an oracle or a signature scheme. **Named in the audit RFP as Q-A** (`docs/RFP-EVM-2026-09-13.md` §4b, 2026-09-16) |
| **O-7** (resolved 2026-11-29, Next up 25 — D29's threshold: a small gap is repaid on Solana without the margin) | At one requirement the reserve is short by the tick's overshoot on nearly every rung-2 event: R lifts 1.40 → 1.46 exactly, the keeper finds HF a little under 1.40, the requirement at that HF is a little over R, and a cross-chain top-up is requested for the difference (`agent/src/solana/dispatcher.ts`) | Found by the reserve model (`docs/MODEL-RESERVE-2026-09-19.md` §5 item 4), where "bridge needed" equals "rung 2 reached" at k = 1. Not a safety defect — the rung repaid what it had — and the fix is a product choice between a top-up threshold in the keeper and a reserve of 1.25 R at the wizard; either is one line, and both belong with the founder's decision on the multiple, not before it |
| **O-6** | The reserve is checked at burn time only; the owner may withdraw it immediately afterwards (`solana/…/deposit_for_burn.rs`) | This is the documented design — `transfer_out` is the always-exit path and must never be gated. The keeper reports the shortfall. Recorded so no later reader mistakes it for an omission |

## 1b · The cross-chain keeper path, from `AUDIT-2026-09-25.md`

| # | What | Why it waits |
|---|---|---|
| **O-9** | `chooseCctpFinality` tests the allowance against the *need*, which is the floor of what an emergency burn sends (everything) (`agent/src/solana/baseBurner.ts`) | Documented where it is decided; the cost of being wrong is one Fast fee on a transfer Circle degrades to Standard anyway. The exact amount is not known until `planBurn` has priced the ids |

## 1c · The keeper's perps path, from `AUDIT-2026-11-22.md` fourth batch (2026-11-23)

Eight observations the pass could have fixed and chose not to. Seven are closed (K-1, K-2, K-3, K-5, K-6, K-7, K-8; see the Done table). K-4 waits on the founder. None of them can lose funds the way the
fixed rows could. Each is either fail-closed already, or told to a person, or a product choice.

| # | What | Why it waits |
|---|---|---|
| **K-4** | A gap down onto a rung the grant excludes is refused permanently, and the milder allowed rungs it skipped are latched without being sent (`agent/src/perps/policy.ts`) | The owner is told (`grant-misconfigured`). Acting at the most severe allowed rung instead is a policy choice about what a narrow grant means |

## 2 · The ladder and the entry record, from Part 3

| # | What | Why it waits |
|---|---|---|
| **L-2** | On Solana, `deposit` does not re-record the entry HF (`withdraw`, `repay` and `close_position` do) | A deposit only *raises* the HF, so the record stays lower than reality and the ladder is tighter than it needs to be — the safe direction, costing the owner nothing. Reading an HF there would mean refreshing the obligation inside `deposit`, which the instruction otherwise does not need |

## 3 · The keeper's feed policy, from Part 2

| # | What | Why it waits |
|---|---|---|
| **F-1** | The staleness bound is derived once, at startup, and never re-probed. A feed whose cadence changes during a long run is not re-measured | The escalation path catches it — three consecutive UNKNOWN valuations tell the owner. Re-probing on a stale streak is a judgement about how much to trust a feed that has just gone quiet, and belongs in a slice of its own |
| **F-2** | For a **deviation-only** feed such as Base ZEC/USD, the bound is still a volatility figure, not a liveness bound — no measurement can bound a heartbeat that has never fired | Recorded in `VERIFIED-BASE-FACTS.md` Addendum 17. It is why `ChainlinkOracleAdapter.maxAge` is unchosen (§5 below) rather than derived |

## 4 · The forecast, from Part 4

| # | What | Why it waits |
|---|---|---|
| **Y-1** | `cell.poolAvailableUsd` loses precision above 2^53 base units — about **$9 billion** at USDC's 6 decimals | Display-only, and far above any pool in scope. Recorded so the gap is not mistaken for an oversight |

## 5 · Decisions the founder has deferred, deliberately

| # | What | State |
|---|---|---|
| **D-1** | `ChainlinkOracleAdapter.maxAge` — an **immutable constructor parameter with no chosen value** | Founder's call, 2026-09-13: **leave it until later.** Nothing is blocked: cbZEC is registered-disabled (D3), the adapter is deployed by no script, and `VERIFIED-BASE-FACTS.md` Addendum 17 records the three honest ways to choose it. **The contract cannot ship without it**. **Since 2026-11-23 the adapter has a second deploy-time parameter with no chosen value: the sequencer grace period** (`VERIFIED-BASE-FACTS.md` Addendum 22) **2026-11-23: 90,000 s approved by the founder** for the cbZEC entry guard, with its other numbers (`MASTER-PLAN.md` D21); the deploy script takes it as its default. |

## 6 · New observations, from the coverage pass of 2026-09-16 (`AUDIT-2026-09-16.md`)

The eight reaches this section used to list are **done** — see the Done table below. Widening the
fuzz to them surfaced two things, neither a safety defect, both pinned by a test. G-1 was fixed on
2026-11-22 and moved to the Done table; C-1 waits.

| # | What | Why it waits |
|---|---|---|
| **C-1** | The one-click Close (`StrategyRouter.unwind`) reverts WHOLESALE when a two-book account holds one position that cannot be withdrawn, instead of degrading the way `closeMany`'s `failed` array does (`contracts/src/router/StrategyRouter.sol`) | Giving `unwind` partial-failure tolerance is a change to money movement across a trust boundary, and a product decision about what a half-finished Close should leave behind — not a thing to decide inside a coverage pass. No funds are lost or locked: the owner's raw `exec` exit works in the same state, asserted in the same test. The refusal is not only a mock switch — a real `decreaseLiquidity` reverts on its own slippage check against a moved price. **Founder's and the auditors' call** — named in the audit RFP as Q-B; the scenario is `test_obs_singleCloseUnderARefusingPositionManager` |

## 7 · `npm run status` and the prototype suite (observed 2026-09-16)

**Closed 2026-09-20** — T-1 moved to the Done table below with its evidence. Nothing waits here.

## 8 · The dashboard's Close, from `AUDIT-2026-11-22.md` fifth batch (2026-11-23)

| # | What | Why it waits |
|---|---|---|
| **W-1** | No dashboard button returns collateral when no LP position is left. That covers a Close that kept it (the chain refused the withdrawal, FS-2) and a borrow-and-hold position, which has no Close at all (`buildUnwindPlan` refuses empty `positionIds`). The owner's raw `exec` of `StrategyRouter.unwind` with empty `positionIds` works (`FLOWS.md` §8) | A new screen, not a fix: it needs the accrued-interest top-up the Solana close already has. The Close that keeps the collateral says so before the button |
| **W-2** | Claim sends one position per call (`ids = [p.positionId]`), so n positions in one pool take n signatures; the contracts take them all in one | A signature reduction (`FLOWS.md` §9 item 5). The gauges these positions sit in have paid nothing since 2026-10-22, so it waits for the D19 pool |

## 9 · Queue items moved out of the launch path (MASTER-PLAN §2 ZEC test; the 2026-11-29 triage)

| # | What | Why it waits |
|---|---|---|
| **Z-1** (was Next up 108) | Measure the engine venue's (`SnuggleLpVenue`) close gas on a fork, as `contracts/test/fork/AeroCloseGas.t.sol` does for the direct Aero venue, and confirm the keeper's `MAX_CLOSE_IDS_PER_TX` = 15 (18 until 2026-11-30) holds for engine ids or give them their own bound (review of `8124add`, Low). | No ZEC holder can hold an engine position: its eight pools left the menu (D37) and nothing is deployed, so the bound can only matter for positions that will never be opened. Moved by the builder 2026-11-29 under §2. Take it back if the engine returns to the menu. |
| **Z-2** (was Next up 53) | A smart-wallet owner's perps margin can be stranded on HyperEVM (RT-20261124-26, Low): `setPerpRecipient` certifies any owner, a contract wallet included, and `burnToPerp` mints margin to an account only that contract could operate on chain 999. | Latent: no screen calls `setPerpRecipient` yet. Take it back when stage 4 wires the perps arrival screen (with item 16). Moved in the founder-approved triage of 2026-11-29. |
| **Z-3** (was Next up 58) | klend's obligation rent (about 0.024 SOL) is stranded in the Account PDA on every close and reopen (RT-20261126-26, Low); no instruction takes lamports out of the PDA. | A small fixed cost per close and reopen; no principal at risk. A program change (`close_account` or a lamport sweep) for the next program release. Moved in the founder-approved triage of 2026-11-29. |
| **Z-4** (was Next up 59) | The `PRICE_MAX_AGE_S_CBZEC` override the comment names is ignored: the config keeps the suffix's case and the feed lookup wants `cbZEC` (RT-20261126-31, Low). | Operator configuration only; the safe 90,000 s floor still applies, and `PRICE_MAX_AGE_S_cbZEC` works. A case-insensitive match when the feed policy is next touched. Moved in the founder-approved triage of 2026-11-29. |
| **Z-5** (was Next up 83) | The Solana position card prices from a `live` view without reading `view.stale` or `view.sampledAt` (RT-20261127-19, Low). | Display only: the keeper protects from its own chain reads, not from the card. Fix in the web polish pass before the freeze. Moved in the founder-approved triage of 2026-11-29. |
| **Z-6** (was Next up 112) | The router records and emits `EntryHfRecorded` for any caller's empty `openBorrowOnly`, and 1-wei router borrows keep spam accounts hot (review of `d7b1588`, Low). | The keeper already drops names it does not know and reads a refused range in halves (`d7b1588`, `7473cb3`); a router change is a contracts decision for the founder. Moved in the founder-approved triage of 2026-11-29. |
| **Z-7** (was Next up 121) | The pooled-node tests' remaining gaps (RT-20261128-1's second audit, Low): each scene's lie reaching a decision, R1/R2 served-lie checks, a node block gas limit, a typed reason on a perps SUPERSEDED result. | Test coverage, not behaviour. Take it with the next change to `agent/src/perps/dispatcher.ts`. Moved in the founder-approved triage of 2026-11-29. |
| **Z-8** (was Next up 122; built and parked on branch `backlog/z8-two-morpho-markets` @ 7994e97 — the venue's `marketsOf` view, the per-market point and the worst-first repay replay, tested; review and rebase onto 126 before landing) | Two owing Morpho markets on one venue: V4's floor (`min a / D_total`) and the repay size use the venue's TOTAL debt, while `MorphoBlueVenue.repay` pays the market its oracle ranks worst first, in full (planning of 118, A4/A5, Medium). Fix: per-market debt from Morpho, a V4 point per owing market, and repay sizing that simulates the venue's worst-first order. | No ZEC holder reaches it: two owing markets need cbBTC or WETH routed to a Morpho venue (the side door, on Aave today) or item 126's no-collateral borrow, which 126 closes. Take it back the day a second collateral is routed to a Morpho venue. Moved by the founder, 2026-11-29. |
| **Z-9** (was Next up 124) | A dust-owing Morpho market drags the venue's worst-market HF (`_healthFactor` counts ≤ 100 units of debt), and dust is defined per venue in the keeper, `confirm()`, the router and the web (planning of 118, A7/A10, Low). | Needs a second owing market beside the dust one — the same precondition as Z-8. Take it with Z-8. Moved by the founder, 2026-11-29. |
| **Z-10** (was Next up 127) | The web's venue band (`priceDisagreementOf`, `web/lib/reads.ts:154-180`) takes min/sum over debt-free markets too, so a donation into one can hide a disagreement; a venue with dust debt reads "unreadable" (planning of 118, Medium). | The web reads only registry-routed enabled assets, so on the cbZEC lane it sees one market. Take it with Z-8; the dust-venue "unreadable" half alone could go in the web polish pass. Moved by the founder, 2026-11-29. |
| **Z-11** (was Next up 128) | Cache the Morpho shape check across ticks: `readContext` reads `MORPHO()`, `collaterals()` and two views per market every tick, the dispatcher's calls included, although `MORPHO` is immutable and `_marketOf` is set only in the constructor (review of 963ddb1, Low). | A read saving of about 8 calls per Morpho venue per tick, not per account — no ZEC-holder action depends on it (MASTER-PLAN §2). Take it if the RPC budget ever binds on per-tick context reads. Moved by the builder under CLAUDE.md's §2 rule, 2026-11-30. |
| **Z-12** (was Next up 113) | A second Base burn when the Solana dispatcher's read lags a crossing its own tick confirmed delivered. Tried and refused by fresh-eyes review (2026-11-30): (1) never re-arm on a same-tick confirmation (the Base rule) — delays the repay itself one poll, at the last resort too; (2) count a just-delivered crossing as a burn in flight of age 0 for its tick — a short delivery's last-resort re-fire becomes a waiting REFUSED only the rotated resume budget retries (N − budget ticks under crash load). A third design was left unbuilt: turn only a would-be second BURN into a wait, and only when the dispatcher's read shows less idle USDC than the record's `deliveredAmountUsdc`; or read with `minContextSlot` at the delivery's slot. | Over-protection, not a loss (RISKS §22 residual): the extra burn closes more Base LP and pays one more CCTP fee; the USDC still arrives and repays. Only on an RPC that lags its own confirmation. Take it if the production Solana RPC is load-balanced and a second burn is ever seen. Recorded by the founder's choice, 2026-11-30. |

---

## Done — removed from the lists above, kept here so the record is not just an absence

The rule at the top of this file is "remove from it when the thing is done, naming the commit". A row
that simply vanishes leaves a reader wondering whether it was fixed or forgotten, so each one moves
here first with what closed it. The commit is the one that removed the row — `git log --oneline --
docs/BACKLOG.md` finds it, and `git log -S` on the regression test's name finds it exactly.

| # | Was | Closed | Regression test |
|---|---|---|---|
| **O-3** | The keeper paid each CCTP delivery's Solana fee and rent for the user with no accounting | **2026-11-23.** Accounting, not reimbursement: every delivery's cost to the keeper is read back from the chain and persisted (`bridge.deliveryCostLamports`), totalled per account by `KeeperStore.deliveryCosts()`; an unreadable cost is unknown, never guessed. Who pays, and a fee model, remain the founder's decision before more than 25 addresses | `agent/test/delivery-cost.test.ts` |
| **K-5** | No keeper store was tied to its chain, factory, program or venue, and a persisted cursor silently overrode a changed discovery start | **2026-11-23.** Each store records what it belongs to on first open (`StoreState.identity`: Base chain id and factory; Solana genesis hash and program; perps chain id, factory and venue; the discovery start where there is a cursor). A keeper pointed at a store from anything else is refused at startup by its store-path variable, with the lock released. While nothing has been scanned, the recorded start follows the configuration; after that, an earlier start is refused. An older store adopts the identity on its next open | `agent/test/store-identity.test.ts`; `perps-keeper-startup.test.ts`, K-5 |
| **K-2** | `runPerpsKeeper`'s startup refusals had no end-to-end test | **2026-11-23.** Run end to end over the HyperEVM fake: no independent mark on chain 999 (before the first RPC), a codeless factory, no person-facing channel (the store's lock released after it), log-only by name, the webhook's token on the request. `AUDIT-2026-11-23.md`, the perps keeper's last rows | `agent/test/perps-keeper-startup.test.ts` |
| **K-3** | A keeper `protect` could be planned inside an owner action's CoreWriter window, against the position before the owner's action | **2026-11-23.** The dispatcher reads the venue's own `lastOwnerActionBlock(account)` and waits (not an attempt) until `actionDelayBlocks` have passed — the delay `confirm` already waits after a keeper send, so no new number. A failed read fails closed | `agent/test/redteam-perps-keeper.test.ts`, K-3 |
| **K-6** | `PERPS_FACTORY_ADDRESS` was never probed: a codeless factory made discovery find no one, silently | **2026-11-23.** `getCode` at startup; no code is refused by name. A wrong address that *has* code still passes — the deploy record is where that is caught | `agent/test/perps-keeper-startup.test.ts`, K-6 |
| **K-7** | Keeper mode never checked its grants until a protect rung fired | **2026-11-23.** Each short's grants are read every `grantCheckEveryS` (default 3600 s, a design choice) and judged as `protect` would: not live is told once; a live grant inside `grantExpiryWarnS` (72 h) of expiry is told once per expiry, from either read path, persisted as `grantExpiryToldFor` | `agent/test/redteam-perps-keeper.test.ts`, K-7 and RK-grant-1 |
| **K-8** | A restart in observe-only turned keeper-mode in-flight records into permanent refusals; their rungs stayed fired after the keeper came back | **2026-11-23.** Observe-only leaves a keeper's send SENT (and a record carrying its nonce waiting) for a keeper to confirm; a rung an observe-only process refused re-arms once a keeper runs. Any unfinished record carrying its send's nonce now counts as in flight everywhere | `agent/test/redteam-perps-keeper.test.ts`, K-8 and RK-wait-1; `perps-dispatcher.test.ts` |
| **K-1** | The Solana keeper started with no person-facing channel, dropped `NOTIFY_WEBHOOK_TOKEN` and never validated its webhook URL, the gap the perps keeper had (PK-5) | **2026-11-23**, `3443831`: the Base and perps guard carried over. The URL is validated, the token sent, and startup refused without a person-facing channel unless `NOTIFY_ALLOW_LOG_ONLY=1`. `AUDIT-2026-11-22.md` sixth batch | `agent/test/solana-config.test.ts` |
| **G-1** | `tokenBudgetOf` was the one grant view that did not consult expiry: after `revoke` it still reported the full budget while `grantOf` said `active: false` | **2026-11-22.** A grant that is not active reports `(0, 0)`; the RFP's Q-C is answered in place ("changed") | `contracts/test/invariant/Invariants.t.sol`, the (e) action now asserts `(0, 0)` after `revoke` |
| **O-10** | A permanent Base refusal on the cross-chain path was escalated only when the Solana path also refused permanently | **2026-11-22.** The Solana dispatcher tells the owner once per record (`grant-misconfigured`, critical) whenever the Base leg refuses permanently, even when Solana covers the rung; a transient refusal tells no one | `agent/test/solana-dispatch-bridge.test.ts`, CC-2 |
| **O-5** | A mismatched Circle message failed the rung correctly but was then resumed and the identical error re-logged every tick until the attempt cap | **2026-09-16.** `SolanaDispatchResult`'s `FAILED` arm gains `permanent?`, the same word the `REFUSED` arm already used; the dispatcher sets it on `mismatch`, and the monitor abandons a permanent failure on the first tick with one escalation instead of running it to `maxDispatchAttempts`. Circle is deterministic about a nonce — the message it returns for one is the message it keeps returning — so every retry was noise in front of the single line a person has to act on | `agent/test/solana-monitor.test.ts`, "a PERMANENT failure is ABANDONED on the first tick and never retried"; `agent/test/bridge-stages.test.ts`, the mismatch case now asserts `permanent`, and a companion case asserts the failures retrying *can* fix are **not** marked permanent, so the flag cannot widen into a way to abandon a rung during an outage |
| **L-1** | The owner's raw `account.exec` bypasses the router and so bypasses D9's re-record of the entry HF. **Owed: a line of dashboard copy** | **2026-09-16.** The hatch stays open — intercepting it would mean blocking the owner from their own funds — so the disclosure is the mitigation, and it sits beside the rungs rather than in a document nobody opens. `HealthBand` renders it under the ladder line, and the Advanced prototype carries the same sentence | `web/e2e/demo-flow.spec.ts`, the dashboard case asserts `ladder-scope` says "through Oilskin" and "Oilskin does not see those borrows and repayments" |
| **T-1** | The Prototypes row came back red under `npm run status` while the same command alone was green: twice as two timing-sensitive checks, once as a 1,069 s hang with no summary line | **2026-09-20.** Three slices. (1) 2026-09-16 `68755ef`: every suite under a ceiling, a timeout reported by name. (2) 2026-09-18 `601cfb5`: the harness names the last check that completed before a stall and exits; run-all names a timed-out suite; `status.mjs` keeps a red suite's output; the 390 px probes settle instead of sampling once. (3) 2026-09-19 `8481885`: the first CI occurrence under the new harness named the check — the corrupted-store probe — and the cause was in the pages: both prototypes save on an interval and `save()` overwrites a store it cannot validate, so a tick between the probe's corruption and the reload put the valid state back; both probes now clear the old document's timers first. Then the row's own closing condition: **twenty consecutive `npm run status` runs on 2026-09-20, twenty green prototype rows** (130 · 116 · 62 · 6 every time, 28–32 s each), on a machine that was also compiling the yield workspace and running a generator during the first twelve, with no other suite run beside them. The two non-zero exits in that series were the web unit suite against a test being written, named as such by the kept log. The hang itself was never reproduced under the instrumented harness; if it returns, the harness will say which check it stopped after and `<tmpdir>/oilskin-status/prototypes.log` will hold the rest — which is the diagnosis this row was for | `prototype/test/_harness.mjs` (the watchdog, `OIL_STALL_S=0.5` trips it); `web/e2e` none — the probes' fix is asserted by the suites running green on CI's two-core runner, where the race lived |
| **D-2** | `docs/handoff/2026-09-12-cowork/` — an untracked inbound bundle in the working tree, the only thing between `git status` and clean | **2026-09-18.** The directory is gone from the working tree — the founder removed it; every file in it was already in the repo at its real path. `.gitignore` still carries the `docs/handoff/` line that kept it out of `git status` meanwhile — harmless, and the founder's to drop. `git status` is clean | none — nothing to regress |
| **§6, all eight** | Eight handler actions the invariant Handler could not reach, named by letter in `AUDIT-2026-09-11.md` W3-MED-3: a dead gauge at open time and the enumeration residual; `increase` on either venue; a fixed `withdrawAmount` and the per-venue exit gate under fuzz; a venue switch for WETH; a single-grant `revoke`; the pool adapter's partial-fill and paying-short modes; the engine's pause; and a `closeMany` that unstakes but cannot withdraw | **2026-09-16.** Nine actions added (b splits across two venues) and registered; one new hook on a test double (`MockSlipstreamNpm.setRefuseDecrease`) because the gauge's own refusal reaches a different state. Deep sweep re-run at 1,500 × 120 = **180,000 calls, 2,150 reverts, 0 failures**. Two observations fell out — G-1 and C-1 above — which is what the reach was for | `contracts/test/invariant/Invariants.t.sol`, `test_theEightNamedGapsAreReached`: each gap proved by the EFFECT of its branch, not by the call returning, because an action that no-ops widens nothing and a run count cannot tell the difference |

## What is NOT in this file

- Anything that can lose or lock funds, or let the keeper exceed its grant — those are fixed, not listed.
- Unbuilt scope. What is built and what is not is `docs/BUILD-PLAN-2026-09-12.md` §4; what is in beta and
  what is not is `docs/BETA-SCOPE-2026-11-29.md` (the 2026-09-13 draft before it).
- Polish. Copy, naming and UI refinements accumulate into one pass in the week before the freeze
  (`ROADMAP.md` rule 5), not here.

## 10 · Next up 159 — the repaid-loan burn gap (blocked on EIP-170 room; use a stronger model)

The on-chain half of Next up 70, with its measured price and the model note, is `MASTER-PLAN.md` item 159.
In short: distinguishing a repaid Base loan's LP from the loop's needs a `uint8` book map and a burn refusal
(0 none / 1 loop / 2 Base), which costs ~+186 bytes that `StrategyRouter` does not have (136-byte margin
before it; +5 after byte-shaving, which is not shippable). **Blocked on** freeing router room by moving a leg
out (`contracts/src/router/StrategyRouter.sol` is the whole router; the perps rail already left on
2026-12-07). **Do it on Opus 5.5 at `/effort high`** — money movement across a trust boundary. The keeper's
`bookOf` already keeps an unrepaired account out of the plans, so the exposure is a keeper-level one only
(Keeper `dispatch` refuses a burn when `bookOf` says base; the on-chain gap is the unrecorded case).
