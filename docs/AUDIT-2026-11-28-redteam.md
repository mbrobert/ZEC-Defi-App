# Red team — 2026-11-28

## Second session — two fixes verified, one new Low (Door 1's request deadline)

A second red-team session (b06448) ran a pass over `80373b4..ca6b9ca` before it learned that the cursor owner
(5b1069) was running the same range. It then stepped back: the cursor owner keeps the cursor and the main table,
where both fixes below are closed with the same verdicts, and this section records only what that pass does not
already hold, under ids RT-20261128-60 and up. Where this session's reviewers proved the same defects as the cursor
owner's RT-20261128-2, -3, -9 and -11, nothing is filed here. By agreement with the cursor owner, this session fixes
the bridge-out cluster (RT-20261128-3 to -7, -14 and -60); the cursor owner fixes the rest. HF = health factor;
LP = liquidity provision; ATA = associated token account.

### Fixes verified

- **RT-20261127-23 (Medium) — Closed (`e118e0d`, verified 2026-11-28).** The builder's copy
  (`contracts/test/audit-regressions/RedTeamPendingRegistrationBurnLever.t.sol`) differs from the original
  (`85f2c76`, `contracts/test/redteam/`) only in its import path. On `c5565b0` the test passes 2/2:
  `forge test --match-path test/audit-regressions/RedTeamPendingRegistrationBurnLever.t.sol`.
  Bypasses tried:
  - **A pending registration.** `venueOf` is zero while it waits (`CollateralRegistry.sol:367-369`), and
    `cancelRegistration` removes it from `assets()`.
  - **A venue change.** `previousVenues` grows only through the timelocked `acceptVenue`.
  - **A previous venue removed.** Removal is timelocked too. It is the operator class of RT-20261124-29, noted
    under RT-20261127-23 already.

  One instant lever is left: many junk pending registrations can run the loop out of gas. The builder queued it
  as Next up 90 during the fix's review, so it is not filed again here.
- **RT-20261126-8 (Low) — Closed (`6ce746c`, verified 2026-11-28 by a port).**
  - **The original cannot run.** Item 20 removed `fetchExitQuote` and the old quote shape, so the original proof
    (`c6b5c70`, `web/test/redteam-door1-quote-reader.test.ts`) fails 0/8 with "not a function".
  - **The port.** It drives `requestExitQuote` → `readExitQuote` on all three origins (Solana ZEC, Solana USDC,
    Base USDC) with fake fetches. It keeps the original's seven classes:
    - an expired, near-expiry, malformed or missing deadline;
    - the click-time gate once the deadline nears;
    - a zero, negative or junk `amountOut` / `minAmountOut`;
    - a refund fee at or above the input, or non-numeric;
    - a withdraw fee above the payout.

    It passes 8/8: local `redteam/RT-20261126-8-verify` @ a941293e5c8cc82961eeae17ff4f135339958d8a.
  - **Bypasses tried, all refused:**
    - an echo naming another recipient, refund address, asset, amount, deadline or slippage;
    - extra echo keys (`virtualChainRecipient`, `customRecipientMsg`, a non-empty `appFees`, a MEMO deposit mode);
    - a deposit memo;
    - a deposit address that is the holder's wallet, its ATA, the Oilskin account, a mint, a program, the zero
      address or the wrong chain's format;
    - a dry quote carrying a deposit address.

- **RT-20261128-12 (Low) — Closed (`0cd1b6d`, verified 2026-11-28 by this session).** The original proof (`74c6056`,
  `web/test/redteam-signing-off-copy.test.ts`) is byte-identical to the builder's import and passes 3/3 on `afacb7f`.
  No other "Nothing has moved" claim is left in `web/lib`, `web/components` or `web/app` outside the Solana copy,
  which is RT-20261128-2's.

- **Verified 2026-11-29 by this session (each original proof run unchanged from its recorded sha, byte-identical to
  the builder's import, on `0a85a80`'s tree):**
  - **RT-20261128-2 — my "Closed" was wrong; it is Reopened on its row (`4085bc9`).** The proof (`6bc3883`) passes
    3/3, and the error-code path I tried does hold: web3.js 1.99's `SendTransactionError` carries no `code`. But I set
    aside "a lying RPC" as the general web trust class. The other second session proved that one lie is enough
    (`e9231b6`): the page's RPC chooses the `lastValidBlockHeight` the hold ends at, so the hold can end while the
    first borrow is still valid.

  - **RT-20261128-10, -11 — Closed (`9165f7d`).** The proofs (`8178a78`, `ee356d0`) pass 4/4 each.
    - `priorNoSellOf` is the only derivation left on either page.
    - The click compares both sides at the chain time read on click.
    - The open wizard's re-read catches a live grant that changed.
  - **RT-20261128-8, -9 — Closed (`9f402d9`).** The proofs (`0b679ac`, `9caef65`) pass 5/5 and 4/4.
    - The re-grant price checks the pinned venue's wiring and market exactly as an open does, and skips only the
      registry's current and pending venue gates.
    - The four new guard readings fail closed.
    - The missing lower bound on the price is the cursor owner's RT-20261128-18.
  - **RT-20261128-1 — my "Closed" was wrong; it is Reopened on its row (`727b6eb`).** The proof (`e63876a`) passes
    1/1, and `perps-nonce-gap-fill.test.ts` passes 7/7. But I judged the waiting gap record only while it is
    dispatched. Two bypasses were proved at the same time by another session (`fc399e3`, 0/2 on main):
    - at the attempt cap, the resume path holds the record undispatched (`sendSettled` is false while it is
      gap-pinned);
    - `otherInFlight` keeps the emergency rung behind it.

    Lesson: trace the attempt-cap and resume paths, not only the dispatch path, before calling a wait harmless.

    Residual as stated: a filler can replace another account's live protect at the same nonce when fees rise.

