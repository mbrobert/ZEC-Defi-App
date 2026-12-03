# Red team — 2026-11-26

Abbreviations: RPC = remote procedure call (the node the browser reads the chain through); LP = liquidity
provision; CCTP = Circle's Cross-Chain Transfer Protocol; HF = health factor.

Commits since the cursor (`8af183a`): `56a69aa` (the red team's own record), `d630285` (a builder claiming
RT-20261124-21), `2cefccf` (the RT-20261124-8 fix) and `16eea61` (MASTER-PLAN follow-ups). The two builder claim
commits change MASTER-PLAN text only. All four were read in full.

## Fix verification — RT-20261124-8 (High)

`2cefccf` (`Fixes: RT-20261124-8`, `Money-path: yes`) pins the router views the web signs over. The build carries
`NEXT_PUBLIC_OILSKIN_REGISTRY`, `_LP_VENUE`, `_SWAP_ADAPTER` and `_LP_VENUE_DIRECT` (an address, or exactly `none`).
`readDeployment` (`web/lib/reads.ts`) refuses when the router's answer differs, including a pinned direct venue
that reads as zero or unreadable. A half-filled set of pins turns writes off (`contractsConfigured`), and the demo
pair is accepted only while no real deployment is configured.

- **The original test, from its recorded commit, passes.** `web/test/redteam-claim-lpvenue.test.ts` at `f5c0fcd`
  is byte-identical to the builder's import and passes 3/3 on `16eea61`, together with the new
  `deployment-pins.test.ts` (9/9 between them).
- **Bypass attempts that failed.** Every callback target the web encodes is now the env-pinned router
  (`wrapPeripheral`, `web/lib/plan.ts:513`, `:667`; the loop arrival, `crosschain.ts:79`) or a pinned LP venue
  (Claim, `plan.ts:737`). Every write path refuses the demo record (`web/lib/execute.ts:152`, `:367`, `:406`,
  `:435`). The one remaining unpinned callback target, `encodePerpArrival`'s venue (`crosschain.ts:182`), has no
  screen that calls it, and is queued as MASTER-PLAN Next up 16.
