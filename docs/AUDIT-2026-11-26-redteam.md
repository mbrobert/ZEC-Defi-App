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
| RT-20261126-1 | Medium | Open | PK-1 never reached Solana: the last-resort rung is ABANDONED after `maxDispatchAttempts` transient refusals (`agent/src/solana/monitor.ts:584-587`), including the dispatcher's own "a Base burn is in flight, waiting" (`:542`; `dispatcher.ts:221`) · no attacker: an ordinary crash, an exhausted period budget or congestion · protection gone for the episode; with a crossing, the delivered USDC sits beside a loan that is liquidated | local `redteam/RT-20261126-1` @ b3b0ceb34162a75ce2f055dab2b5e449bc2573b2, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-last-resort.test.ts` (from `agent/`) (2 fail; the derisk control passes) | — |
| RT-20261126-2 | Medium | Open | PK-3 never reached Solana: a `keeper_protect` refused at chain time as `RungNotCrossed` becomes SUPERSEDED (`dispatcher.ts:291`) and its rung stays latched (`monitor.ts:438` re-arms only after CONFIRMED) · no attacker · HF falls to 0.98 and the keeper sends nothing more | local `redteam/RT-20261126-2` @ 67542cfbcca1689ec69c3182d615d4ed76e325fc, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-superseded-latch.test.ts` (from `agent/`) (1 fail; 2 controls pass) | — |
| RT-20261126-6 | Medium | Open | A lying Solana RPC alone makes the honest keepers close the user's Base LP and burn it home: the bridge route is decided on that RPC's simulated obligation (`agent/src/solana/dispatcher.ts:189-233`, `reader.ts:127-160`), and nothing on either chain checks the rung before the irreversible Base burn. Latent until `KeeperBaseBurner` is wired · a malicious Solana RPC provider · a forced exit of the whole LP, the swap band and Circle's fee lost, the USDC left idle or undelivered | local `redteam/RT-20261126-6` @ 4bc05cfd9ddceaf6cf00b29d1b8c6443a9ca2c67, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-rpc-forced-burn.test.ts` (from `agent/`) (1 fail; 2 controls pass) | — |
| RT-20261126-7 | Medium | Open | After the open is sent, a failed receipt read escapes `runOpen` (`web/lib/execute.ts:108-110`, `:262-264`), and "Try again from where it stopped" restarts the whole flow, signing a second Permit2 permit and a second open (`SignStep.tsx:163-177`). The grant step was already guarded against this (`:271-289`) · no attacker: a rate-limited or slow public RPC · an unwanted second leveraged position of the same size | local `redteam/RT-20261126-7` @ 7198d420c455a863a1553178efec3972ede1f488, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-open-retry-double.test.ts` (from `web/`) (open sent 2 times) | — |
| RT-20261126-9 | Medium | Open | K-7 never reached Base or Solana: the keepers read a grant only inside a dispatch (`keeperDispatcher.ts:555-587`, `solana/dispatcher.ts:198-202`), so a lapsed, revoked or wrong-keeper grant is found at the repay rung, and the 7-day expiry warning `web/lib/keeper.ts:53-58` promises arrives only during a dispatch · no attacker · protection silently gone before the user is told | local `redteam/RT-20261126-9` @ 53d79a7578a6d6ab0f8ee141335d6e4e24461434, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-grant-standing-check.test.ts` (from `agent/`) (3 fail) | — |
| RT-20261126-10 | Medium | Open | The perps resume pass never rotates (`agent/src/perps/monitor.ts:263-265`): ten last-resort records that retry forever take every slot, and a victim's confirm and retry never run · an outsider holding Sybil perps accounts in distress · the victim's emergency is never retried or confirmed | local `redteam/RT-20261126-10` @ 601819052718ce6e91aee8d28e24b542e081c772, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-perps-resume-rotation.test.ts` (from `agent/`) (2 fail; the 9-Sybil control passes) | — |
| RT-20261126-11 | Medium | Open | The Base (and Solana) resume window slides by one per tick (`agent/src/monitors/healthMonitor.ts:323-334`), so cheap Sybil last-resort records push a victim's retry out by L − 25 ticks, and each Sybil raises a critical escalation on every resume (`:347-360`) · an outsider with Sybil accounts · the victim's emergency never retried in 10 ticks with 100 Sybils; 207 critical alerts | local `redteam/RT-20261126-11` @ b1eefb4ea4dfe32d16b60004c26a6c68fd860d5b, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-resume-rotation.test.ts` (from `agent/`) (2 fail; the 10-Sybil control passes) | — |
| RT-20261126-3 | Low | Open | K-8 on Solana: one observe-only tick turns every in-flight `keeper_protect` and every open crossing into a permanent refusal ("nothing was ever sent", `dispatcher.ts:646`, `:649`), which the keeper then ABANDONS (`monitor.ts:566-569`) · an operator restart without the key · an in-flight rescue abandoned, burned USDC left undelivered (recoverable by hand) | local `redteam/RT-20261126-3` @ 7df27825294f71065137d61a5c1d360b49d65b43, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-observe-restart.test.ts` (from `agent/`) (2 fail) | — |
| RT-20261126-4 | Low | Open | A keeper sale whose confirmation is first seen on a later tick is never collected (`dispatcher.ts:310`, `:570-576`), and the next sale's `approve` overwrites the delegation (`keeper_protect.rs:302-313`) · no attacker · keeper capital spent for nothing; the fix to RT-20261124-19 closes it too | local `redteam/RT-20261126-4` @ bb104392307c1615f97846cd2770f30683d3333a, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-uncollected-sale.test.ts` (from `agent/`) (1 fail) | — |
| RT-20261126-5 | Low | Open | PK-9 never reached Solana: `rungRefires` is never reset when an episode ends (`monitor.ts:353-354`; perps resets it at `perps/monitor.ts:377-379`), so lifetime refires run out and a later episode's rung stays latched · no attacker | local `redteam/RT-20261126-5` @ edecb4999265473fcc4308bdb144d08fe28e91d7, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-refire-lifetime.test.ts` (from `agent/`) (1 fail) | — |
| RT-20261126-8 | Low | Open | The Door 1 quote reader (`web/lib/exit.ts:88-97`, `:114-118`) accepts an expired quote, a zero, negative or non-numeric ZEC amount and a fee larger than the input; the entry reader refuses all of these. Latent: the exit is switched off and its proxy is unbuilt · a hostile or buggy quote service | local `redteam/RT-20261126-8` @ c6b5c7080ee333073da3ab32751a95cde4f5f6f8, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-door1-quote-reader.test.ts` (from `web/`) (7 fail) | — |
| RT-20261126-13 | Low | Open | The registry accepts an entry floor below 1.10 (`CollateralRegistry.sol:435-436`), although `packages/shared/src/health.ts:44-49` says a floor must sit at or above `MIN_LADDER_ENTRY_HF`; the wizard re-scales silently (`web/lib/wizard.ts:206-229`) · the registry owner · users enter under the keeper's least derivable ladder | local `redteam/RT-20261126-13` @ 82bd0867a885edcfb715fd4fc9695798c5ceb935, `forge test --match-path test/redteam/RedTeamFloorLowerBound.t.sol` (1 fail; the 1.10 control and the RT-12 carry-over pass) | — |
| RT-20261126-14 | Suspected | Open | Rotating the Base keeper key leaves every grant to the old key live; the web reads `grantOf` for the current keeper only (`web/lib/hooks.ts:154`, `:200-214`) and tells the user they have no permission (`keeper.ts:134-142`) · whoever holds the retired key · a live, invisible keeper grant | none (operator procedure) | — |
| RT-20261126-15 | Suspected | Open | The keeper trusts a store record's `disarmHf`, action and attempts (`keeperStore.ts:450-470`), so a well-formed store edit makes the honest keeper unwind healthy accounts, worse than the documented "suppression" | none (host compromise) | — |
| RT-20261126-16 | Suspected | Open | `solana/scripts/authority.mjs` never proves `--expect` is a Squads vault: any funded system account passes, and DONE is reported before the check runs (`:76-85`, `:114-118`) · a mistaken or poisoned hand-over · the program's upgrade authority left on a hot key | none (procedure) | — |
| RT-20261126-17 | Suspected | Open | The cross-chain lookup table keeps the deployer as its authority forever (`docs/SOLANA-DEPLOY.md:63`, `lookup-table.mjs:95-97`, `:145`), and the keeper never checks deactivation · whoever holds the deployer key · every cross-chain transaction silently killed | none (procedure) | — |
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

Red team reviewed through: `ae24c1451f23f9ebf6dccb68e154061eda797959`