### Findings

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261128-60 | Low | Closed (0daa142, verified 2026-11-28) | Door 1 keeps Send open after the request's own refund deadline. The request asks for `deadline` = now + 2 h (`packages/shared/src/nearIntentsExit.ts:85`, `ENTRY_REQUEST_DEADLINE_MS`), which 1Click defines as "when the user refund begins if the swap isn't completed by then" (`docs/ZEC-ROUTES-PARTIAL-2026-11-22.md:224`); the quote's own `deadline` is only when the deposit address goes inactive. The reader bounds the quote's deadline from below (`:216-227`) and never by the request's, and `exitSendRefusal` / `exitDeadlineRefusal` (`web/lib/exit.ts:173-192`) measure only the quote's · a bridge whose deposit window outlives the request (honest or not; no real out-direction quote has been read) · quote with a 24 h deposit window, holder clicks Send at 2 h 5 min · the transfer is refunded, not swapped, less the refund fee, after an unmeasured delay. Latent: Door 1 ships dark. The entry reader (`nearIntents.ts:327-337`) has the same gap (rule 6) | local `redteam/RT-20261128-60` @ 63d5035b5cd3400aa232b9a0c5892465f8786314, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-exit-past-request-deadline.test.ts` (from `web/`) (0 pass, 1 fail) | `0daa142` (`63d5035` 1/1 unchanged; exit and bridge-in both use `oneClickSendByMs`) |
| RT-20261128-61 | Low | Closed (8669139, verified 2026-11-29) | The Base half of the bridge-out has no maybe-sent latch (the Base twin of RT-20261128-2): `ZecExitStep.doSend` keeps Send shut only when the thrown error carries `maybeSentUntilHeight` (`web/components/ZecExitStep.tsx:247`), which only the Solana send sets; `runBaseExit` writes through `guardedWrite` → `ctx.wallet.writeContract` (`web/lib/execute.ts:178`), whose throw after broadcasting (a WalletConnect request timing out while the phone wallet sends) carries none, so `:254` releases the latch · no attacker (a wallet timeout), or a relaying RPC · with at least twice `amountIn` of USDC in the wallet and the bridge still reporting PENDING_DEPOSIT (polled every 30 s), a second click passes `exitSendRefusal`, the balance check and `estimateGas` and sends a second full transfer to the single-use deposit address. Latent: the bridge-out is off behind `NEXT_PUBLIC_ZEC_EXIT_ENABLED` | what would prove it: `runBaseExit` with a fake `RunContext` whose `writeContract` throws once after recording the call, asserting the error lacks the maybe-sent marker, plus the latch logic lifted out of the component (no web test renders `doSend`) | `8669139` |
| RT-20261128-62 | Low | Closed (8669139, verified 2026-11-29) | The bridge-in's address prompt lacks three of the exit's round-two rules (rule 6; found by the fresh-eyes review of `390973e`, after RT-20261128-17 closed on the readers): (a) `sendPrompt` (`web/components/ZecBridgeIn.tsx:212`) shows "send exactly…" before any readable status — `null` and `unreadable` do not hide it (the entry twin of item 87(c)); (b) `seen` reads `lastGood`, which the next read overwrites, so KNOWN_DEPOSIT_TX followed by PENDING_DEPOSIT (a stale cache, a flip) brings the prompt back (the twin of the exit's `stopReason` latch); (c) the prompt stays until the deadline itself, where the exit refuses inside `ENTRY_MIN_DEPOSIT_WINDOW_MS` (30 min) · a 1Click that answers 5xx or flips one status read; a slow Zcash transfer · a ZEC transfer sent to an address the bridge already saw paid, or too late to be credited before the refund begins | what would prove it: the prompt logic lifted into `web/lib/entry.ts` (component state cannot be driven in a web test), then (b) as KNOWN_DEPOSIT_TX → PENDING_DEPOSIT | `8669139` |

**RT-20261128-60, in full.**

- **Attacker.** None is needed: a bridge that answers with a deposit window longer than the request's deadline
  is enough. The request is the only thing that bounds when the swap must happen, and the page never compares the
  two.
- **Steps.**
  1. The holder asks for a real quote at time T. The request's deadline is T + 2 h.
  2. The bridge answers with a deposit deadline of T + 24 h. The reader accepts it, because it is more than 30
     minutes out.
  3. The holder steps away and comes back at T + 2 h 5 min.
  4. The send gate measures only T + 24 h, so Send is enabled, and the holder sends.
- **What is lost.** The bridge's own rules refund the deposit, less the refund fee, after an unmeasured delay,
  instead of swapping it. The loss is bounded and small, but the holder is told the coin is on its way to their
  Zcash address.
- **Smallest fix I would accept.** Either of:
  - the reader refuses a quote whose deposit deadline is later than the request's deadline;
  - the gate measures the earlier of the two deadlines, both when the quote is read and at the click.

  The same bound goes on the entry reader in the same commit (rule 6).
- **Telling a fix from a bypass.** The test accepts either fix. A fix that clamps only the shown deadline, but
  still lets `exitSendRefusal` pass on the quote's own deadline, leaves the test red.

**Not filed.**

- **afca338 has no `Money-path: yes` line.** It changes the Solana review so that `accountOpenProblem` blocks
  Continue to sign, on the whole loan's HF, which makes it a money path. That is the RT-20261127-13 class. It is
  in the cursor owner's RT-20261128-13.
- **6424b86's two catch-all sentences give the wrong reason.**
  - "Checking the contracts… Signing turns on once they match" appears for any unsignable plan.
  - A configuration refusal is told to reload the page.

  Neither can cost money, so neither is filed.
- **The exit echo accepts `insured: true` and `confidentiality` values the request never asked for.** Only a
  hostile 1Click could send them, and it already holds the coin.

## Ninth pass — the cursor owner

Range `80373b4..fa1d74f` (40 commits). Every commit was read. The seventeen code commits were split into seven
surfaces, each attacked by one hostile reviewer and its candidates refuted along three lenses (the code path, the
threat model, and whether a test can show it): the bridge-out's shared readers (`359a48b`, `0a56412`), its web and
yield halves (`116332a`, `6ce746c`, `4215668`, `fff77af`), the cbZEC wizard's pins (`a7f8bf4`, `d59ecfa`, `a7f84df`)
and the signing-off copy (`6424b86`), the cbZEC lane read and sizing (`1cabcc9`, `b0a2993`), the keeper's cheap-token
quote (`a0516f4`), the perps send-tracking races (`3d92da8`), and the Solana open's resume, whole-loan review and
Resize choice (`425efe3`, `afca338`, `9d827bb`). `33a8711` was verified on 2026-11-27 (below that date's eighth pass)
and `5717d0e` by the second session (`3c88bef`). Every `[skip ci]` commit touched only `docs/` except `a7f84df`, which
also pins the cbZEC lane `none` in the Sepolia example env, `SETUP.md` and the Sepolia end-to-end config (nothing
reachable). The repository is private, so every row is written in full; exploit branches stay local.

Abbreviations: HF = health factor; LTV = loan-to-value; TWAP = time-weighted average price; RPC = the node a page or
keeper reads the chain through; 1Click = NEAR Intents' quote-and-deposit API; ATA = associated token account.

**Fix verified this pass:** RT-20261126-8 Closed (`6ce746c`). Its proof (`c6b5c70`) cannot run unchanged: it calls
`fetchExitQuote`, which item 20 deleted along with the `/v1/exit-quote` proxy it attacked. Each class it named was
re-checked against the reader that replaced it (`requestExitQuote` → `readExitQuote`, `packages/shared/src/nearIntentsExit.ts:171-252`)
on all three origins (Base USDC, Solana ZEC, Solana USDC), preview and live, by an independent probe: an expired
deadline (1970, and one second ago), a zero, negative or non-numeric ZEC payout, a withdraw fee above the payout, a
refund fee at or above the input, a non-numeric fee and a differently echoed amount are all refused, and a preview can
never be sent (`exitSendRefusal`, `runBaseExit`, `runSolanaExit`). The builder's `web/test/exit-quote-reader-classes.test.ts`
covers only Base USDC live quotes and never a withdraw fee; worth widening, not a reopen.

**Fix verified this pass:** RT-20261127-23 Closed (`e118e0d`, landed during the pass). The original proof
(`redteam/RT-20261127-23` @ 85f2c76, `git show` into a worktree at `e118e0d`) passes 2/2; the builder's copy differs
only in its import path. `_requireNoBaseDebt` now reads `REGISTRY.venueOf`, which is zero while a registration waits
out its delay (`CollateralRegistry.sol:367-369`), and venues enter `previousVenues` only through the timelocked
`acceptVenue`, so no instant switch-off is left. The residual is gas: the loop still walks every registered asset,
pending ones included, so mass junk registrations can price the check out — the builder queued that as item 90.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261128-1 | Medium | Closed (00ca504, 398e5fe..4a9da23; verified on main by the second session d86105, 4c60034) | `3d92da8` pins a perps replay to the persisted nonce whenever the node's pending nonce is not above it — including `pending < sent` (`agent/src/perps/dispatcher.ts:415-419` `return { pinTo: sent }`). The send-time check then refuses every other pending nonce as a WAITING failure (`:329-330` "the persisted nonce … was taken"), a waiting result is never counted (`agent/src/perps/monitor.ts:750`), so the record is never abandoned, and while it carries a `sentNonce` `otherInFlight` (`monitor.ts:678`) holds every other rung for the account behind it, the emergency rung included · ONE inflated `getTransactionCount(pending)` answer at allocation (a lying or load-balanced HyperEVM RPC) whose send the node refuses ("nonce too high"); or, honestly, two keeper sends under N and N+1 both dropped with N's record then superseded · the account's perps protection stops for good while the keeper reports it is waiting; the short can be liquidated. Before `3d92da8`, `pending <= sent` re-planned under the fresh nonce and protection came back | local `redteam/RT-20261128-1` @ e63876a276af22ae179de202f75616366eeb076e, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-perps-pin-gap-wedge.test.ts` (from `agent/`; 0 pass, 1 fail; passes on `3d92da8^`) | `21c6135` (awaiting the second session's verification); **bypassed** (proved by the second session 3198d1db): a gap over MAX_NONCE_GAP_FILL, or fillers failing to the cap, holds the record undispatched (sendSettled false while gap-pinned) and otherInFlight holds the emergency rung behind it — local `redteam/RT-20261128-1-bypass` @ fc399e304cea8c990c031d837cdd7951c1c26851 (`agent/test/redteam-perps-pin-gap-bypass-a.test.ts`, `-b.test.ts`; 0/2 on main). Fix on review branch `fix/rt-20261128-1-bypass` @ 3e9bcae (not on main until reviewed); `00ca504`, `398e5fe`..`4a9da23` (the journal of signed sends, v5.1) |
| RT-20261128-2 | Medium | Closed (ec7af65 + c049e78, verified 2026-11-29) | A Solana step whose transaction was broadcast but whose `sendTransaction` call threw is recorded as never sent and called harmless. `sendStep` (`web/lib/solana/execute.ts:61-67`) emits `failed` with no signature for any send error, with "The transaction failed. Nothing moved." for a non-rejection (`web/lib/solana/copy.ts:130-131`); `SolanaSignStep`'s `progressOf` keeps it as failed-without-signature, and `settleOpenProgress` (`execute.ts:109-118`) counts only `submitted` steps as possibly landed, so "Continue from step 3" signs the borrow again; the bridge-out's `runSolanaExit` re-enables Send the same way (`web/components/ZecExitStep.tsx:229-237`, the latch is set only on `submitted`) · the page's RPC under wallet-adapter's sign-then-`sendRawTransaction` path (relays the signed borrow, answers 5xx or times out), or a wallet whose own send times out after broadcasting · a second borrow of the reviewed size signed by the owner (the program's 1.25 floor and 40 % LTV cap let it through for a reviewed HF of about 3.26 or more; the grant is sized for one); a second full transfer to a single-use 1Click deposit address | local `redteam/RT-20261128-2` @ 6bc388331f7442c23db0cee45f4e219fd9d348a5, `… --test test/redteam-solana-send-threw.test.ts` (from `web/`; 1 pass, 2 fail: two borrows handed to the wallet, "Nothing moved" said) | `74acc32` (bypassed: the page's RPC chooses the `lastValidBlockHeight` the hold ends at — `redteam/RT-20261128-2-bypass` @ e9231b6e2a53841c587b96567f266a2314274b32); then `ec7af65` + `c049e78`, program-side: the borrow signs the most debt the owner expects after it, the slack strictly under the borrow; proof re-issued for it @ 758b777329d5bfdbd23f16bfa43b758be4fcc9b4 |
| RT-20261128-3 | Low | Closed (b34c977, verified 2026-11-29) | One unreadable status read re-opens the bridge-out's Send: `exitSendRefusal` (`web/lib/exit.ts:187-192`) refuses `null`, `not-found` and `mismatch` but returns null for `unreadable`, and `ZecExitStep` overwrites `status` on every poll with no latch, so a 404 ("Do not send … to it") followed by a timeout, or an unreadable first answer, enables Send; the screen then says the bridge "answered about this address before" even when it never did (`ZecExitStep.tsx:415-418`). The exit's twin of RT-20261124-2 · a misbehaving 1Click, or anyone who can drop the status request · the user's whole amount sent to an address the bridge disowned or never confirmed. Latent: the exit is switched off | local `redteam/RT-20261128-3` @ cae7d6e901038686342060ff48045a9a8f86433f, `… --test test/redteam-exit-status-gate.test.ts` (from `web/`; 2 pass, 2 fail) | `0daa142` bypassed: a reported transfer (any status but PENDING) then one unreadable read re-opens Send, and a 404 that lands during the Base sweep is never consulted before the transfer — local `redteam/RT-20261128-3-bypass` @ a443e7010117e73752f44eac6056c396faba1250 tests A, A2, C (from `web/`; 0 pass, 4 fail); round two `b34c977` (awaiting independent verification; bypass proofs re-issued by agreement, see its commit message) |
| RT-20261128-4 | Low | Closed (b34c977, verified 2026-11-29) | The bridge-out's send gate measures the deposit deadline on the page clock only. The reader checks the window against both the page clock and the bridge's timestamp (`packages/shared/src/nearIntentsExit.ts:218`) but keeps no offset, and `exitDeadlineRefusal` (`web/lib/exit.ts:173-179`) uses `nowMs` alone, so with the device clock 60 minutes behind a send is allowed 25 minutes after the bridge's deadline · no attacker (a wrong device clock) · coin sent to an address 1Click no longer watches ("funds may be lost", its spec). Latent | local `redteam/RT-20261128-4` @ b657b017637ba13846dbfa5b4917b35548bc5c71, `… --test test/redteam-exit-clock-skew.test.ts` (from `web/`; 2 pass, 1 fail) | `0daa142` closes a constant offset; a page clock set back after the read still lets a send go past the bridge's deadline — local `redteam/RT-20261128-3-bypass` @ a443e7010117e73752f44eac6056c396faba1250 test B. The bridge-in's twin (`ZecBridgeIn.tsx` decides `expired` on the page clock) is RT-20261128-17; round two `b34c977` (awaiting independent verification; bypass proofs re-issued by agreement, see its commit message) |
| RT-20261128-5 | Low | Closed (b34c977, verified 2026-11-29) | `readExitStatus` (`packages/shared/src/nearIntentsExit.ts:314-323`) says the stored record must match "field by field" but compares only recipient, refund address, amount and the two assets: a record with `recipientType`/`refundType` INTENTS, `swapType` FLEX_INPUT, `slippageTolerance` 10000, another `depositType`, `dry: true` or `quote.minAmountOut` "1" reads as a good status, and Send goes ahead on PENDING_DEPOSIT · a buggy or inconsistent 1Click whose stored record differs from the echo it answered (the case this read exists for) · ZEC credited inside NEAR Intents instead of on Zcash, or a floor near zero. Latent | local `redteam/RT-20261128-5` @ bf083105946022115775377b173d73e6e6a97fa3, `node --test test/redteam-exit-status-fields.test.ts` (from `packages/shared`; 1 pass, 7 fail) | `0daa142` closes the 7 recorded fields; a stored request with third-party appFees, an unknown routing key (virtualChainRecipient, customRecipientMsg), a past request deadline, insured/confidential, depositMode MEMO or a different stored amountIn still reads as a good status — local `redteam/RT-20261128-5-bypass` @ a8155b88bc501a853812b41a6b9c4f2539e3c58d tests 2-8 (from `packages/shared`; 2 pass, 11 fail); round two `b34c977` (awaiting independent verification; bypass proofs re-issued by agreement, see its commit message) |
| RT-20261128-6 | Low | Closed (0daa142, verified 2026-11-28) | A Solana-ZEC → ZEC exit has no floor on what arrives: `readExitQuote` bounds only `out > inn` (`nearIntentsExit.ts:194`), so 1 ZEC in for 1,000 zatoshi out (floor 990) reads as a quote; the preview and the live quote can come from the same low quote, so `exitQuoteWorseThan` does not fire, and no `quoteWaitingTimeMs` is sent (1Click's default takes the fastest quote). Not item 87(a), which is USDC-only and needs a price source; ZEC → ZEC needs none (the 2026-11-23 read showed `out = in − withdrawFee`) · a solver that wins 1Click's race with a lowball · almost all of the holder's ZEC if they confirm without reading the number. Latent | local `redteam/RT-20261128-6` @ c0be91cd6c02bf31e71803220894a8df1f9073df, `node --test test/redteam-exit-zec-floor.test.ts` (from `packages/shared`; 1 pass, 2 fail) | `0daa142` (`c0be91c` 3/3 unchanged; the withdraw-fee ceiling is item 87(d), as the fix states) |
| RT-20261128-7 | Low | Closed (0daa142, verified 2026-11-28) | `runBaseExit` (`web/lib/exit.ts:233-251`) checks the deposit deadline once, before the sweep (step 1), waits on the sweep's wallet prompt and receipt without limit, then sends the USDC transfer (step 2) with no second check · timing (a sweep prompt left open, a slow receipt) · USDC sent to an address past its deadline. Latent | local `redteam/RT-20261128-7` @ de27f634f8dd928fb333ba5687d6932262c5bc5c, `… --test test/redteam-exit-deadline-after-sweep.test.ts` (from `web/`; 1 pass, 1 fail) | `0daa142` for the deadline (`de27f63` 2/2 unchanged); the status latch not consulted after the sweep is RT-20261128-3's reopen |
| RT-20261128-8 | Low | Closed (9f402d9, verified 2026-11-29) | The cbZEC lane checks only part of its price guard: `readCbZecLane` (`web/lib/cbzec.ts:114-120`) reads the guard's `FEED`, `POOL` and `maxAge`, never `maxDeviationBps` (D21: 300), `twapWindow` (1800), `gracePeriod` (3600) or `SEQUENCER_FEED` (Chainlink's Base L2 sequencer uptime feed, VERIFIED-BASE-FACTS Addendum 22); the deploy only range-checks them (`contracts/script/Deploy.s.sol:514-519`) and the adapter makes them immutable · a mis-set or poisoned deploy env (`CBZEC_GUARD_PEG_BPS=9999`, a 1-second window, a stand-in sequencer feed) · a lane that opens while the copy promises entries "behind a price check that refuses … when cbZEC has drifted too far" (`packages/shared/src/zecForms.ts:173`); entries at ZEC's price during a cbZEC depeg. Not RT-20261124-4 (that is the market and addresses). `SEQUENCER_FEED` is not in the web's generated ABI yet (`web/scripts/sync-abi.mjs:53`) | local `redteam/RT-20261128-8` @ 0b679acba1593c5df14e0795b519242b01548b48, `… --test test/redteam-cbzec-guard-params.test.ts` (from `web/`; 1 pass, 4 fail) | `9f402d9` (awaiting the second session's verification) |
| RT-20261128-9 | Low | Closed (9f402d9, verified 2026-11-29) | An existing cbZEC loan's keeper grant cannot be renewed while a venue change is pending, or after the venue moved: `cbZecGrantPriceUsd` (`web/lib/execute.ts`) prices the re-grant through `readCbZecLane(… account: null)` and returns an Error unless the lane is open (`web/lib/cbzec.ts:79-86` shut on a pending venue or a venue other than the pin), and the dashboard re-grant throws for cbZEC · the registry owner's timelocked `proposeVenue` (or an honest migration), or any read failure · a 30-day grant lapses on an open loan exactly when the venue-change warning tells users to watch it; the founder's answer was that a pin mismatch "closes only the cbZEC lane" (new opens) | local `redteam/RT-20261128-9` @ 9caef6509b6ea3493313ece15b2f5b6177dc159a, `… --test test/redteam-cbzec-regrant-pending-venue.test.ts` (from `web/`; 2 pass, 2 fail) | `9f402d9` (awaiting the second session's verification) |
| RT-20261128-10 | Low | Closed (9165f7d, verified 2026-11-29) | The Solana dashboard reads its clock once, on connect (`web/app/solana/page.tsx:35-43`), and feeds it to both the Resize offer and `resizeExisting` (`:83-84`), while the click compares `resizeExisting` with a fresh read at chain time `t` (`:137-141`). A grant that expires with the tab open is still shown live ("Keeper live", Revoke), so Resize is not offered; after a grant period rolls, an unchanged position reads as moved and every click refuses until a reload · no attacker (time) · the loan has no keeper protection while the screen says it has, and the repair is hidden or refused | local `redteam/RT-20261128-10` @ 8178a78bc6e1cec07da9a894f6595a4e8bb02e85, `… --test test/redteam-solana-resize-clock.test.ts` (from `web/`; 2 pass, 2 fail) | `9165f7d` (awaiting the second session's verification) |
| RT-20261128-11 | Low | Closed (9165f7d, verified 2026-11-29) | `9d827bb`'s one rule gets two different "earlier no" inputs: the open wizard counts a live grant only (`web/app/solana/new/page.tsx:54` `existing?.liveGrant?.sellZecPerPeriod === 0n`), the dashboard any grant record (`web/app/solana/page.tsx:71`); so after an owner's "no selling" grant lapses or is revoked, a Simple-mode top-up signs a grant that lets the keeper sell while Resize for the same owner would not, and the sentence never says the earlier "no" is dropped · no attacker (a policy break) · the keeper may sell collateral against the owner's earlier explicit choice | local `redteam/RT-20261128-11` @ ee356d09bca9bd5d8198690186d0ee6f5d33bda6, `… --test test/redteam-solana-prior-no-sell.test.ts` (from `web/`; 2 pass, 2 fail) | `9165f7d` (awaiting the second session's verification) |
| RT-20261128-12 | Low | Closed (0cd1b6d, verified 2026-11-28) | Honest copy (CLAUDE.md rule 9): the pin-mismatch reason (`web/lib/signingOff.ts:37`) ends "Nothing has moved; tell the Oilskin team." and since `6424b86` shows on the dashboard beside an open position, exactly when the page has decided it cannot trust the chain's answers (a lying RPC, a mis-set pin), so it cannot know nothing moved · a lying RPC · the owner is reassured and does not check elsewhere | local `redteam/RT-20261128-12` @ 74c60562a4dbe15d913a032359f2ecb792ff87a1, `… --test test/redteam-signing-off-copy.test.ts` (from `web/`; 2 pass, 1 fail) | `0cd1b6d` |
| RT-20261128-13 | Low | Closed (e463cf4; verified 2026-12-03 by the triage batch's independent verifier) | Two money-path commits carry no `Money-path: yes` line, so they did not get the money-path review the line triggers: `a7f8bf4` (points cbZEC at Morpho Blue in the shared venue map the web signs through; gated off until P4) and `afca338` (what the Solana review shows and refuses before a borrow is signed). Same class as RT-20261127-13 · process | the two commit messages | `e463cf4` (both reviews in docs/REVIEW-2026-12-03-moneypath-backfill.md; afca338 M-1/L-3 fixed (2 tests fail on e463cf4~1); web 878/878; queued findings must be added to MASTER-PLAN (orchestrator)) |
| RT-20261128-14 | Suspected | Closed (0daa142, verified 2026-11-28) | The exit reader allows `confidentiality`, `insured` and `quoteWaitingTimeMs` in the 1Click echo without checking their values (`nearIntentsExit.ts:127`; `depositMode` and `appFees` are pinned): `confidentiality` BASIC/ADVANCED and `insured: true` (2 bps "on top of any other fees", 1Click spec) all read as a quote · a hostile 1Click | what would prove it: read what Confidential Intents handling does to delivery (1Click docs, dated) and show a quote whose `confidentiality` changes where or how the ZEC arrives | `0daa142` on the exit (the three values pinned); the entry reader's twin is RT-20261128-17 |
| RT-20261128-15 | Suspected | Closed (501701a, 80342f1; verified 2026-12-03 by the triage batch's independent verifier) | Since `a0516f4` a curated pool pushed to a raw price ratio of 2^64 makes the keeper's quote throw "the router would refuse this quote" (`agent/src/dispatch/quote.ts:116`, `:157-158`) before the venue's TWAP guard is reached; the planner then REFUSES (`policy.ts:458-462`), the refusal is counted and a non-last-resort rung is ABANDONED after 5 ticks, where `SpotFarFromTwap` would have been an uncounted wait (before `a0516f4` the counted throw needed about 2^106) · capital against a thin USDC-token0 pool · one protective rung given up early | what would prove it: a curated pool with no liquidity across about 450,000 ticks (any full-range position makes the push cost astronomical: about 7e9 cbBTC against a $10k full-range position, estimated) | `501701a` `80342f1` (quote-unpriceable test + bypass d4d8188 (identical) pass on main b6ded5a; agent 1273/1273; 319,566-case sweep: 0 counted refusals; Low note: held Base refusal reaches the Solana record as a plain refusal) |
| RT-20261128-16 | Suspected | Closed (0943f9a; verified 2026-12-03 by the triage batch's independent verifier) | `settleOpenProgress` (`web/lib/solana/execute.ts:123-124`) reads signature statuses before the block height and pins neither with `minContextSlot`, so behind a load-balanced RPC a lagging node can answer "not found" while a leading one answers a height past `lastValidBlockHeight`: a landed borrow reads as "can never land", and `readSolanaPosition` can hit the lagging node too, so the resume signs it again · a load-balanced RPC · a second borrow (as RT-20261128-2) | what would prove it: a two-backend fake RPC in `solana-open-resume.test.ts`'s rig answering status and height from different slots; a variant of the residual `425efe3` states ("an RPC without signature history") | `0943f9a` (the two-backend proof solana-settle-lagging-node.test.ts is 3/3 on main 39f2be5 and 1 fail / 2 pass on 0943f9a~1; web 868/868; the position read is already pinned by minContextSlot (RT-20261128-2); six bypass scenes all fail closed). |
| RT-20261128-17 | Low | Closed (b34c977, verified 2026-11-29) | The bridge-in's readers did not get the exit's fixes (rule 6; the entry's half of item 88): `readEntryQuote` (`packages/shared/src/nearIntents.ts:316-319`) has no echo-key allow-list and accepts `insured: true`, `confidentiality: "ADVANCED"`, a changed `quoteWaitingTimeMs` and an unknown routing key (`virtualChainRecipient`) — RT-20261128-14's twin; by reading, `readEntryStatus` compares 3 optional fields (RT-20261128-5's twin) and `ZecBridgeIn.tsx:206` decides `expired` on the page clock (RT-20261128-4's twin) · a hostile 1Click · ZEC routed or charged other than quoted. Latent: the entry is switched off | local `redteam/RT-20261128-5-bypass` @ a8155b88bc501a853812b41a6b9c4f2539e3c58d tests 10-13 (from `packages/shared`) | `b34c977` (round two, awaiting independent verification) |
| RT-20261128-18 | Suspected | Closed (9e799ae, 256bda8, a563bef, 59a2835, af1f335; verified 2026-12-03 by the triage batch's independent verifier) | The cbZEC grant line has no lower bound on the price it is sized at: `cbZecGrantPriceUsd` (`web/lib/execute.ts`) takes min(the venue's `oraclePrice`, the Aero pool's spot) and refuses only a price of zero or less (`web/lib/cbzec.ts` `readCbZecPinnedOraclePrice`), and `grantLineCaps` is built from the same price, so a read RPC that answers `oraclePrice` = 1 and a low spot sizes a cbZEC line of about 2 × debt ÷ 1e-34 — effectively unbounded — for the keeper to sign over. The old lane path had the same hole (pre-existing; found by the fresh-eyes review of `9f402d9`) · a lying read RPC at grant time · a keeper grant far above the loan, exposed if the keeper key is later compromised | what would prove it: `cbZecGrantPriceUsd` on the cbZEC chain fake with `venue.oraclePrice` = 1n and the pool's slot0 pushed low returns a price under $1, and the dashboard's re-grant signs the resulting line; the smallest fix is a band around Chainlink ZEC/USD (`readZecUsd`) | `9e799ae` `256bda8` `a563bef` `59a2835` `af1f335` (row's attack refused on main 60da283; bypass 2f21f6f 2/2 identical, fails with af1f335^; web 878/878; out of class: cbBTC/WETH tiny Aave price, inflated debt read (follow-up)) |

## RT-20261128-1 — one wrong nonce read stops an account's perps protection (Medium)

**Attacker:** a HyperEVM RPC that answers one `getTransactionCount(pending)` too high (a load-balanced endpoint whose
backends disagree does this honestly), at the moment the keeper allocates a protect's nonce. Every later answer may be
honest.

**Steps:** the account crosses the repay rung; the keeper reads pending 5 (the truth is 0), `persistBeforeSend`
writes `sentNonce = 5`, the node refuses the send. Every later tick: latest 0, pending 0, sent 5 → `{ pinTo: 5 }` →
the send-time read is 0 ≠ 5 → `FAILED waiting`, not counted. The account falls past the emergency rung; that record
is held by `otherInFlight` behind the repay record with 0 attempts. The proof runs 12 ticks: nothing is sent.

**Prize:** the short loses its keeper for good while the record reads "waiting"; a person is told only every
`waitingEscalateS`, in words that say the nonce "was taken".

**Smallest fix:** split the send-time check by direction. `nonce > pinTo` (the pin was taken): wait, as today.
`nonce < pinTo` (the node holds nothing at or below the pin, and only this keeper can fill the gap): send under the
node's pending nonce (re-persisting it) or return a counted failure, and do not let `otherInFlight` hold the last-resort
rung behind such a record. Mirror the split in `replayGuard` (`pending < sent` is not "never reached the node").
**A fix from a bypass:** the proof passes; `perps-send-races.test.ts` still passes (a late first send under the pinned
nonce is still never doubled).

## RT-20261128-2 — a send that threw after broadcasting is signed again (Medium)

**Attacker:** the page's Solana RPC. Wallet-adapter's signer path signs in the wallet and then calls
`connection.sendRawTransaction` through the page's own connection; that RPC can relay the transaction and answer an
error. A wallet whose own send times out after broadcasting does the same with no attacker.

**Steps:** an open's init and deposit land; the borrow is relayed but `sendTransaction` throws; the step says "The
transaction failed. Nothing moved." and offers "Continue from step 3"; the resume reads the borrow as never sent, the
fresh position does not show it yet, so the wallet is asked for a second borrow; both land.

**Prize:** twice the reviewed debt, signed by the owner, on a grant sized for one. The program refuses the second
borrow when it would take the account under the 1.25 floor or over the 40 % LTV cap, so it lands only for a reviewed
HF of about 3.26 or more; at the 1.629 default it is refused. The bridge-out's Solana send has the same shape and can
send a second full amount to a single-use deposit address. What the proof cannot show: that a given real wallet
broadcasts before throwing; it models the adapter's documented sign-then-send path.

**Smallest fix:** never say "Nothing moved" for a send error that is not a recognised wallet refusal (match the
adapter's error class, not message text); record the signed transaction's signature and `lastValidBlockHeight` before
sending (sign, record as `submitted`, then `sendRawTransaction`) so the resume refuses it until its blockhash has
expired. Program-side, a `borrow` that takes the most debt the owner expects after it would hold against a lying RPC.
**A fix from a bypass:** the proof's resume hands the wallet one borrow, and no failed event for a non-rejection says
"Nothing moved".

## Notes (not filed as rows)

- RT-20261124-24 (the Solana grant's expiry from the RPC's clock) now has a second caller: the grant-only Resize path
  (`web/app/solana/page.tsx:137-142`) takes `t` from the same `getBlockTime`. One fix should cover both.
- `afca338`'s whole-loan arithmetic matches Kamino's (collateral × price × liquidation threshold ÷ debt) and the
  program's `borrow` stays the final gate: with a 65 % threshold and a 40 % LTV cap, any accepted whole loan has HF
  ≥ 1.625, so the web cannot produce a borrow under 1.25.
- `b0a2993`'s sizing was checked line by line against `MorphoBlueVenue.sol:188-195`, `:354-398` and Morpho's share
  rounding: no borrow the venue accepts lands under the floor; an undercounted interest accrual on a top-up can only
  make the venue revert.
- `a0516f4`'s copy of the router's three quote checks matches `_requireQuoteInBand` and `_requireKeeperQuoteBound`
  exactly, rounding included; the 120 s cap never gates a send, only whether a refusal is counted, and is kept per
  dispatch record across restarts.

## Verification of 0daa142 (Next up 96, the second session's bridge-out fixes) — the cursor owner

The six original proofs, each `git show` from its recorded sha into a worktree at `15d43eb`, are byte-identical to the
repository copies and pass (-3 4/4, -4 3/3, -5 8/8, -6 3/3, -7 2/2, -60 1/1). A bypass hunt then found three ways
around the Send gate and two incomplete readers. Each is proved, so -3, -4 and -5 are Reopened and -17 is new.

- **B1.** `ZecExitStep` sets `answered` on any readable status, so a transfer the bridge already reports
  (KNOWN_DEPOSIT_TX, PROCESSING, SUCCESS) followed by one unreadable read re-opens Send. A terminal status is
  re-polled on a tab refocus.
- **B2.** `runBaseExit` re-checks only the deadline after the sweep, so a 404 latched during it is never consulted.
  The Solana send has the same shape, with a window of one account read.
- **B3.** A page clock set back after the read defeats the skew rule, which is measured once against the wall
  clock. Anchoring on `performance.now()` closes it.
- **B4.** The stored request is checked field by field but without the quote reader's key allow-list, deadline or
  pins.
- **B5.** The entry's twins.

Suggested fixes, as the hunter wrote them:
- latch "the bridge reported a transfer" (any status but PENDING_DEPOSIT) beside `disowned`;
- pass the whole gate into both sends and re-run it right before the transfer;
- apply `ECHO_KEYS`, the deadline echo and the pins to the stored request;
- give the entry reader the same.

## Verification of b34c977 (Next up 96 round two and 88) — the cursor owner, 2026-11-29

The branch was reviewed independently by the cursor owner before it landed (no blocker; the one Low — `requestDeadline`
optional in the record check — was applied as required). On main, every proof passes: `a443e70` (5/5, the agreed
re-issue of B and C plus the type-only `requestDeadline` field in scene C's read), `a8155b8` (13/13, `requestDeadline`
added to ISSUED as agreed), `cae7d6e` 4/4, `b657b01` 3/3 and `bf08310` 8/8 unchanged. RT-20261128-3, -4, -5 and -17
are Closed. Info, not filed: the stored deposit deadline (`quote.deadline`) is not compared with the page's copy; the
page gates on its own copy.

## RT-20261128-1 reopened (2026-11-29) — the cursor owner

`7d88727` closed it on the original proof and a bypass hunt that found nothing; a second session's hunt (3198d1db) the
same day proved two bypasses (`fc399e3`, 0/2 on main): at the attempt cap a gap-pinned record is held undispatched
(its own fill is the only thing that settles it), and `otherInFlight` keeps the emergency rung behind it — the wedge
again. A proven bypass outranks a hunt that found none, so the row is Reopened. The fix (a gap-pinned record keeps
being dispatched past the cap; the last-resort rung is never held behind one) is on `fix/rt-20261128-1-bypass` @
3e9bcae: both bypass proofs 2/2, agent 669/669; it waits for a fresh-eyes review before main.

## Verification of 74acc32, 9165f7d, 21c6135 and 9f402d9 — the second session, 2026-11-29

Every original proof, `git show` from its recorded sha, is byte-identical to the builder's import and passes on
`5fe1501`: `e63876a` 1/1 (with `perps-send-races` and `perps-nonce-gap-fill`, 15/15 agent), `6bc3883` 3/3, `0b679ac`
5/5, `9caef65` 4/4, `8178a78` 4/4, `ee356d0` 4/4 (20/20 web). Each fix was then attacked by a hostile reviewer;
every candidate below was re-run or re-traced by hand. RT-20261128-8, -9, -10 and -11 are Closed; -1 and -2 are
Reopened, each by a proved bypass under the finding's own attacker. This reopens what `7d88727` closed the same
hour (a parallel verification of the same four fixes): its refusals tried a lie that also fakes the position (-2) and
filler gas (-1); neither covers an RPC-chosen expiry height or a gap-pinned record held at its cap, and both bypass
proofs fail on its tree.

- **RT-20261128-1 — Reopened (`21c6135` bypassed).** Local `redteam/RT-20261128-1-bypass` @
  fc399e304cea8c990c031d837cdd7951c1c26851 (`agent/test/redteam-perps-pin-gap-bypass-a.test.ts` and `-b.test.ts`, from
  `agent/`: 0 pass, 2 fail; the original wedge proof passes in the same run). One root: a gap-pinned record that
  reaches its attempt cap is held without being dispatched again — `sendSettled` is false while gap-pinned
  (`agent/src/perps/dispatcher.ts:421`, `!g.gap`), so the cap path in `agent/src/perps/monitor.ts:287-311` `continue`s
  before any dispatch — and only this record's own dispatch fills the gap. `otherInFlight` (`monitor.ts:676-680`) was
  not changed, so the emergency rung waits behind it at 0 attempts: the write-up's second half ("do not let
  `otherInFlight` hold the last-resort rung behind such a record") was not done.
  - **A:** the original scene with one lie of pending = 20 (gap 20 > `MAX_NONCE_GAP_FILL` 8, `dispatcher.ts:352`): the
    counted failures reach the cap; end state repay FAILED under nonce 20 after 3 attempts, emergency FAILED with 0
    attempts, no protect ever sent. Honestly: a node that flushes its mempool while nine or more protects are out.
  - **B:** a gap of 1 whose fillers fail three times ("insufficient funds": the keeper is out of HYPE gas) before gas
    returns: the same hold for good. Any counted result on the gap-pinned path does it (an UNKNOWN valuation, a
    transient REFUSED, the filler error at `dispatcher.ts:363`); before `!g.gap` such a record settled and was
    abandoned at the cap.
  - **Fix direction:** a gap-pinned record at the cap keeps being dispatched (its fill is the only thing that settles
    it), and `otherInFlight` never holds the last-resort rung behind a gap-pinned record.
  - Suspected Lows beside it, not filed: a lagging send-time read under a plain pin now triggers fillers where it used
    to wait (widens the shared-key residual the commit names); a last-resort gap-pinned record behind an RPC that
    accepts and then drops fillers refills up to 8 of them on every attempt (gas).
  - Held: the replay always goes out under the pin and fillers cover only [pending, pin), so a queued original and the
    replay share one nonce (no double); a crash between fillers and the protect resumes on the pin or a smaller gap;
    the `replayGuard` half of the mirror was done (`dispatcher.ts:468`).
- **RT-20261128-2 — Reopened (`74acc32` bypassed).** Local `redteam/RT-20261128-2-bypass` @
  e9231b6e2a53841c587b96567f266a2314274b32 (`web/test/redteam-solana-send-threw-rpc-height.test.ts`, from `web/`:
  1 pass, the control; 1 fail). The hold ends at a `lastValidBlockHeight` the page's RPC chose: `sendStep` takes it
  unchecked from `getLatestBlockhash` (`web/lib/solana/execute.ts:94`) and `settleOpenProgress` compares it with
  `getEpochInfo` from the same connection. The RPC answers a real recent blockhash (valid to height 250) with
  `lastValidBlockHeight` 101, keeps the signed borrow and throws on the broadcast (the adapter's
  `WalletSendTransactionError`, held correctly); one block later every answer is honest, height 102 > 101 clears the
  hold, the honest position at the pinned slot shows no borrow, `decideAfterExpiry` says it did not land, and
  "Continue" hands the wallet a second borrow of 1,831.29 USDC while the first is still valid. With the true height
  the same scene is held. The same root reaches the older `submitted` path (`getSignatureStatuses` null plus an early
  height, no throw needed). The prize is bounded as in the original (a reviewed HF of about 3.26 or more). No page-side
  fix beats this attacker; the write-up's program-side bound (a `borrow` that refuses debt above what the owner
  expects after it) does, or a second, independent RPC for the height and status reads — a bounds check of
  `lastValidBlockHeight − height ≈ 150` stops only the one-lie version. The proof says how a program-side fix
  re-issues it. Held: the RPC cannot plant a refusal (the adapter wraps its error, and a `WalletSendTransactionError`
  never matches on message text); a stale `refused` flag cannot outlive a later failure; every maybe-sent event carries
  a height, so nothing holds for ever. Info: for an unwrapped error whose logs name `FarmAccountMismatch` or
  `FarmUserStateMissing`, the step is held but its text (`solanaErrorPlain`, `execute.ts:110`) says "Nothing moved";
  Wallet Standard adapters always wrap, so not reachable on today's page. The Base twin is RT-20261128-61.
- **RT-20261128-10 and -11 — Closed (`9165f7d`).** The clock is re-read with every position read and once a minute,
  and the click judges the shown and fresh positions both at its own `t`; `priorNoSellOf` is the one reading on both
  pages, and Resize refuses when it changed since the page read. Note, not filed: the open wizard's shown position
  still takes the device clock (`web/app/solana/new/page.tsx:47`, `Date.now()`) while the click compares at chain time;
  a period roll costs one trip back to the review (the page re-reads), but a device clock off by more than the grant's
  remaining life sends every click back to the review until the clock is fixed (liveness only; nothing is signed).
- **RT-20261128-8 and -9 — Closed (`9f402d9`).** The guard's four remaining decided numbers are read and compared
  exactly (`twapWindow` is a `uint32`, decoded as a number, so the `typeof` check cannot shut a correct guard), and
  the re-grant prices through the pinned venue's wiring and market only (`readCbZecPinnedOraclePrice`), which still
  refuses a wrong MORPHO, REGISTRY, LOAN_TOKEN, market id, params or a zero price. No bypass found.

**Fresh-eyes review of `390973e` (b34c977 as landed), for the record.** A second, independent review found no
fail-open in the exit's gate (the clock refuses NaN and ignores ±Infinity; the record check refuses missing, extra or
different fields). Its entry findings are RT-20261128-62. Also noted, not filed: Send can stay disabled up to
`POLL_MAX_MS` (5 min) after the bridge recovers, since the click-time recheck is unreachable while the gate shows
"cannot be read" (liveness, inside a 30-minute minimum window); the Solana exit runs no recheck after its RPC read
(`web/lib/solana/exit.ts:68-74`); `redteam-exit-gate-bypass.test.ts` scenes A and A2 also pass on `0daa142` once
`answered` left the gate call, so the component latch (`stopReason`) is pinned only by source; and the status
endpoint has never been read for an issued address, so an honest server-added key would fail every record closed —
confirm on a live read before either bridge flag goes on.

**RT-20261128-61 and -62 — Closed (`8669139`, verified 2026-11-29 by the filer).** The other second session (b06448)
proved both before fixing them (Next up 101), so both are Low, not Suspected. Its proofs pass on `2584ccb` (6/6, and
37/37 with `redteam-entry`, `exit`, `entry` and `redteam-exit-gate-bypass`); on `8669139^` with the two test files
copied in, 5 fail and the wallet-refusal control passes — the bridge-in scenes fail there by absence, since the
prompt rule was lifted out of the component in the fix itself. Bypasses tried, all refused:
- -61: every throw out of the transfer's `guardedWrite` comes from the wallet call or its receipt wait (its own
  pre-wallet refusals return null), so any non-refusal is marked; `isEvmWalletRefusal` needs code 4001 or
  `UserRejectedRequestError` on the cause chain and never matches message text; nothing resets `maybeSent` while a
  quote is issued (`discard()` is reachable only from inputs disabled once issued); a throw in the sweep (step 1)
  stays unmarked, which is safe (it moves USDC within the holder's own account and wallet, balance-checked).
- -62: the latch is written on every status read the page makes (one poll path) and cleared only by `discard()`,
  which an issued quote reaches only through "Throw this quote away" (a new address); an all-NaN clock refuses.
Residuals as the commit states (a fresh address's first-second 404 latches until discarded; a wallet that reports a
broadcast as a 4001 refusal). Info, not filed: while the prompt is hidden the deposit address itself stays on screen
in full beside the "do not send" note (only the Copy button and the amount line go), so a holder could still copy it
by hand — the note says why not to.

**RT-20261128-2 — Closed (`ec7af65` + `c049e78`, verified 2026-11-29 by the second session).** The program's `borrow`
now takes `max_debt_after_usdc` and refuses `DebtAboveExpected` (6038) when the obligation's debt after the borrow and
the refresh (accrued interest included, rounded up) exceeds it; the page signs debt read at signing + the borrow + a
slack of 0.1 % of the debt with a 1 USDC floor, capped at the borrow minus one unit, so the debt after two of the same
borrow always exceeds the bound. The bypass proof could not pass under a program-side fix (the page may still hand a
second borrow), so it was re-issued with the cursor owner's agreement to the shape a chain-side bound must meet: every
borrow handed to the wallet signs a bound it lands under and that two together exceed. Local
`redteam/RT-20261128-2-bypass` @ 758b777329d5bfdbd23f16bfa43b758be4fcc9b4: scene 1 (the original open) fails on main
before the fix and passes on `ec7af65`; scene 2 (a top-up of a 100,000 USDC loan) failed on `0b65816` — its 0.1 %
slack (100 USDC) admitted a duplicate 9.15 USDC borrow — and passes once `c049e78` capped the slack (the founder's
choice). On `a20a262`: the re-issued proof 3/3, the original `6bc3883` 3/3 (byte-identical), `solana-borrow-bound` and
`solana-open-resume` — 27/27. Checked: the bound's debt is the same fresh read `decideAfterExpiry` judges, so an RPC
that inflates it to widen the bound shows a debt rise the resume refuses; `owed_to_close` is None only with no debt;
the open is the only caller of `ixBorrow`, and the keeper never borrows. The on-chain refusal is the cursor owner's
localnet run (owner-path 13/13), not re-run here. Residuals: a reload drops the page's hold (the chain bound now
covers it); RT-20261128-16 (a lagging node's "not found") is bounded the same way.

## Verification of RT-20261128-1's journal design on main (00ca504, 398e5fe..4a9da23) — the second session, 2026-11-29

Run on main at `37a00bf` (the landed head plus a doc fix), its own `packages/shared` built in the worktree; `npm test
-w @zyo/agent` 844 / 844 (TESTING says 848: the same 94 test files, so re-measure the row rather than read this as a
loss). Every proof was run byte-identical from its recorded sha; the controls ran on `beeb2a7`, the last commit before
the fifth design:

| Proof (sha) | main | control `beeb2a7` |
|---|---|---|
| bypasses A, B, C and the wedge, `redteam/RT-20261128-1-bypass` @ `5fb7606` | 4 / 4 | 0 / 4 — "the account is wedged" |
| C1 (`nonce too low` raises the floor), `redteam/RT-20261128-1-v5-c1` @ `047f5fa` | 2 / 2 | cannot run (`d.init`); on `22ce4f4` the attack failed 0 / 1, its in-file control passed |
| the 16 latest-lie scenes ported to v5 (scratchpad, recorded in the second session's notes) | 16 / 16 | cannot run (`d.init`) |
| the flush under a fee rise, 8 and 128 fillers, `redteam/RT-20261128-1-v51-flush` @ `1568bc9` | 4 / 4 | cannot run; the attack failed 0 / 1 on `8435714`, and the 128-filler attack 0 / 1 on `a619f6a` |
| one lie leaves a hole (F1 seed, F2 fabricated receipt) @ `29542a6`, as re-issued in `redteam-v51-one-lie-hole.test.ts` | 4 / 4 | cannot run; both attacks failed (0 / 2) on `8435714`, both controls passed |
| the test auditor's four CoreWriter-delay probes (P1-P4) | 5 / 5 | — |

The re-issue of `29542a6` changes only its "lie was served" check (the journal can no longer be seeded at 1,000,000,
so the read itself is checked); the original copy fails on main only there (`journal.state()` is null: unseeded, fail
closed). Mutation checks on main, each alone: dropping `consumedLongAgo` from `resolve` (G1) or `inFlightOf` (G2), the
`minedSeen` wait (G3), `inFlightOf`'s mined-protect wait (G4), and the re-arm of a record SUPERSEDED as "was taken by"
(rule 4's converse) each turn exactly their own scene red in `perps-nonce-delay-guards.test.ts` /
`perps-nonce-pool-scenes.test.ts` (22 / 23 each). The send journal (`dispatcher.ts`, `sendJournal.ts`) landed identical
to the reviewed `a706241`; the monitor carries item 110's hot/cold schedule beside it, and the monitor-driven scenes
pass on main. Residuals are the five in RISKS (a fabricated receipt; a fabricated "too low" plus an at-block count, and
on the flush a "too low" alone; a lying estimate; the flush's reach; two processes on one key) and Next up 121's test
gaps. Nothing found; the row is the cursor owner's to close.

Red team reviewed through: `fa1d74fc784148f476727fb8acfa89aab764bfb6`