- **The departures from the record's suggested fix are accepted.** The pins live in build env vars rather than a
  `packages/shared` record (the founder's choice; the same trust root as the factory and router pins, WEB-2). And
  there is no separate assert in `encodeClaimWrite`, because `readDeployment` is the only way to build a signable
  `Deployment`.
- **Residuals the builder queued, not filed again here:** keeper-grant lines carried forward from an RPC read,
  the band's sqrt price and the quote's tokens and decimals as RPC answers, and the perps venue (Next up 13–16).
  The builder skill's grep that missed open findings on 2026-11-24 is queued as item 17, pending the founder.


## Fix verification — RT-20261124-21 (High)

`c5e44f5` (`Fixes: RT-20261124-21`, `Money-path: yes`) sizes the Solana keeper grant from the whole position after
the open (accrued debt plus the borrow, collateral plus the deposit), adds the spend a live grant carries within its
period, re-reads the position at Sign and refuses if it moved, and refuses before any prompt
(`SolanaGrantUnsizedError`) when a returning account's position was not read. `e70a49a` is MASTER-PLAN text.

- **The original test passes.** `web/test/redteam-solana-returning-grant.test.ts` at `f0a1f26` is byte-identical to
  the builder's copy, and passes together with the Solana grant suites (22/22 on `e70a49a`).
- **Residual, not filed again.** The position read and the live grant come from the Solana RPC, so a lying RPC that
  reports no existing debt would size the grant for the new slice again. That is the known unvalidated Solana RPC gap
  (WB-7, RT-20261124-24's class), not this fix. The builder queued a Sign retry that replays the deposit and borrow, and
  a review HF that describes only the new slice (Next up 18–19).

# Fourth hunt (2026-11-26)

Twelve surfaces, three refuters per candidate, as before. Nineteen candidates survived; two were the same bug. Twelve
are proven by a test that fails on `e70a49a`; each was re-run by the reviewer from its recorded commit. Six stay
Suspected (operator keys or procedure). Clean surfaces: grant sizing from inflated reads, the Solana sale economics,
the stolen-keeper residual after `4bd05dd` (its one candidate was refuted), and the Solana web signing path.

**The theme of this hunt:** five perps-keeper fixes (PK-1, PK-3, PK-9, K-7, K-8; AUDIT-2026-11-22) never reached the
Solana keeper, and K-7 never reached Base either. RT-20261124-11..13 found the same for Base. A shared monitor and
dispatcher core, or a checklist of sibling paths in every keeper fix, would stop this class.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261126-12 | High | Closed (7a702e5, verified) | The keeper path honours any `withdrawAmount` (`StrategyRouter.sol:455-478`), and its only bound is `REGISTRY.entryHfFloorWad()` read live (`_withdrawGated`, `:1051-1059`). `setEntryHfFloor` takes effect at once and accepts anything above 1.0 (`CollateralRegistry.sol:313-315`, `:435-436`) · the keeper key plus the registry owner (the deployer's hot key until `acceptOwnership`, then the Safe) · lower the floor to 1e18 + 1, then withdraw every protected account to just above 1.0 in the same block; two basis points of interest later it is liquidatable · the liquidation bonus (about 3.75 % of debt) fleet-wide, from healthy accounts. RISKS says the floor lever "cannot move existing funds" | local `redteam/RT-20261126-12` @ b8afe76837f92c3b36203326edc311e9c8f8261c, `forge test --match-path test/redteam/RedTeamKeeperWithdrawFloor.t.sol` (HF 0.99996 after the withdraw; the repay-only and pinned-floor controls pass) | `7a702e5bb9b0951437221e0256fea90aa6691d94`: the keeper path reverts `KeeperCannotWithdraw` whenever `withdrawAmount != 0`. Once RT-20261126-13 lands, this regression is carried by `test_rt12_atTheLowestAllowedFloor_keeperCannotWithdraw` (RT-13's proof) |
| RT-20261126-1 | Medium | Closed (2ada3b5; verified 2026-12-03 by the triage batch's independent verifier) | PK-1 never reached Solana: the last-resort rung is ABANDONED after `maxDispatchAttempts` transient refusals (`agent/src/solana/monitor.ts:584-587`), including the dispatcher's own "a Base burn is in flight, waiting" (`:542`; `dispatcher.ts:221`) · no attacker: an ordinary crash, an exhausted period budget or congestion · protection gone for the episode; with a crossing, the delivered USDC sits beside a loan that is liquidated | local `redteam/RT-20261126-1` @ b3b0ceb34162a75ce2f055dab2b5e449bc2573b2, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-last-resort.test.ts` (from `agent/`) (2 fail; the derisk control passes) | `2ada3b5` (original proof b3b0ceb 3/3 on main f4812c3 after the founder-approved reserve-fixture setup edit only; derisk control passes; agent 1018/1018; transient-FAILED x6 probe holds) |
| RT-20261126-2 | Medium | Closed (2ada3b5; verified 2026-12-03 by the triage batch's independent verifier) | PK-3 never reached Solana: a `keeper_protect` refused at chain time as `RungNotCrossed` becomes SUPERSEDED (`dispatcher.ts:291`) and its rung stays latched (`monitor.ts:438` re-arms only after CONFIRMED) · no attacker · HF falls to 0.98 and the keeper sends nothing more | local `redteam/RT-20261126-2` @ 67542cfbcca1689ec69c3182d615d4ed76e325fc, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-superseded-latch.test.ts` (from `agent/`) (1 fail; 2 controls pass) | `2ada3b5` (original proof 67542cf 3/3 on main f4812c3 after the founder-approved reserve-fixture setup edit only; both controls pass; resume-path, disarm-read and repeated-RungNotCrossed probes hold) |
| RT-20261126-6 | Medium | Open | A lying Solana RPC alone makes the honest keepers close the user's Base LP and burn it home: the bridge route is decided on that RPC's simulated obligation (`agent/src/solana/dispatcher.ts:189-233`, `reader.ts:127-160`), and nothing on either chain checks the rung before the irreversible Base burn. Latent until `KeeperBaseBurner` is wired · a malicious Solana RPC provider · a forced exit of the whole LP, the swap band and Circle's fee lost, the USDC left idle or undelivered | local `redteam/RT-20261126-6` @ 4bc05cfd9ddceaf6cf00b29d1b8c6443a9ca2c67, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-rpc-forced-burn.test.ts` (from `agent/`) (1 fail; 2 controls pass) | — |
| RT-20261126-7 | Medium | Closed (867f2f2, dc44945; verified 2026-12-03 by the triage batch's independent verifier) | After the open is sent, a failed receipt read escapes `runOpen` (`web/lib/execute.ts:108-110`, `:262-264`), and "Try again from where it stopped" restarts the whole flow, signing a second Permit2 permit and a second open (`SignStep.tsx:163-177`). The grant step was already guarded against this (`:271-289`) · no attacker: a rate-limited or slow public RPC · an unwanted second leveraged position of the same size | local `redteam/RT-20261126-7` @ 7198d420c455a863a1553178efec3972ede1f488, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-open-retry-double.test.ts` (from `web/`) (open sent 2 times) | `867f2f2`, `dc44945`: the original proof `7198d420` passes 2/2 unchanged on main f4812c3 (the imported copy is byte-identical), the control passes, web 799/799; timeout and existing-account probes hold. The reload re-offering Start is tracked as Next up 152. A lost wallet reply with no hash (still 2 opens) is a separate mechanism to file. |
| RT-20261126-9 | Medium | Closed (012efa7; verified 2026-12-03 by the triage batch's independent verifier) | K-7 never reached Base or Solana: the keepers read a grant only inside a dispatch (`keeperDispatcher.ts:555-587`, `solana/dispatcher.ts:198-202`), so a lapsed, revoked or wrong-keeper grant is found at the repay rung, and the 7-day expiry warning `web/lib/keeper.ts:53-58` promises arrives only during a dispatch · no attacker · protection silently gone before the user is told | local `redteam/RT-20261126-9` @ 53d79a7578a6d6ab0f8ee141335d6e4e24461434, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-grant-standing-check.test.ts` (from `agent/`) (3 fail) | `012efa7` (original proof 53d79a75 passes 4/4 on main f4812c3 and fails 3/4 on 012efa7^; only setup values the founder allowed were changed; agent 1018/1018; residual: the cross-chain Base `closeLpAndBurn` grant has no standing check, which belongs in the backlog before stage 3) |
| RT-20261126-10 | Medium | Closed (adf5262, 59342a5, f39fe4f, b3e01c5, c317eb9; verified 2026-12-03 by the triage batch's independent verifier) | The perps resume pass never rotates (`agent/src/perps/monitor.ts:263-265`): ten last-resort records that retry forever take every slot, and a victim's confirm and retry never run · an outsider holding Sybil perps accounts in distress · the victim's emergency is never retried or confirmed | local `redteam/RT-20261126-10` @ 601819052718ce6e91aee8d28e24b542e081c772, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-perps-resume-rotation.test.ts` (from `agent/`) (2 fail; the 9-Sybil control passes) | `adf5262` (+ `59342a5` resumeSlice, 145's `f39fe4f`/`b3e01c5`/`c317eb9`): the original proof 601819052 passes 3/3 unchanged on main f4812c3, the control passes, agent 1018/1018; the worst-case Sybil delay is now ceil(L/budget) ticks (simulated), and no bypass was found. |
| RT-20261126-11 | Medium | Closed (59342a5, f39fe4f, b3e01c5, c317eb9; verified 2026-12-03 by the triage batch's independent verifier) | The Base (and Solana) resume window slides by one per tick (`agent/src/monitors/healthMonitor.ts:323-334`), so cheap Sybil last-resort records push a victim's retry out by L − 25 ticks, and each Sybil raises a critical escalation on every resume (`:347-360`) · an outsider with Sybil accounts · the victim's emergency never retried in 10 ticks with 100 Sybils; 207 critical alerts | local `redteam/RT-20261126-11` @ b1eefb4ea4dfe32d16b60004c26a6c68fd860d5b, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-resume-rotation.test.ts` (from `agent/`) (2 fail; the 10-Sybil control passes) | `59342a5` (+ 145's `f39fe4f`/`b3e01c5`/`c317eb9`): original proof b1eefb4e on main f4812c3 has its retry and escalation assertions green and its control passing; its only red is the founder-changed exact-count assertion (victim CONFIRMED ×3 through correct re-fires, none held), and the imported copy passes. Agent 1018/1018, no bypass found. |
| RT-20261126-3 | Low | Closed (3467117, 3d7e10f; verified 2026-12-03 by the triage batch's independent verifier) | K-8 on Solana: one observe-only tick turns every in-flight `keeper_protect` and every open crossing into a permanent refusal ("nothing was ever sent", `dispatcher.ts:646`, `:649`), which the keeper then ABANDONS (`monitor.ts:566-569`) · an operator restart without the key · an in-flight rescue abandoned, burned USDC left undelivered (recoverable by hand) | local `redteam/RT-20261126-3` @ 7df27825294f71065137d61a5c1d360b49d65b43, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-observe-restart.test.ts` (from `agent/`) (2 fail) | `3467117`, `3d7e10f` (original proof 7df2782 3/3 on main f4812c3 after the founder-approved reserve-fixture setup edit only; the lookup-table entry probe holds; the keyless-first-crossing and interrupted-PENDING latch is Next up 147) |
| RT-20261126-4 | Low | Closed (3120924, verified 2026-11-27) | A keeper sale whose confirmation is first seen on a later tick is never collected (`dispatcher.ts:310`, `:570-576`), and the next sale's `approve` overwrites the delegation (`keeper_protect.rs:302-313`) · no attacker · keeper capital spent for nothing; the fix to RT-20261124-19 closes it too | local `redteam/RT-20261126-4` @ bb104392307c1615f97846cd2770f30683d3333a, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-uncollected-sale.test.ts` (from `agent/`) (1 fail) | 3120924: the collect step and the approve are gone (the ZEC is paid inside keeper_protect), so no sale is left to collect on any tick. The original test (bb10439) asserts the removed step and is retired, not imported |
| RT-20261126-5 | Low | Closed (3467117; verified 2026-12-03 by the triage batch's independent verifier) | PK-9 never reached Solana: `rungRefires` is never reset when an episode ends (`monitor.ts:353-354`; perps resets it at `perps/monitor.ts:377-379`), so lifetime refires run out and a later episode's rung stays latched · no attacker | local `redteam/RT-20261126-5` @ edecb4999265473fcc4308bdb144d08fe28e91d7, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-refire-lifetime.test.ts` (from `agent/`) (1 fail) | `3467117` (original proof edecb49 2/2 on main f4812c3 after the founder-approved reserve-fixture setup edit only; Base and perps twins already reset per episode) |
| RT-20261126-8 | Low | Closed (6ce746c, verified 2026-11-28) | The Door 1 quote reader (`web/lib/exit.ts:88-97`, `:114-118`) accepts an expired quote, a zero, negative or non-numeric ZEC amount and a fee larger than the input; the entry reader refuses all of these. Latent: the exit is switched off and its proxy is unbuilt · a hostile or buggy quote service | local `redteam/RT-20261126-8` @ c6b5c7080ee333073da3ab32751a95cde4f5f6f8, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-door1-quote-reader.test.ts` (from `web/`) (7 fail) | `6ce746c` (the reader that replaced it; classes re-checked on every origin, see AUDIT-2026-11-28) |
| RT-20261126-13 | Low | Closed (87bb1b2, verified 2026-11-29) | The registry accepts an entry floor below 1.10 (`CollateralRegistry.sol:435-436`), although `packages/shared/src/health.ts:44-49` says a floor must sit at or above `MIN_LADDER_ENTRY_HF`; the wizard re-scales silently (`web/lib/wizard.ts:206-229`) · the registry owner · users enter under the keeper's least derivable ladder | local `redteam/RT-20261126-13` @ 82bd0867a885edcfb715fd4fc9695798c5ceb935, `forge test --match-path test/redteam/RedTeamFloorLowerBound.t.sol` (1 fail; the 1.10 control and the RT-12 carry-over pass) | `87bb1b2` (`82bd086` 3/3 unchanged; `_setEntryHfFloor` is the only writer, used by the setter and the constructor. Item 89, lowering the floor, must move this 1.10 bound and shared's MIN_LADDER_ENTRY_HF together) |
| RT-20261126-14 | Suspected | Closed (e66a712, 39f2be5; verified 2026-12-03 by the triage batch's independent verifier) | Rotating the Base keeper key leaves every grant to the old key live; the web reads `grantOf` for the current keeper only (`web/lib/hooks.ts:154`, `:200-214`) and tells the user they have no permission (`keeper.ts:134-142`) · whoever holds the retired key · a live, invisible keeper grant | none (operator procedure) | `e66a712`, `39f2be5` (no exploit proof, operator-procedure row; new retired-keeper-grants.test.ts is 0/3 on e66a712^ and 3/3 on main; web 868/868, tsc clean; epoch, unread, empty-panel and parser bypasses checked and none hold; works only while the operator keeps NEXT_PUBLIC_OILSKIN_RETIRED_KEEPERS current; closeLpAndBurn/perps grants to a retired key are a separate follow-up) |
| RT-20261126-15 | Suspected | Open | The keeper trusts a store record's `disarmHf`, action and attempts (`keeperStore.ts:450-470`), so a well-formed store edit makes the honest keeper unwind healthy accounts, worse than the documented "suppression" | none (host compromise) | — |
| RT-20261126-16 | Suspected | Closed (fc27b50; verified 2026-12-03 by the triage batch's independent verifier) | `solana/scripts/authority.mjs` never proves `--expect` is a Squads vault: any funded system account passes, and DONE is reported before the check runs (`:76-85`, `:114-118`) · a mistaken or poisoned hand-over · the program's upgrade authority left on a hot key | none (procedure) | `fc27b50` (vault derived under SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf (re-read on mainnet-beta, immutable); solana 29/29; residual: PENDING output prints counts, not member keys (doc says it prints members)) |
| RT-20261126-17 | Suspected | Closed (4cad200; verified 2026-12-03 by the triage batch's independent verifier) | The cross-chain lookup table keeps the deployer as its authority forever (`docs/SOLANA-DEPLOY.md:63`, `lookup-table.mjs:95-97`, `:145`), and the keeper never checks deactivation · whoever holds the deployer key · every cross-chain transaction silently killed | none (procedure) | `4cad200` (--verify exit 0 only when complete and frozen; lookup-table.test 9/9 (fails on 4cad200^); solana 29/29; residuals: keeper does not check frozen at runtime, stale 'extend the table' copy in dispatcher.ts) |
| RT-20261126-18 | Suspected | Open | The upgrade procedure lets any funded key write the buffer, with no step tying its bytes to the reviewed commit before Squads signers approve, and no Squads time lock required (`docs/SOLANA-DEPLOY.md:24-26`, `:129-133`) · a poisoned build or buffer writer · a malicious program upgrade | none (procedure) | — |

## RT-20261126-12 — a keeper key and the floor lever withdraw to the edge (High)

**Attacker.** Two keys: the Base keeper key and the registry owner. Until `acceptOwnership` completes, the registry
owner is the deployer's hot EOA (Ownable2Step leaves `owner()` unchanged), which makes the pair realistic in the
hand-over window; after it, the Safe at its threshold.

**Steps.** (1) The owner calls `setEntryHfFloor(1e18 + 1)`; it takes effect at once. (2) In the same block the
keeper sends `execAsKeeper([router.unwind({collateralAsset, positionIds: [], repayAmount: 0, withdrawAmount: W})])`
for each protected account, W sized to land the venue's HF just above 1.0. Aave's `withdraw` is not a token operation,
so no grant budget is charged, and `_withdrawGated` accepts any HF at or above the lowered floor. (3) Two basis points
of interest, or a tick of price, later, each account is liquidatable, and the attacker liquidates it for the bonus.

**Prize.** About 3.75 % of every protected account's debt, fleet-wide. Without the lever the same keeper key needs a
~20 % market fall (G-MED-1); with it, two basis points of interest.

**Smallest fix accepted.** Refuse `withdrawAmount != 0` on the keeper path (the keeper's planner never withdraws:
`agent/src/dispatch/policy.ts` sends 0), and give the floor a lower bound (`MIN_LADDER_ENTRY_HF`, closing
RT-20261126-13 too). **Fix or bypass:** the test's controls must stay green (a keeper repay-only unwind still works,
and the pinned floor still refuses an edge withdraw); check `closeLpAndBurn` and any other keeper-reachable path that
withdraws collateral.

## RT-20261126-7 — Try again opens twice (Medium)

**Fix:** once the open's hash has been reported as submitted, never return to the start of the flow. Catch the
receipt failure inside `runOpen`'s open branch and say "Your open was sent (tx …) but its result could not be read.
Do not sign again; check Positions." Resume from the receipt, not from the Permit2 step.

## RT-20261126-1, -2, -5, -3, -9 — the perps fixes, port them

Port, in this order: PK-1 (never ABANDON the last resort; a wait is not an attempt), PK-3 (`supersededByWorld`
re-arms a rung the world refused), PK-9 (`patch.rungRefires = {}` at episode end, in both `SolanaMonitor` and
`HealthMonitor`), K-7 (a standing grant check every `grantCheckEveryS`, with the expiry warning, on Base and Solana),
and K-8 (an observe-only process leaves SENT records and crossings alone). Each has its perps twin in
`agent/src/perps/` to copy.

## RT-20261126-10 and -11 — make the resume pass least-recently-tried

Sort resume candidates by when they were last tried, not by insertion order (perps) or a stride-1 rotation (Base and
Solana). Put SENT confirms and accounts not yet tried this episode ahead of last-resort retries already at the cap,
and do not spend the shared budget, or a critical escalation, on a last resort the keeper cannot act on.


## Fix verification — RT-20261126-12 (High), and RT-20261126-13 proven

`7a702e5` (`Fixes: RT-20261126-12`, `Money-path: yes`) makes `StrategyRouter.unwind` revert `KeeperCannotWithdraw`
on the keeper path whenever `withdrawAmount != 0`. The check sits inside the withdraw branch, so the whole call
reverts and nothing the withdraw did survives. `closeLpAndBurn` takes no withdraw amount, and a keeper grant aimed
straight at a venue is never issued by the product (MASTER-PLAN Next up 22).

- **The original test passes.** `RedTeamKeeperWithdrawFloor.t.sol` at `b8afe76` passes 3/3 on main, both controls
  green. The builder's import differs only in its import path.
- **The builder edited an older red-team test** (`RedTeamKeeper.t.sol`,
  `test_keeper_fullUnwind_paysOnlyTheAccount_andCannotRewriteTheLadder`), whose keeper withdrew all collateral.
  The edit keeps what the test guards: the keeper's full repay pays only the account, and the keeper cannot move
  its own ladder. It now also asserts the withdraw is refused by name. Accepted; the suite is 19/19.
- **RT-20261126-13 is now proven** (Low), with a test that fits the bound. The registry accepts any floor above
  1.0, under `MIN_LADDER_ENTRY_HF` = 1.10. **For the builder:** RT-12's original test lowers the floor to 1e18 + 1
  in its setup, so once a 1.10 bound lands that setup reverts. That revert is the attack failing (the lever itself
  is refused), not a regression. From then on the RT-12 regression is
  `test_rt12_atTheLowestAllowedFloor_keeperCannotWithdraw` in RT-13's proof file (at the lowest floor the bound
  allows, the keeper still cannot withdraw). Bring that file in by its recorded sha `82bd086`, and the RT-12 import
  may then be retired.
- **Other commits read:** `589c962` (the devnet pre-flight) changes docs only; `docs/SOLANA-DEPLOY.md` still has no
  lookup-table freeze and no Squads vault derivation, so RT-20261126-16 and -17 stand. `a78dece` is a second
  red-team session's RT-20261124-27 proof (Suspected to High, on the founder's instruction); its branch
  `redteam/RT-20261124-27` @ `90573e5` is local, with one file. The rest are MASTER-PLAN claims and notes.

# Fifth hunt (2026-11-26)

Twelve deeper surfaces were attacked against `8571f62` (account budgets, router opens, the ladder, the CCTP
fee, Solana's upstream prices, perps, wizard state, the deploy script, agent config, the Solana program,
cross-chain failure, reentrancy), each candidate judged by three refuters (code path, threat model,
reproducibility); two surfaces (account budgets, reentrancy) produced nothing. The proofs were re-run by the
reviewer on `5cb404c`. LT = liquidation threshold; TWAP = time-weighted average price; PDA = program-derived
address; IOC = immediate-or-cancel.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261126-19 | Medium | Open | One entry health factor per account, written from one venue. `_supplyAndBorrow` (`StrategyRouter.sol:791-794`) records the ENTRY venue's HF, and `_rerecordEntryHf` (`:520-525`) records the worst HF over the unwound asset's venues only, writing 0 when they hold no debt; the keeper derives ONE ladder from that record and runs it on the account's WORST venue (`agent/src/engine/venueValuation.ts`, `healthMonitor.ts` `resolveLadder`). No attacker: the owner's own second open on another venue (production: cbBTC/WETH on Aave, cbZEC on the guarded Morpho venue). Tighter: cbBTC at 1.40, then a cbZEC open at ≈2.58 records 2.58; the keeper's capped 2.00 ladder (repay 1.64, de-risk 1.36) acts on the 1.40 book within a tick. Looser: closing the cbZEC book in full writes 0 while the Aave book still owes, and the keeper falls back to the floor's ladder. Prize: forced de-leveraging (realised loss, swap cost) of a position at the HF its owner chose, or the owner's chosen protection silently loosened. | local `redteam/RT-20261126-19` @ 220b4233331dd6b83e69a734419e5b29d7f6025b, `forge test --match-path test/redteam/RedTeamEntryHfCrossVenue.t.sol` (2 fail: record 2.58e18 > worst book 1.40e18; record 0 while Aave owes) | — |
| RT-20261126-20 | Medium | Open | A 1-unit USDC donation switches off a paired Solana loan's cross-chain protection. With idle USDC of 1 and no LP, `planBurn` emits an idle-only `closeLpAndBurn` with `maxFee = feeFor(1)` (`agent/src/dispatch/policy.ts:346`, `:376`), the router refuses it (`StrategyRouter.sol:659-661`, `MaxFeeNotBelowAmount` / `MaxFeeTooLarge` under about 200 units), the simulation revert is classed FAILED rather than REFUSED (`keeperDispatcher.ts:806-816`), and the Solana dispatcher falls back to the reserve and the keeper-funded sale only on REFUSED (`agent/src/solana/dispatcher.ts:234`). Attacker: anyone with a Base wallet; cost one transfer. Every de-risk and emergency rung then fails each tick until abandoned (RT-20261126-1), while nothing was sent. Latent: nothing constructs `KeeperBaseBurner` yet (as RT-20261126-6). Prize: the position is left to liquidation. Dust left by an ordinary close does the same with no attacker. | local `redteam/RT-20261126-20` @ f7ce81653daa76c6219b6c1ca57af462bf74e036, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-cctp-fee-dust.test.ts` (2 controls pass, 2 fail) | — |
| RT-20261126-21 | Medium | Closed (6bb7156, eab5cd6; verified 2026-12-03 by the triage batch's independent verifier) | The keeper's plain repay is refused on a TWAP-only price-status failure. `keeper_protect.rs:185-188` requires all six klend price-status bits for every rung, before the `sell_zec > 0` branch, so a repay that prices nothing and spends only the account's own idle USDC is refused `PriceNotChecked`; the off-chain valuation returns UNKNOWN on the same bits (`agent/src/solana/valuation.ts`, S2). Trigger: the market (spot more than the reserve's TWAP divergence under its TWAP, entry 429 built over Chainlink alone, VERIFIED-SOLANA-FACTS) or one stalled TWAP source while spot stays fresh. Proven on localnet: in that state the owner's klend repay goes through and the reserve shows TWAP_CHECKED clear with the price loaded, fresh and usable; the keeper's repay-only rung is refused. Proven later the same day (sixth hunt): in the same state a stranger's klend liquidation goes through, so the refusal is not symmetric. Prize to liquidators: their bonus on positions whose funded reserve and live grant exist to stop it. `docs/RISKS.md` covers a halted price, not this. | local `redteam/RT-20261126-21` @ 6cfb2de2b3a63bc8c82fbeb79715910d2fb77d1f, keyless localnet (`MARKET_OWNER_FIXTURE=1`), `tests/redteam-twap.spec.ts` (2 controls pass, including the liquidation; 1 fail: `PriceNotChecked`) | `6bb7156` + `eab5cd6` (the original proof 6cfb2de2 passes 3/3 on main f4812c3 after setup edits only: borrow's max_debt_after argument, the keeperZec account, and re-deriving the ladder after the control's D9 re-record with spot moved again, TWAP untouched; the liquidation control holds; a sale in the lagging-TWAP and below-heuristic-floor states is still refused PriceNotChecked on localnet; agent 1018, program unit 44) |
| RT-20261126-22 | Low | Closed (fe1ba32; verified 2026-12-03 by the triage batch's independent verifier) | The perps venue decodes `onlyIsolated` and `isIsolated` and ignores both (`HyperliquidPerpVenue.sol:588-589` `_live` checks szDecimals and maxLeverage only; `_short` `:604-611` never reads `pos.isIsolated`), while the keeper refuses both by name (`agent/src/perps/valuation.ts` P1, P4) and the design rests on cross margin only. Trigger: Hyperliquid marks ZEC isolated-only. `open` then sends a short and records a cross-margin distance (~50 %) for a position liquidated on a move of about one leverage step, and `health` prices an isolated position as cross. Prize: a position the keeper will not protect, opened by the product's own button. | local `redteam/RT-20261126-22` @ ccc8337824f0bb74aa94a397d8c101fe565791e9, `forge test --match-path test/redteam/RedTeamPerpIsolated.t.sol` (1 control pass, 2 fail) | `fe1ba32` (original proof ccc8337 3/3 unchanged on main bc51f90; contracts 813/0/21; residuals tracked as Next up 154 and 155) |
| RT-20261126-23 | Low | Closed (07e8a83, bc51f90; verified 2026-12-03 by the triage batch's independent verifier) | Nothing ties the HF the user is shown to the HF the open lands at. The web sizes a fixed USDC borrow from the browser RPC's Aave price and LT (`web/lib/reads.ts:295-310`, `web/lib/math.ts:101-102`), `runOpen` re-reads neither, and `OpenParams` / `BorrowOnlyParams` carry no minimum HF (`StrategyRouter.sol:101-125`): the chain checks only the registry floor. A lying RPC 24 % high on cbBTC opens a "Sheltered 1.55" position at 1.25 (liquidation after a 20 % fall, not the 35.5 % shown) and skips the below-Sheltered acknowledgement; with an honest RPC, a 10 % fall between Review and signing lands a 1.55 choice at 1.395. Bounded by the floor, so Low. | local `redteam/RT-20261126-23` @ 1babcb5ec8d88cf976dd46b38ad66549cfb2bd49, `cd web && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-wizard-landed-hf.test.ts` (1 control pass, 2 fail) | `07e8a83`, `bc51f90` (original proof 1babcb5e 3/3 unchanged on main; open-min-hf 2/2; EntryMinHealthFactor 6/6 and its review test fails on bc51f90^; web 873/873; residual: a same-book top-up is held only to the book's HF before the open, as stated in RISKS) |
| RT-20261126-24 | Suspected | Closed (2c89501, 81aa214, 60da283; verified 2026-12-03 by the triage batch's independent verifier) | The mainnet deploy guard asks the env-named contracts to describe themselves. On chain 8453 `Deploy.s.sol` `configFromEnv` reads the Aave provider, CCTP messenger, engine, Permit2, USDC and Morpho through `envOr`, and `guard()` (`:345-440`) checks code exists and then compares only what those contracts report (`getPool()`, `localMessageTransmitter()`), never the addresses against `BaseAddresses`. A poisoned deploy env (operator class) points the Aave venue at an impostor provider that later `flip`s to a pool that pulls user collateral, or the router at an impostor messenger that pulls burned USDC. To prove: a forge test of `guard()` with an `ImpostorProvider` (getters returning the real constants) expecting a revert. To kill: pin every dependency to `BaseAddresses` on 8453. | — (operator/deploy-env class: written up, not demonstrated) | `2c89501` `81aa214` `60da283` (impostor-provider recipe test passes; Deploy.t.sol 39/39 on main ff61b82; SwapRouter re-read (codesize 9908, factory matches)) |
| RT-20261126-25 | Suspected | Closed (8f82655; verified 2026-12-03 by the triage batch's independent verifier) | K-6 never reached Base: the Base keeper never checks that `ACCOUNT_FACTORY_ADDRESS` has code (`agent/src/config.ts:284-285` shape only; `keeper.ts:206`, `:213-221`), while the perps keeper does. A wrong address makes discovery return no accounts every tick with a healthy heartbeat; every account goes unwatched to liquidation, and fixing the address later trips K-5's store identity. Operator-config class. To prove: `runKeeper` with a codeless factory expecting a `ConfigError` naming the variable. | — (operator class) | `8f82655` (no proof branch, Suspected; the row's own proof shape agent/test/base-factory-code.test.ts fails 1/2 without the fix and passes 2/2 on main cd1c13f; agent suite 1053/1053; parity with perps K-6; a non-factory address that has code is a residual shared with K-6, not a bypass) |
| RT-20261126-26 | Low | Closed (64ecf58; verified 2026-12-03 by the triage batch's independent verifier) | Every obligation klend closes refunds its rent into the Account PDA, and no instruction takes lamports out (`kamino.rs` init_obligation with the owner's wallet as fee payer; `ix_withdraw_v2` lists the PDA writable; no handler debits the `UserAccount` PDA, no `close_account`). Each close-and-reopen strands one obligation's rent, 24,165,120 lamports (≈0.024 SOL), and the wallet pays it again on reopen. Measured on localnet: the PDA grows by exactly that per cycle. Prize: none to an attacker; the user's SOL, unreachable until a program upgrade adds a sweep. | local `redteam/RT-20261126-26` @ 59ccc0a44d4ab32707458e1ca5b8cc9493db18b6, keyless localnet, `tests/redteam-rent-sink.spec.ts` (fails: PDA 26,127,840 after one cycle vs 1,962,720) | `64ecf58` (original proof 59ccc0a4 1/1 on main d88905a with the approved borrow call-shape edit only, PDA held at 1,962,720 across two cycles; fails 0/1 on a 64ecf58^ build at 26,127,840/50,292,960; withdraw-all, donation-then-deposit and closed-obligation close_position paths also sweep; cargo 50/50, solana 22/22, web IDL 6/6) |
| RT-20261126-27 | Medium | Closed (886f0db; verified 2026-12-03 by the triage batch's independent verifier) | A cross-chain burn that closes LP in two pools sends two CCTP messages in one transaction, and the keeper can never confirm, attest or deliver either. `planBurn` emits one `closeLpAndBurn` per pool, each with `burnAmount = max`, in one `execAsKeeper` (`policy.ts:346-376`); `summarizeBurns` adds the amounts but keeps only the LAST `MessageSent` (`keeperDispatcher.ts:407`), so `confirmBurn` fails "no MessageSent carrying this burn's amount" for ever and the crossing sticks at `burn-sent`. No attacker is needed (an account with LP in both venues), though an outsider can force it by minting a USDC-only position in the second pool with the victim's account as recipient (as RT-20261124-23). Prize: the burned USDC sits in transit with the keeper unable to finish it, the emergency rung latched, and a runbook row that points at a disagreement that does not exist. | local `redteam/RT-20261126-27` @ 52ab38778d4559a0c77ad9698767e825de72010c, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-crosschain-two-messages.test.ts` (1 control pass, 1 fail) | `886f0db` (one pool per burn transaction; original proof 52ab3877 passes on main with only `factory: FACTORY` added, failed on the parent) |
| RT-20261126-28 | Medium | Closed (388100f, c9365a6, 886f0db; verified 2026-12-03 by the triage batch's independent verifier) | A Base burn that was mined and reverted stays "in flight" for ever. `confirmBurn` answers a reverted receipt with a non-permanent FAILED (`keeperDispatcher.ts:913`); `advanceBridge` at `burn-sent` passes it through without clearing the stage (`agent/src/solana/dispatcher.ts:395`), and FAILED is live in the store, so the record is never terminal. Every later rung on the account is REFUSED for 30 minutes as "a Base burn is in flight" (the RT-20261126-1 abandonment path for the last resort), then routed to Solana only for the life of the store: the Base LP is never closed and burned home again, and the dead record takes a resume slot every tick. No attacker needed beyond a revert (a price move or an MEV push). The escalation says the burned USDC is undelivered, which is false: nothing left Base. | local `redteam/RT-20261126-28` @ 9a22326cfb51cf9eb34625f95c0e5f20f68cff15, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-crosschain-reverted-burn.test.ts` (1 control pass, 1 fail) | `388100f`, `c9365a6`, `886f0db` (a burn reverted in a safe block is permanent and closes the crossing; original proof 9a22326c passes with setup-only edits. Residuals: a 'not delivered yet' line at the attempt cap while the revert's block is not yet safe; an unproven dropped burn waits until the keeper's nonce moves) |
| RT-20261126-29 | Suspected | Open | An attestation once stored is reused for ever. At stage `attested` (`agent/src/solana/dispatcher.ts:432-436`) the keeper re-sends the stored message and signatures every tick; a failed delivery simulation returns plain FAILED (around `:524`, where only a used nonce counts as success) and never asks Circle again, and the runbook does not name Circle's re-attest. Circle's V2 burn body carries an `expirationBlock`; if the destination refuses a message past it, a delivery delayed past that point can never finish through the keeper. To prove: the expiry rule on Solana's TokenMessengerMinterV2, read from Circle's source and recorded in VERIFIED-SOLANA-FACTS; the keeper half is provable with the bridge-stages rig. | — | — |
| RT-20261126-30 | Low | Open | A cross-chain rung that kept a leg does not say so (33c1281). `closeLpAndBurn` goes through `_closeAndSettle`, so the new keeper-path catch (`StrategyRouter.sol:893-903`) keeps an unsellable leg there too and emits `KeeperLegKept`; but `summarizeBurns` (`keeperDispatcher.ts:407`) never reads that event. A burn that kept the cbZEC leg confirms with a note naming only the USDC burned, and a close that paid no USDC (`BurnedToSolana(0)`) fails with the generic "not a burn", while the unwind path's `repaidNothingError` names the leg. No attacker: a thin pool or a crash. Prize: none taken; the owner is not told that most of the position sits unsold in the Base account and that Solana's repay was smaller than planned (RISKS §10 says the owner is told once). | local `redteam/RT-20261126-30` @ 9b003407427338822b20564dbebbb80f36dc9bef, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-burn-kept-leg.test.ts` (1 control pass, 2 fail) | — |
| RT-20261126-31 | Low | Closed (1b1a70b, f8fc974; verified 2026-12-03 by the triage batch's independent verifier) | The cbZEC feed-age override the code tells operators to set is ignored (2316a68). The comment on `FEED_AGE_FLOORS_S` in `agent/src/keeper.ts` names `PRICE_MAX_AGE_S_CBZEC`; `readPriceMaxAgeOverrides` (`agent/src/config.ts`) keeps the suffix's case and stores it as `CBZEC`, and `buildFeedPolicies` (`agent/src/engine/feeds.ts`) looks up the exact symbol `cbZEC`, so the 90,000 s floor stays in force with no warning beyond the startup row's source `floor` (`PRICE_MAX_AGE_S_cbZEC` works). An operator tightening the bound during a suspected ZEC/USD stall, or widening it through a quiet stretch, believes it applied when it did not. Operator ergonomics, no outside party, so Low. | local `redteam/RT-20261126-31` @ 84718ce02b5251d3e0dedd11ec0ea9bd44178215, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-cbzec-override-env-name.test.ts` (2 controls pass, 1 fail) | `1b1a70b` `f8fc974` (original 84718ce 3/3 byte-identical on main 60da283; bypass 911335f 2/2; agent 1144/1144; residual: a misspelled prefix is ignored like any unknown env key) |

## RT-20261126-19 — one entry record for an account with two books (Medium)

**Attacker:** none; the owner's ordinary second open on a different venue, which production's registry makes
the normal case once cbZEC is switched on (cbBTC and WETH on Aave, cbZEC on the guarded Morpho venue).
**Steps:** open cbBTC on Aave at 1.40; open cbZEC on its own Morpho venue at about 2.6. The router records 2.58
(the entry venue's own HF); the keeper derives the 2.00-capped ladder and judges it against the account's worst
venue, 1.40, so repay and de-risk fire against a position its owner placed deliberately. Or: open cbBTC at 1.55,
open cbZEC, close the cbZEC book in full; the re-record over cbZEC's venues sees no debt and writes 0, and the
keeper runs the floor's ladder on the Aave book that still owes everything. **Smallest fix accepted:** every write
of `entryHfWad` (both open paths and the owner re-record) takes the worst HF across every venue the account owes
on (as `_worstHealthFactor` already does for one asset's venues), and the re-record clears the record only when no
venue at all holds debt. Per-venue records with a per-venue ladder in the keeper would also do. **Fix vs
bypass:** both tests must pass, and the variant where one asset switches venue (`proposeVenue`/`acceptVenue`, the
previous venue still owing) must too; a fix only in the keeper is a bypass while the record stays wrong on chain.

## RT-20261126-21 — a lagging TWAP shuts out the keeper's repay (Medium)

**Attacker:** none; a fast fall that opens a gap of more than the reserve's TWAP divergence, or one stalled TWAP
source (Scope entry 429 is built over Chainlink alone) while Pyth keeps spot fresh. **Steps:** on localnet, set
only the spot entry to the price for an HF between the repay and de-risk rungs, leaving the TWAP at entry. The
owner's own `repay` goes through; the reserve's price status then reads loaded, fresh and usable with
TWAP_CHECKED clear; the keeper's `keeper_protect(repay, idle USDC, sell 0)` is refused `PriceNotChecked`.
**Liquidation (proven in the sixth hunt):** in the same state a stranger's klend liquidation goes through and takes
ZEC; the keeper's refusal is not symmetric. **Smallest fix accepted:** a rung that sells nothing
(`sell_zec == 0`) requires only the bits klend's own repay and liquidation need, and the off-chain valuation (S2)
lets a repay-only verdict through on the same bits; a sale keeps all six. **Fix vs bypass:** the spec must pass,
and a sale in the same state must still be refused.

## RT-20261126-20, -27 and -28 — the cross-chain rung's three dead ends (Medium)

All three end with a paired Solana loan whose Base half can no longer protect it, and none needs a key.
**-20:** one unit of donated USDC makes the burn's own fee bound revert in simulation; the revert is classed
FAILED, and FAILED blocks the Solana fallback that REFUSED would have taken, although nothing was sent. Fix:
`planBurn` returns NOTHING when the burnable amount cannot carry the fee, and a simulation revert (nothing
broadcast) is REFUSED, never FAILED. **-27:** a burn across two pools emits two CCTP messages; the summary keeps
the last, so confirmation fails for ever. Fix: one pool per burn transaction, or track every message as its own
leg; the test accepts either. **-28:** a mined, reverted burn is FAILED but not terminal, so the bridge stays "in
flight" for the life of the store. Fix: a reverted burn receipt is permanent and closes the crossing (nothing
left Base), and the escalation says so. Tell a fix from a bypass by running each original test: a fix that only
changes the message text, or only the mock, leaves the assertion failing.

## RT-20261126-22, -26, -30, -31 — Lows

**-22:** refuse an open when `onlyIsolated` and a health read when `isIsolated`, by name, as the keeper does.
**-26:** a program instruction that moves the Account PDA's lamports above its own rent-exempt minimum to the
owner, or pay obligation rent from, and refund it to, the same place. **-30:** `summarizeBurns` reads
`KeeperLegKept`, and the CONFIRMED note and the zero-burn FAILED name the kept leg as the unwind path does.
**-31:** match the override's symbol case-insensitively, or refuse a `PRICE_MAX_AGE_S_*` key that names no wired
feed, and correct the comment.

## Second session — RT-20261126-40 (33c1281)

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261126-40 | Low | Closed (2ebc613, verified 2026-11-27) | A keeper key strands a DEEP pool's leg on purpose (33c1281). On the keeper path `_requireKeeperQuoteBound` (`StrategyRouter.sol:984-1003`) bounds the quote to ±100 bps of spot and caps `maxSlippageBps` at 200, but nothing bounds the slippage from below. A quote at spot (or up to 1 % above it) with `maxSlippageBps = 0` sets an adapter floor that no pool with a fee can pay, so the swap refuses on price, the catch (`StrategyRouter.sol:891-903`) emits `KeeperLegKept`, and the unwind closes the position and repays only from the USDC half. Attacker: the keeper key. Prize: none taken (the leg stays in the user's account), but the position is closed with its leg unsold and the debt is repaid less than an honest unwind would, which contradicts RISKS (Next up 9: "a keeper key can leave a leg unsold only where the pool really cannot absorb it"). | local `redteam/RT-20261126-40` @ f53e364de1736a664686712adbb01baf0d3cb234, `forge test --match-path test/redteam/RedTeamKeeperStrandsDeepLeg.t.sol` (1 control pass, 2 fail; the trace shows `KeeperLegKept` of the whole 4.5 WETH on a pool charging 0.08 %) | 2ebc613 (design A: a keeper keeps a leg only at the full 200 bps; a86f948's at-or-below-spot condition, which re-locked thin pools in a falling market, dropped). The original test (f53e364) passes 3/3 unchanged on main. RT-20261127-21 records a residual design A leaves |

**Attacker:** the keeper key; the agent's own check that slippage is between 1 and 200 bps (`agent/src/dispatch/quote.ts:93`) binds only the honest process. **Steps:** call `unwind` through the account with `swap.quotedOut` at spot (or within +100 bps) and `maxSlippageBps = 0`. **Smallest fix:** on the keeper path, catch a price refusal only when `maxSlippageBps` is at least a floor that covers the pool's fee (for example, require `maxSlippageBps == KEEPER_MAX_SLIPPAGE_BPS`, or a minimum above the largest curated `fee()`), and otherwise re-raise. **Fix or bypass:** both attack tests must pass, the control must stay green, and KeeperThinPoolLeg.t.sol must stay green; a keeper quoting at the +100 bps edge with the minimum slippage must still sell on a fee-free deep pool.

## Commits read since the last cursor

- `33c1281` (keeper keeps a leg a thin pool cannot absorb, `Money-path: yes`): the catch rolls back the grant
  charge, markers and approvals with the frame, catches only the three price-refusal reasons, and never the
  owner's Close; no theft found. RT-20261126-30 above. A second red-team session files the keeper's slippage of 0
  forcing the kept-leg path on a deep pool, under its own id range (RT-20261126-40 and up).
- `2316a68` (the Base keeper values cbZEC, `Money-path: yes`): RT-20261126-31 above; the valuation's
  pessimistic rule, the guard read and the warning path held.
- `faa0019` (onboarding detects the wallets' ZEC, no trailer; copy and reads only, no money moves): balances
  are read only at the pinned cbZEC and Solana ZEC addresses (a node's look-alike mint is skipped), nothing is
  built or signed, and the wallet addresses go only to the same Base and Solana RPC nodes the app already reads
  through. A lying node can at worst preselect the wrong static instructions. Nothing to file.
- `e2b2931` (RT-20261124-22's web half, `Money-path: yes`): every route the web builds goes through the pinned
  spacing; no other entry point builds a pool key. Nothing to file. RT-22 stays Closed.
- `6ae2a76`'s off-chain halves (agent and web farm accounts): the program checks every farm account it
  forwards, so a lying RPC can make a transaction fail but not succeed with a wrong account. Nothing to file
  beyond MASTER-PLAN items 29 and 30. Open question for item 30, not filed: whether klend's
  `init_obligation_farms_for_reserve` checks the user state's owner against the obligation (Addendum 9 says "not
  established"); one localnet case with the owner set to a stranger would settle it. Rewards only, never principal.
- `60b5fd2` (cbZEC wording): copy only, accurate. `182ddc6` (builder skill grep) and `eb8c56d` (CLAUDE.md, the
  loop's first crossing is mainnet after the audit, D35): read, nothing to file. The rest are MASTER-PLAN
  claims, decisions D22–D37 and facts addenda; a second red-team session checked Solana Addendum 9 against the
  code that uses it (offsets and the init discriminator match) and Base Addenda 26–28.
- Process note: the `Money-path: yes` lines sit in a paragraph above `Co-Authored-By`, so `git log
  --format=%(trailers)` does not see them. The red team reads them with grep; nothing else parses them.

# Sixth hunt (2026-11-26)

Six surfaces at `28da5c5`: what each keeper's dispatch result says against what was actually broadcast (Base,
Solana, perps), account-wide records with partial writers, third-party fields decoded and never checked, and the
cross-chain runbook against the code. Three refuters per candidate; the perps surface produced nothing. The
reviewer re-ran every proof. EOA = externally owned account.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261126-32 | High | Closed (125d82b, verified 2026-11-27) | A Base burn whose receipt is not yet visible crashes the whole Solana keeper. `confirmBurn` answers a missing receipt with SENT and no bridge (`agent/src/dispatch/keeperDispatcher.ts:911`); `KeeperBaseBurner.confirm` passes it on (`agent/src/solana/baseBurner.ts:116-117`); `mapBurn` turns it into `signature: <the 0x Base hash>` with no bridge (`agent/src/solana/dispatcher.ts:366`); `recordResult` writes that into the Solana record's `txHash` (`agent/src/solana/monitor.ts:569-573`), which the store's base58 codec refuses (`agent/src/store/keeperStore.ts:31`, `:528`, "txHash malformed"). The call sits outside `resumePending`'s try, so `tick` rejects, `runSolanaKeeper`'s loop has no catch and the process exits; on restart the same record is resumed first. No attacker: any burn still pending at the next tick (a busy block, a lagging load-balanced node), for ever with a dropped burn (RT-20261124-11); a withholding Base RPC can hold it at will. Prize: every Solana position, not only the paired one, goes unprotected with no notification while the receipt is missing. Latent until `KeeperBaseBurner` is constructed (the launch's planned step); High because one ordinary condition then switches the whole Solana keeper off. | local `redteam/RT-20261126-32` @ ed9f54bc1c1f928f051288649e829bda122d6d07, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-burn-pending-crash.test.ts` (control pass: a mined revert ticks normally; attack fail: tick rejects "txHash malformed", 0 of 2 accounts evaluated, and again next tick) | 125d82b: one unrecordable result no longer stops a tick (recordResult contained per record, fatal store errors still rethrow); a pending Base receipt keeps its crossing. The original test (ed9f54b) passes 2/2 unchanged on main; the builder's import differs only by the type line `failures = 0` |
| RT-20261126-33 | Medium | Closed (c4680d0; verified 2026-12-03 by the triage batch's independent verifier) | RV-state-3 and the replay-guard wait never reached Base. `recordResult` adds an attempt for every result except a REFUSED marked `waiting` (`agent/src/monitors/healthMonitor.ts:962-964`), so each re-confirm of an unmined SENT counts, and the replay guard's "still unmined … waiting" is a plain FAILED with no `waiting` flag (`keeperDispatcher.ts:534`). After a few slow ticks the first real failure (a revert, one failed receipt read) reaches `maxDispatchAttempts` and the repay or de-risk rung is ABANDONED with no retry, latched for the episode (`healthMonitor.ts:488-493`), or abandoned while its own transaction is still in the pool. Perps fixed both (`agent/src/perps/monitor.ts` `reconfirm`, `perps/dispatcher.ts` `waiting: true`). No attacker: congestion in a crash. RT-20261124-11's fix covers only the dropped-transaction verdict. | local `redteam/RT-20261126-33` @ 57bdde77ab602383aa47e737ddf6d5b622a56bbc, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-base-reconfirm-attempts.test.ts` (1 control pass, 2 fail) | `c4680d0` (original proof 57bdde77 with ladderFor(1.25) setup 3/3 on main 7db7069, 1/3 with fix reverted; agent 1095/1095; 30-tick probes stay at attempts 1) |
| RT-20261126-34 | Medium | Open | The Base keeper never re-prices a live transaction. Every send leaves fees to viem's default (`keeperDispatcher.ts` `writeContract` with no fee fields: max fee = 1.2 × base fee + tip), nothing re-sends a nonce at a higher fee, and later sends queue behind it in nonce order. One repay priced under a base fee that then climbs past its cap stays unincludable, and every later keeper send, for every account and every rung including the last resort, waits behind it. Proven with the M-2 mempool rig: base fee ×3, five ticks, nonce 0 never replaced, B's emergency unwind at HF 1.04 never lands. No attacker: full blocks in a crash; anyone able to keep blocks over target makes it worse. The runbook's "FAILED, retried with the same key" for a gas spike is not what happens. | local `redteam/RT-20261126-34` @ 4721e55432722c6c44e2c4aacb2aeddbf22d8fb1, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-base-stuck-fee.test.ts` (1 control pass, 2 fail) | — |
| RT-20261126-35 | Medium | Open | A burn whose send result was lost is never tracked, and the keeper acts again for the same need. `dispatchBurn` persists `sentNonce` before the send and returns FAILED with no hash when the answer is lost (deadline, RPC error after relay, crash) (`keeperDispatcher.ts:871-887`); the Solana record then has `sentNonce` and no `bridge`, so `bridgeInFlightAgeS` ignores it (`agent/src/solana/monitor.ts:85-87`, `:498-507`) and the route is the bridge again. Case A: the replay guard sees the nonce consumed and proceeds, and `planBurn`, sized by the unchanged Solana need, sends a second `closeLpAndBurn`. Case B: after the first burn closed everything, `planBurn` returns NOTHING → REFUSED, and the Solana dispatcher answers the same need in the same tick from the reserve or a keeper-funded ZEC sale (`dispatcher.ts:234`). Either way the first burn's USDC is attested and delivered by nobody (runbook §2 row 1's manual check is the only trace). A withholding Base RPC does it every attempt. Latent until the burner is wired. | local `redteam/RT-20261126-35` @ c479df3b8cc7d0e67029a8f0190465f40dd90201, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-burn-lost-result.test.ts` (2 controls pass, 2 fail) | — |
| RT-20261126-36 | Low | Closed (2cb4ccd; verified 2026-12-03 by the triage batch's independent verifier) | A retrying dispatch carries the retired ladder's disarm level past the owner's re-record (D9). The record stores `disarmHf` but not the entry HF it was fired under (`agent/src/store/keeperStore.ts:203-233`), and `worldCheck` judges a resumed FAILED/REFUSED record only against that `disarmHf` (`keeperDispatcher.ts:1320-1376`), before any evaluation (`healthMonitor.ts:313`, `:470-510`). An owner who repays or withdraws after a transient first failure gets a new ladder on chain (`StrategyRouter.sol:520-525`; Solana `repay.rs:50`, `withdraw.rs:58`), and the keeper still unwinds to the old level: proven at entry 2.00 → re-recorded 1.62, the keeper closes LP sized to the old 1.73 disarm. Bounded by the owner's own action inside one episode. | local `redteam/RT-20261126-36` @ d0a84b65b342f6154cb219d41194f527ccaedefc, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-resume-stale-ladder.test.ts` (2 controls pass, 2 fail) | `2cb4ccd` (original proof d0a84b65 byte-identical 4/4 on main 7db7069, 2/4 on 2cb4ccd^; agent 1095/1095; five bypass variants refuted; Solana twin with the Solana group) |
| RT-20261126-37 | Low | Open | The Solana keeper ignores the USDC reserve's borrow factor. `borrowFactorPct` is decoded (`agent/src/solana/layouts.ts:279`) and never read; S5 recomputes HF without it (`agent/src/solana/valuation.ts:120-130`) and the policy sizes repays without it (`agent/src/solana/policy.ts:57-138`); `docs/SOLANA-ARCHITECTURE.md:233` says it cannot matter. A Kamino borrow-factor raise (market owner, the accepted venue-owner class) puts every account with debt UNKNOWN (a 20 % disagreement at 120) while Kamino's HF, the one liquidation uses, falls; and the repay would be undersized even if S5 were relaxed. Prize: protection off fleet-wide at the moment Kamino tightens. | local `redteam/RT-20261126-37` @ 72784947d7eb02e47db81a14c6e1fb453f03c507, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-borrow-factor.test.ts` (1 control pass, 2 fail) | — |
| RT-20261126-38 | Low | Open | S2 refuses to value any account whose ZEC or USDC reserve status is not 0 (`agent/src/solana/valuation.ts:90-91`), although klend-sdk 12.0.0 shows Hidden (2) raises no error anywhere and Obsolete (1) blocks only borrows and rollovers, not repay, withdraw or liquidation; `keeper_protect` never reads status. Kamino hiding the market or starting a wind-down turns the whole Solana keeper off while liquidations continue. Not run on localnet (the SDK reading is the evidence for klend's behaviour). | local `redteam/RT-20261126-38` @ 3e20951ddf33a4817ba66659e99aebe456894c8f, `cd agent && node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-reserve-status.test.ts` (1 control pass, 4 fail) | — |
| RT-20261126-39 | Suspected | Open | The Solana keeper never reads Kamino's deleveraging state: the snapshot reads no LendingMarket (`agent/src/solana/reader.ts:126-160`), and the obligation decoder stops before `borrowingDisabled`, `autodeleverageTargetLtvPct` and `autodeleverageMarginCallStartedTimestamp` (`layouts.ts:209-245`), nor the reserve's debt maturity. An obligation marked for auto-deleverage, or USDC debt past maturity, is liquidatable at a healthy HF while the keeper reports OK and the owner is never warned during the margin-call window. To prove: the keyless localnet with the patched market owner, `mark_obligation_for_deleveraging` from the klend-sdk codegen, then the agent's snapshot and verdict. | — | — |

**RT-20261126-21 is now proven in both halves.** The same spec gained a liquidation control (klend-sdk 12.0.0's own
encoder for `liquidate_obligation_and_redeem_reserve_collateral_v2`, the program's own refresh encoders): with spot
at HF 0.95 and the TWAP left at entry, the reserve read `111011` (TWAP_CHECKED clear) and a stranger's liquidation
went through, taking 0.1745 ZEC of the user's collateral, while the keeper's repay stayed refused. The keeper's
refusal is not symmetric; RT-21 stays Medium, and its proof moves to `redteam/RT-20261126-21` @
`6cfb2de2b3a63bc8c82fbeb79715910d2fb77d1f` (still one file; the earlier `fb0a9b5` is its parent).

**A new entry point for RT-20261126-3, no new id:** a crossing whose delivery is refused for the lookup table
(`CCTP_LOOKUP_TABLE` unset, or one `getAddressLookupTable` answer of null) is REFUSED permanent
(`agent/src/solana/dispatcher.ts:500-508`), then ABANDONED by the resume before the crossing exemption is checked
(`monitor.ts:284-289`), escalated as "needs the owner"; following the runbook (`:67`, `:86`) and restarting does
not re-enter it, and the bridge route is taken with no table check first. RT-3's fix (open crossings are never
abandoned on a "permanent:" marker) must cover this entry, and the bridge route should refuse when no table is set.

**The second session's RT-20261126-40** (Low, `9d05fac`) was checked: its branch `redteam/RT-20261126-40` @
`f53e364` holds one file, uses no banned cheat, and on main its control passes and both keeper-key cases fail.

## RT-20261126-32 — one pending receipt stops the Solana keeper (High)

**Attacker:** none; an ordinary pending Base burn, or a Base RPC that withholds a receipt. **Preconditions:** a
Solana keeper running with a `KeeperBaseBurner`, a linked pair whose de-risk or emergency rung went over the
bridge. **Steps:** the next tick confirms the crossing; the receipt is not visible yet; the SENT with no bridge is
written into the Solana record as a Base hash, the store refuses it, the exception leaves `tick`, the process
exits, and every restart repeats it while the receipt stays missing. **What the attacker walks away with:** the
liquidation bonus on any Solana position that falls while the keeper is down; nobody is told. **Smallest fix
accepted:** a SENT from the burner with no bridge keeps the record's existing bridge and writes no `txHash` (never a
Base hash into a Solana record), and `recordResult` failures are caught per record inside `resumePending`, so one
bad record cannot stop the tick. **Fix vs bypass:** the original test passes, its control still passes, and a
second record that fails validation for another reason still does not stop the other accounts' evaluation.

## RT-20261126-33, -34, -35 — Base sends that never resolve

**-33:** a re-confirm of an unmined SENT, and the replay guard's wait, must not count as attempts (port the perps
`reconfirm` and `waiting: true`). **-34:** a SENT older than a bound is replaced at the same nonce with a fee that
can be included (the current base fee times a headroom, capped), and escalated if it still does not land; the fix
for RT-20261124-11 should land with it. **-35:** a burn record with `sentNonce` and no bridge is treated as
possibly in flight: before re-planning, look for the router's `BurnedToSolana` for the account since the record was
created and adopt it as the crossing; until then neither side acts again for that need. Each test accepts either
form of fix that keeps the safe outcome.

## RT-20261126-36, -37, -38 — Lows

**-36:** store the entry HF a record was fired under, and supersede a resumed record when the on-chain record has
moved. **-37:** carry `borrowFactorPct` through S5, the repay sizing and the sale bounds (and correct
SOLANA-ARCHITECTURE §233). **-38:** S2 refuses only states that stop the keeper's own actions (the SDK shows none for
Hidden; for Obsolete, none for repay or withdraw), and warns the owner rather than going UNKNOWN.

Red team reviewed through: `9d05fac4a9df7e70fc8f7e6211f792f99c378b5f`
