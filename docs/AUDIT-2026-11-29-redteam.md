# Red team — 2026-11-29

## Second session (d86105) — review of da93088 (RT-20261129-1's fix), one Suspected Low

A fresh-eyes review of `fix/rt-20261129-1-keeper-borrow` @ `da93088` for the cursor owner (read only; its forge run is
the cursor owner's). Inside Oilskin's code the fix holds: the router's only borrow, `_supplyAndBorrow`, is reached only
from `openLeveragedLp` and `openBorrowOnly`, both refused on the keeper path at entry; Aave's and Morpho's venue borrows
check the keeper first, and the guarded venue inherits it; the keeper signal is the account's transient `T_ACTOR`, set
only by `execAsKeeper` and cleared by every owner entry, so an owner's entry-HF record cannot be dropped. Three points
were taken on the branch before it landed (the backstop reverts; the NatSpec is narrowed to "through the router or a
venue"; the Permit2 test also asserts the nonce unused). Two are recorded here. ID ranges: this session uses
RT-20261129-60 and up.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261129-60 | Suspected | Closed (f87a7a1, 2026-12-06) | The account's fail-closed keeper list covers token movers only (`contracts/src/account/OilskinAccount.sol:573-586`: ERC-777 `send`, ERC-677, Permit2's signature transfers), and `grant` accepts any target (`:317`), so a grant aimed straight at a lending protocol lets a keeper take on debt for the account without the venues' keeper check or the entry floor: Aave Pool / Morpho Blue `borrow`; Aave `flashLoan` with interest-rate mode 2, `onBehalfOf` = the account and `receiver` = the keeper's own contract, or Morpho `borrow` with `receiver` = the keeper (the debt on the account, the USDC with the keeper); Morpho `setAuthorization` / Aave `approveDelegation` (the keeper's key then borrows or withdraws outside the account). None moves a token the budget reads · the same start as RT-20261129-1: an owner signs a grant the product never issues (a phished or tampered grant screen) · a keeper drains the account's borrowing power to itself. Mitigation: the account's execution model (`IOilskinAccount` rule 3) already treats a grant's target as trusted code | what would prove it: a forge test granting the keeper `IPool.flashLoan` (or Morpho `borrow`) on the mock venue's pool, the keeper calling it with `onBehalfOf` = the account and `receiver` = a keeper contract, asserting the account's debt rises and the keeper holds the USDC | `f87a7a1` (the W11 fuller refusal, superseding 91630a2's NFT-movers-only list): `_decodeTokenOp` refuses the NFT movers on the keeper path (`setApprovalForAll`, both ERC-721 `safeTransferFrom` forms, ERC-1155 `safeTransferFrom` / `safeBatchTransferFrom`) and the gauge's `approveForClaim`, and lets the position manager's `collect` and the gauge's `claimEmissions` (both forms) / `claimReferralEmissions` / `depositFor` through only when they pay or credit the account. Regressions: `contracts/test/audit-regressions/KeeperNftGrant.t.sol` (13) and `contracts/test/redteam/RedTeamWfCtrRouterNftGrant.t.sol` (7), with the pass-13 proof kept at `contracts/test/redteam/RedTeamWfCtrRouterNftGrantPass13.t.sol` (3). |

Coverage note, not a row: `test_keeper_cannotSpendTheOwnersPermit2Signature` was the only test that drove a Permit2
`permitTransferFrom` nested through `execFromPeripheral` on the keeper path; it now stops at the router's
`KeeperCannotBorrow`, so the account's own refusal (`UnbudgetableSelector`) is exercised only for the direct call
(`GrantEscape.t.sol:273`, `RedTeamKeeper.t.sol:185`, the halmos check `AccountGrant.halmos.t.sol:106`). The property
holds today (the only Permit2 pull, `_pull`, is reached only from the two opens); an account-level test with a mock
peripheral (an `allowCallback` keeper grant whose function calls `execFromPeripheral` with a `permitTransferFrom`
the owner signed, expecting `UnbudgetableSelector`) would keep the inner layer tested if a keeper-reachable pull is
ever added.

Verification of the landed fix (7a31e63 + 2f609e9, ABI 4d767b4), the second session, 2026-11-29. The proof
`redteam/RT-20261129-1` @ 659e37e, run byte-identical at its own path (`forge test --match-path
test/redteam/RedTeamKeeperBorrow.t.sol`), passes on 4d767b4 (1 pass) and fails on the parent 2040455 with the recorded
message (0 pass, 1 fail: "a keeper borrowed on the owner's account through openBorrowOnly"); the imported copy in
`audit-regressions/` differs only in its import path. Bypass hunt: every borrow in `contracts/src` goes through
`AaveV3Venue._borrow` (`borrow`, `borrowAgainst`) or `MorphoBlueVenue._borrowIn` (`borrow`, `borrowAgainst`; the
guarded venue overrides neither), both refused on the keeper path; the router borrows only in `_supplyAndBorrow`,
refused at both opens and again before `entryHfWad` is written. `CollateralVenues.t.sol` 16/16 and 29/29 (the two
`test_keeperDirectVenueBorrow_refused`), `RedTeamKeeper.t.sol` 14/14 and 19/19 (the Permit2 test asserts nonce 77
unspent). Nothing found; the row is the cursor owner's to close. RT-20261129-60 is unchanged by the fix (the router's
NatSpec now names it) and stays Suspected.

Verification of RT-20261129-12 (the episode-end double, fixed in 398e5fe), the second session, 2026-11-29. The proof
`redteam/RT-20261129-12` @ `c9e7cab` (`agent/test/redteam-perps-episode-end-pooled.test.ts`), run byte-identical,
passes on main at `37a00bf` (1 / 1) and fails on `beeb2a7` with its recorded attack ("two repay protects for one need",
the second at nonce 1 after the first record was SUPERSEDED as "episode ended"). The monitor's episode-end supersede now
waits on `sendMayBeOut`; nothing found. The row is the cursor owner's to close.

## Second session (97d403), later — c5e72ff (D39, the bridge-out fee line), read clean

`c5e72ff` (Next up 87(d), written by the third red-team session, so read here by another): a Solana ZEC → ZEC
withdrawal fee above 1 % of the amount sent now needs the holder's tick instead of a refusal. What was tried:
- **The fee hiding in the rate instead of the stated fee.** `exitFeeAboveLine` measures only `withdrawFee`, but the
  reader already refuses a Solana-ZEC quote that states no fee or promises less than the amount in minus that fee
  (`packages/shared/src/nearIntentsExit.ts:217`, RT-20261128-6), so the stated fee bounds the whole loss. The page's
  own slippage tolerance sits on top, as it did before.
- **A tick carried to a dearer quote.** Every quote request (`setFeeAccepted(false)` beside `setAcknowledgedReal(false)`)
  and every discard unticks it, and the gate (`exitSendRefusal`) is asked again at the click and before the transfer
  with the issued quote's own fee.
- **Rounding.** At exactly 1 % no tick is needed; above it the percentage shown rounds up (1 % + 1 zatoshi reads 1.1 %),
  never smaller than it is. USDC origins are not measured (fee in ZEC, amount in USDC), as the commit says (87(a)).

## Second session (97d403) — 25458aa, b21aaf9 and the carried 3b2b89c, read clean

Three commits, by agreement with the cursor owner: the two money-path commits after its cursor (`4085bc9`) and the
one its record carries as "Not reviewed". Ids reserved RT-20261129-70+; none used. HF = health factor.

**`3b2b89c` (Next up 1b, the borrow-only close on Base, cbZEC on Morpho included).** Every target and amount the
owner signs was traced to its source. The top-up is `USDC.transfer(account, topUp)` to the dashboard's
`view.accountAddr`, which is `readAccount`'s CREATE2-checked account (the RT-1 rule, `web/lib/reads.ts:876-893`), never
an RPC answer; the amount is re-read at the click and never above what the plan showed (`runHoldClose`), and a retry
after a landed top-up sends no double. The close is `execWithCallback → StrategyRouter.unwind` on the pinned router
with no ids, no band and no swap, `repayAmount = max`, and `withdrawAmount` decided by the chain after the top-up
(max, else 0, said). The sweep is `execBatch → StrategyRouter.sweep([asset, USDC])`, which pays only the account's
`owner()`. So a lying RPC that inflates the debt moves the owner's USDC into the owner's own account and back, and
takes nothing. A blocked cbZEC transfer fails the sweep alone; the repay stands. With an LP open (or unreadable), only
cbZEC gets a borrow-only Close, and an LP whose holdings sit on different venues is refused rather than repaying the
wrong loan.

**`25458aa` (Next up 25, D29's reserve top-up threshold, Solana keeper).** The margin-less repay is taken only on a
record's first attempt, when idle USDC covers ≥ 95 % of the margined need AND reaches the bare disarm level scaled up
by how far the keeper's own HF reads above Kamino's (`hfOverstate`), with the repay budget left; a miss costs one
tick and the retry takes today's route. The repay is all the idle USDC up to the margined need, so at the 95 % bound
it still lands most of the margin above disarm (about 43 of 50 bps on the test's position). A stranger's USDC donated
to the Account to steer it onto this route only enlarges the repay.

**`b21aaf9` (Next up 27, no unwind quote for a pool the route would not reach).** It refuses a quote for any curated
engine pool other than an Aerodrome one, keyed on `protocol`. The case it could block — closing a position in a
Uniswap engine pool — cannot arise from the web: `offerablePools` lists Aerodrome engine pools only. The router's own
gap is queued (Next up 102).

## Tenth pass — the cursor owner

Range `fa1d74f..4085bc9`. The code commits after the cursor are e118e0d (verified 2026-11-28), 0cd1b6d, 74acc32,
9165f7d, 9f402d9 and 21c6135 (the ninth pass's own fixes, verified by the second sessions), 0daa142 and b34c977 (the
second session's bridge-out fixes, verified in AUDIT-2026-11-28), 87bb1b2 (RT-20261126-13, verified below), afbc3bb
(Next up 22), dcff6dc (Next up 98's test), 43d11b1 (Next up 89 Stage 1's measurement) and 3b2b89c (Next up 1b). The
facts commits bb4335d (Addendum 31) and 9e83360 (Addendum 32) were checked against the chain and their sources.
Every other commit in the range touched only `docs/`. HF = health factor; LT = liquidation threshold.

**Fix verified this pass:** RT-20261126-13 Closed (87bb1b2). The original proof `82bd086` passes 3/3 unchanged.
`_setEntryHfFloor` is the only writer, used by the setter and the constructor; the router and venues only read the
floor. Recorded on its row in AUDIT-2026-11-26.

**Reopened today (records in AUDIT-2026-11-28):**
- RT-20261128-1, by the second session 3198d1db (`fc399e3`). The fix is on review branch `fix/rt-20261128-1-bypass`
  @ 3e9bcae.
- RT-20261128-2, by 3198d1db (`e9231b6`): the page's RPC chooses the block height the hold ends at. No page-side fix
  beats it; the program-side borrow bound (or an independent RPC for height and status) does. A founder decision.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261129-1 | Low | Closed (7a31e63, 2f609e9, 4d767b4; verified by the second session d86105, ca3dc63) | Next up 22 (`afbc3bb`) stopped a keeper WITHDRAWING from a venue, but nothing stops it BORROWING: with a grant on `router.openBorrowOnly` (one the product never issues), a keeper key calls it with `collateralAmount = 0`; `_supplyAndBorrow` (`StrategyRouter.sol` about `:808-834`) borrows on the owner's account and re-records `entryHfWad` from the HF the keeper chose — the ladder it is judged against — although `_rerecordEntryHf` (`:541-543`) deliberately skips the keeper. The venues' `borrow` / `borrowAgainst` have no keeper-path check either; their only bound is the registry's entry floor · a stolen keeper key plus a grant the product never issues (the class Next up 22 treated as in scope) · the owner's HF pushed toward the floor (1.25, or 1.10 with the registry owner's lever) with the keeper's protection loosened to match; the borrowed USDC stays in the account (`_requireNoBaseDebt` blocks a burn) | local `redteam/RT-20261129-1` @ 659e37e147927eba23437555634dafc970479c39, `forge test --match-path test/redteam/RedTeamKeeperBorrow.t.sol` (0 pass, 1 fail: "a keeper borrowed on the owner's account through openBorrowOnly") | `7a31e63`, `2f609e9`, `4d767b4` (Next up 100) |
| RT-20261129-2 | Low | Closed (7bb2ff1; verified 2026-12-03 by the triage batch's independent verifier) | Two facts errors in the material item 89 (lowering the floor) rests on. (a) `docs/VERIFIED-BASE-FACTS.md` Addendum 31 (about `:1955`) dates block 63,191,981 "2026-11-27 22:39:31 UTC"; its timestamp is 1795828771 = 2026-11-28 01:19:31 UTC (every Addendum 31 block falls 01:19-01:22 UTC on 2026-11-28; the figures read at it are right). (b) Addendum 32 (about `:2055-2057`) says "a position entered at HF 1.25 crossed" 1.05 → 1.0 in 149 s without naming the entry: it needs an entry of about $1,257 (between 2026-10-26 and 11-08), and 149 s is the MINIMUM over every entry in the history — a fair basis for the speed gate, but the sentence reads as one event's position · rule 3 (dated, sourced facts) · a misread of the gate item 89 rests on | the reads: `cast block 63191981 --rpc-url https://mainnet.base.org` (timestamp 1795828771); Addendum 32's own CSV, rounds 6108-6111 | `7bb2ff1` (cast block 63191981 timestamp 1795828771 = 2026-11-28 01:19:31Z, now in VERIFIED-BASE-FACTS.md:1958; CSV replay confirms 149 s minimum, rounds 6108→6111, entries ~$1,257 on 2026-10-26–11-08; nit: the '$1,196 entry never reached HF 1.0' clause holds only within the 11-10 event) |
| RT-20261129-3 | Low | Closed (9b941d0, a4e36cb; verified 2026-12-03 by the triage batch's independent verifier) | `924dfc0`: on the Solana dashboard's Close, a farm-setup failure that is then forgiven ("already set up") is counted as "said" (`web/app/solana/page.tsx:73-78`, `if (!e.setup \|\| e.type === "failed") eventCount.current++`), so a later error before the close's prompt (an oracle read that throws, `execute.ts:403`) is swallowed by `act()`: the last line says setup is done, the close silently never happened, and no reason is shown (a top-up before it may already have moved USDC) · an RPC 429 · the owner believes they closed · honesty and liveness, no funds | local `redteam/RT-20261129-3` @ 4a4eaa163aedda2f7020a1fba547625633348822, `… --test test/redteam-solana-close-reason-dropped.test.ts` (from `web/`; 0 pass, 1 fail; it copies the page's predicate — the fix should lift it into `web/lib`) | `9b941d0`, `a4e36cb` (the 4a4eaa1 proof with only its predicate lifted into web/lib, assertions unchanged, plus solana-run-said-why.test.ts: 4/4 on main 39f2be5, 2 fail at 9b941d0 alone; web 868/868; 5 bypass probes all show the error) |
| RT-20261129-4 | Low | Closed (620f03e, 02824e7; verified 2026-12-03 by the triage batch's independent verifier) | `323079d`: the bridge-out's USDC → ZEC quote is checked against Kamino's Scope ZEC price once, at the quote (`web/lib/exit.ts:150`); the Send gate (`recheckNow`, `runBaseExit`, `runSolanaExit`) never re-reads it, and Send stays open up to ~110 min (a 2 h request, a 10 min floor) · ZEC moving after the quote (Scope 430 moved +1.76 % in ~20 min on 2026-11-29) · the holder is guaranteed only the zatoshi floor fixed at the quote. Latent: the exit is switched off | local `redteam/RT-20261129-4` @ c572378000d84274463d3e29c5162a46d96bbd91, `… --test test/redteam-exit-price-band.test.ts` (from `web/`; C1, a source pin; 0 pass, 3 fail for -4/-5/-6) | `620f03e` (C1 3/3 on main with only the setup edits named in 02824e7; the unchanged original fails C1 on missing TWAP fields from RT-6's fix, not the attack; web 834/834; fails closed on a failed, stale or diverging price read; the wallet-prompt window is RT-20261129-7) |
| RT-20261129-5 | Low | Closed (02824e7; verified 2026-12-03 by the triage batch's independent verifier) | `323079d`: the 1 % band is measured with the withdraw fee added back (`nearIntentsExit.ts:308`) and a fee of up to 1 % passes silently (`:331`), so a quote 0.999 % worse than Scope plus a 1 % fee delivers ~1.98 % under Scope (floor ~2.96 %) with no refusal and no tick. The 2026-11-23 reads had the fee at 32,000 zatoshi on all 60 quotes; the 1 % fee line for USDC origins is an extension of D39's ZEC → ZEC line · whoever sets `withdrawFee` (1Click) · ~1 % of every USDC bridge-out. Latent | same `c572378` (C2) | `02824e7` (proof c572378 C2 fails on the pre-fix exit.ts and passes on main 4c0db20, proof copy 3/3 with only the founder-permitted kamino() setup added; usdcSolana twin, fee-in-rate and inflated-fee probes all refused; shared 265/265, web 834/834) |
| RT-20261129-6 | Low | Closed (005ec15; verified 2026-12-03 by the triage batch's independent verifier) | `323079d`: any fresh positive Scope value is trusted (`exit.ts:162`, `solana/reads.ts:296`) — Kamino's own heuristic band for the reserve ($400–$2,000, read 2026-11-29) and its TWAP divergence (1,000 bps from index 429) are not applied, so a price 10 % high lets a 9 % lowball through and a u64-max price passes any quote · an oracle outlier, with the solver lowball of RT-20261128-6. Latent | same `c572378` (C3) | `005ec15` (original proof c572378 C3 passes on main, trivially since the old price shape lacks a TWAP; imported copy 3/3 with setup-only edits, where C3 is refused by the heuristic band and the lower-of-price-and-TWAP reference; exit-scope-checks 6/6 on mainnet bytes; web 834/834; no bypass) |
| RT-20261129-7 | Low | Closed (288c626; verified 2026-12-03 by the triage batch's independent verifier) | `c9142ac`: the exit's least deposit window is now 10 minutes (`exit.ts:229`), but after the last re-check (`:329`) the Base transfer waits on a wallet prompt with no time limit (`guardedWrite`, `:333`) and a plain ERC-20 transfer has no deadline, so a prompt held past the window lands after the deposit deadline (1Click: funds "may be lost"); the window ignores the bridge's own `timeEstimate` (100–152 s) and confirmation counts, still open questions · a slow phone / WalletConnect prompt · a deposit past the deadline. Latent | by reading: with 10:30 left and `timeEstimateS` 152 a send is allowed today; a fix gates on window + timeEstimate and names the approve-by time | `288c626`: the row's 10:30/152 s reading is now refused at read and click (web/test/exit-approve-by.test.ts 5/5 at 4c0db20; web 834/834, shared 265/265); Solana twin and bad-estimate cases fail closed; nits only: the price/gas reads after the last deadline check, and the approve-by time is shown by the device clock. |
| RT-20261129-8 | Low | Closed (802a887; verified 2026-12-03 by the triage batch's independent verifier) | `3874d14`: the registry owner's `setLpEntriesClosed(bool, string note)` (`CollateralRegistry.sol:322-324`) puts free text on the site instantly, with no timelock (`web/lib/plan.ts:1078-1086` renders it on `/new`, in `runOpen`'s reason and the loop arrival's error, attributed to "the registry owner"); the sanitiser caps length and strips control/bidi characters but not addresses or URLs · a compromised registry-owner key, or a lying read RPC answering that note · social engineering ("send your USDC to 0x…") — no contract path moves money | by reading: a web test where the read answers a note with an address or a URL must render only the fixed copy; the fix maps a `uint8` reason code to fixed copy | `802a887` (the reason is a uint8 code mapped to the site's fixed copy; the hostile note renders on parent 802a887^ (1/1 fail) but only fixed copy on main bc51f90: lp-entries-switch 6/6, web 873/873, LpEntrySwitch.t.sol 7/7; RPC revert-reason text in guardedWrite left for a separate row) |
| RT-20261129-9 | Low | Closed (94ee9e6, e35d3f9; verified 2026-12-03 by the triage batch's independent verifier) | `3250c8b`: `AaveReader.readUntrackedCollateral` (`agent/src/services/chain.ts:401`, `:421-472`) reads three legs (configuration, user data, price) for EVERY collateral bit outside the tracked reserves on every account, every tick — whether or not the pool shows any gap to explain · anyone: `supply(asset, dust, onBehalfOf = victim)` sets the bit for good (gas only; the owner can clear it, the attacker re-sets it) · per-account reads grow 5 → 5 + 3k (the rig: 41 at k = 12, 54 on first sight; on chain today only 3 untracked reserves take a new collateral bit — LTV > 0 and not frozen — so 5 → 14), fleet-wide; on a rate-limited RPC accounts go UNKNOWN. The commit's residual says this needs a gift over 1 %; dust is enough | local `redteam/RT-20261129-9` @ 747d42ea438578e34149d730bdf58927ffef76fc, `… --test test/redteam-untracked-dust-amplify.test.ts` (from `agent/`; 0 pass, 2 fail) | `94ee9e6` `e35d3f9` (original 747d42e 2/2 identical on main 80047df (0/2 on 94ee9e6^); bypass a971670 2/2 (0/2 on e35d3f9^); agent 1128/1128) |
| RT-20261129-10 | Medium | Closed (bc126e7; verified 2026-12-03 by the triage batch's independent verifier) | `8124add` with RT-20261126-20's dead end: when the user's real Base LP position is NOT staked (it is then not "own"; the gauge off — Aero's Safe, no timelock — or a short-gas open, item 73), dust ids minted ahead of it fill the 24-probe budget — each dust probe itself reverts, because the probe plans with `maxFeeBps 0` and `feeFor(0) = 1` (`keeperDispatcher.ts:1325-1327`, `policy.ts:402`) against a cap of 0 — and the capped cross-chain close (`closeLpAndBurn`, `policy.ts:275`) carries 18 dust ids with maxFee 1 against a ~54-unit burn: the router reverts `MaxFeeTooLarge(1, 0)` (`StrategyRouter.sol:702-704`), FAILED not REFUSED (`keeperDispatcher.ts:897`), so the Solana reserve / sale never runs (`solana/dispatcher.ts:249-250`); the same plan fails every attempt until the record is ABANDONED (5 attempts) · an outsider with ~$0.50 of mints and the extra condition above · a Kamino loan left to liquidation with the Base LP unused. Latent: `KeeperBaseBurner` is not wired (`solana/keeper.ts:161`). Before 8124add the last resort carried every id and closed the real one. Item 42's fix (REFUSED on a simulation revert) closes the dead end; the starvation is -11 | local `redteam/RT-20261129-10` @ bbe90f7c2b6502ee5c493048999329e064f7951e, `… --test test/redteam-capped-burn-fee-stall.test.ts` (from `agent/`; 1 pass control, 4 fail; the router's two fee checks are copied — the mock router lacks them — and were checked line by line) | `bc126e7` (original proof bbe90f7 passes 5/5 unchanged on main f4812c3; agent 1018/1018; maxFee 0 accepted by Base TokenMessengerV2 impl 0x555E…3ec8, no minFee, block 65,386,744) |
| RT-20261129-11 | Medium | Open | `8124add`: "own" is only the venue's staked record (`keeperDispatcher.ts:1188-1221`), so an unstaked real position sits in NPM enumeration behind dust minted before it; probes walk enumeration order (budget 24), the cap takes 18, and ERC-721 swap-and-pop refills the freed slots from the tail so the real id keeps its index: with 24 ahead it misses the first emergency send, with 42 ahead every rung's first send (repay and derisk too), with 60 (24 + 36) it outlasts the Base episode's emergency sends · an outsider, cents per dust id, the same unstaked condition as -10 · the user's real LP is never closed while the account falls. Sharpens item 107 (`96fe191` landed during the pass: a capped close no longer spends a refire — re-check next pass) | local `redteam/RT-20261129-11` @ a937e414af91acc043ab2f8d0d974a4df037ef66, `… --test test/redteam-unstaked-own-starved.test.ts` (from `agent/`; 1 pass control, 5 fail) | — |
| RT-20261129-12 | Medium | Closed (398e5fe, landed 4a9da23; verified on main by the second session d86105, 4c60034) | pre-existing: `PerpsMonitor.resumePending` (`agent/src/perps/monitor.ts:277-279`) supersedes a record when the account's episode ended, before asking whether its send may still be out (`sendMayBeOut`); the record leaves the in-flight view and the rung fires again for the same need beside the pooled send · one position read showing no short (a lying RPC), or a real bounce above the disarm level and back while the first send is unmined · two whole-reserve top-ups mined (the rig: spot −348,979,462, the grant's top-up budget charged twice) — bounded by the grant, the user's own reserve moved twice. Found attacking the fifth RT-20261128-1 design; reproduced on main | local `redteam/RT-20261129-12` @ c9e7cabc36c403872e637c0da12280ef5c204016 (on the pooled node, 01bffa3), `… --test test/redteam-perps-episode-end-pooled.test.ts` (from `agent/`; 0 pass, 1 fail) | `398e5fe` (monitor: an episode end never supersedes a record whose send may be out; landed with RT-20261128-1, `4a9da23`) |

## Facts checked (bb4335d, 9e83360) — clean apart from RT-20261129-2

Read at the cited blocks and at the latest block on mainnet.base.org:
- **Aave Base reserves:** cbBTC 8100 / 8400 / 10600; WETH 8100 / 8400 / 10500; USDC LT 7800 (the September values,
  73/78/10750, re-read at block 51,241,497); the Pool at revision 12. HF at Aave's maximum borrow is 84/81 = 1.037.
- **Aave liquidation constants:** `CLOSE_FACTOR_HF_THRESHOLD` 0.95e18 and the $2,000 / $1,000 bounds, read from the
  linked LiquidationLogic `0x96d5…a413`. The 50 % default close factor is internal and cannot be read on chain.
- **Morpho:** cbZEC LLTV 0.625 and cbBTC/WETH 0.86, matching `packages/shared/src/base.ts`. Incentive 1.1268 and
  1.0438 by the cursor formula.
- **ZEC/USD feed:** rounds re-read on chain match the CSV to the wei. Morpho's own proxy `0xC4a1…4890` reads the same
  aggregator, so Addendum 32's history applies to the price the cbZEC market liquidates against (Addendum 32 says
  "not measured"; it now is).
- **The two corrections bb4335d makes are right.**
- **Not a finding:** tests and comments still use the September Aave figures (LT 7800/8300, "Aave's 73 %");
  production reads the reserve live. Item 89's tests should not take 78 % as cbBTC's threshold today.

## Notes

- **43d11b1 (Next up 89 Stage 1):** the speed gate is honestly scoped (failed retries and BTC/ETH paths are stated as
  not covered). Its `TICK_S = 3` ("one tick's reads and simulation") is a modelling assumption, not a measurement.
- **dcff6dc (Next up 98):** the router backstop's test proves the check with the venue blinded. Clean.

## Eleventh pass (2026-11-29, later) — the cursor owner

Range `4085bc9..33bd1019dc5ff608cd1e0b5a713bec9149b7591d`. Read by the second sessions: 25458aa, b21aaf9, c5e72ff, 3b2b89c (97d403, clean); 8669139
(3198d1db, -61/-62 closed). Read here, by three attackers on a read-only export of main (cb73fef): `924dfc0` (one Low,
-3), `323079d` (-4, -5, -6), `c9142ac` (-7), `3874d14` (-8), `adc9c6c` (comments only; the attestation default and the
loop flag are unchanged — clean), `3a69dfa` (Solana Addendum 11: the harvest instruction, the claim's ATA and "no farm
today" re-read at slot 475,459,738 — clean; no code depends on it), `8ca6c72` (docs only). RT-20261124-9 is
Reopened (below). `8124add` and the rest of `3250c8b` landed during the pass and carry to the next one.

**RT-20261124-9 reopened (narrowed).** `4756149` counts a donated untracked Aave reserve as worth zero only when the
gap is over the 1 % tolerance; below it the two-sided recomputed-HF check (G4) still fails when the donated reserve's
LT is above the victim's, so a donation in that window (≈ V·L/(99·Ld) < d ≤ V/99) turns the account UNKNOWN and no
rung fires. `3250c8b` (item 106) names the reserve from the pool's configuration and blends its LT, but the window
survives it: re-issued with the reserve named, the proof still fails on G4 (`redteam/RT-20261124-9-window-named` @
4d12642d78b8699bf4fa42eb999f3844015a2166, 2 fail; the 0.5 % and 1.5 % controls pass). Needs an Aave Base reserve
outside {cbBTC, WETH, USDC} with LTV > 0, not isolated, under its cap and an LT above the victim's (84 % for cbBTC and
WETH, Addendum 31) — not read today (rule 3); the row keeps its Medium.

**RT-20261128-1 (Medium) stays Reopened; its fix is not on main.** Two further designs were reviewed by the second
session 3198d1db and broken: the third (cancel the pin; branch `fix/rt-20261128-1-v3`) by bypass C
(`redteam/RT-20261128-1-bypass` @ a66563d: one wrong pending read of 20 at the last resort's own allocation), the
fourth (an allocation check plus a chunked fill; `fix/rt-20261128-1-v4` @ 32b2e9d) by a High (dropping a pin past 64
doubles a protect on one wrong LOW read) and three Mediums. None of those could show on the test node, which mines at
once and answers pending = latest. The founder chose (2026-11-29) to build a realistic node model first — per-tx fees,
a base fee, explicit mining, pending = latest + pooled, the +10 % replacement rule, separate latest/pending backends, a
CoreWriter delay — and the reviewer's four scenes, before a fifth design. Re-issued proofs: A and B @ 27b81a5, the
wedge @ 5fb7606 (it also shows 21c6135's own proof passed on filler self-transfers alone: no protect was ever sent).

## Twelfth pass (2026-11-29, evening) — the cursor owner

Range `33bd101..6b64bbd67a6ddf6a468e7d2c6320c4adf5b8164d`, plus the two carried commits. Read by attackers on read-only exports, each candidate re-run here
and the 8124add ones put to three refuters (code path, preconditions, proof fidelity):

- `8124add` (Next up 32): -10 and -11. The refuters confirmed every link of -10's chain and both proofs' rigs; one
  argued it down from High (latent, shares RT-20261126-20's dead end, the launch gauge stakes today), which the
  severity takes. Clean: a stranger's id cannot be made "own", own ids cannot be made non-own, the 18 / 0-own edges,
  and the cap does not widen the grant.
- `3250c8b` (Next up 106): -9. Killed by reading (Base block 63,948,816): a named reserve whose read always reverts —
  the PoolDataProvider `0x0F43…C73A` answers `getUserReserveData` and AaveOracle `0x2Cc0…e156` prices all 12 untracked
  reserves. Clean: eMode (nothing sets it; a third party cannot), isolation, LT-0 reserves, the bitmap, the slot cache,
  a stranger repaying debt.
- `4bf10ac` (Next up 105, test only): clean.

**RT-20261124-9 is Low on chain today.** Read at block 63,948,816 (`getReserveConfigurationData`): the untracked
reserves that take a new collateral bit (LTV > 0, not frozen) are `0x2Ae3…Ec22` (LT 7900), `0xc1CB…e452` (LT 7900) and
`0x04C0…150A` (LT 7700); none is above cbBTC's and WETH's 8400, so the window cannot be reached until one is listed.
Recorded on the row.

**RT-20261128-1 stays Reopened.** The fifth design (`fix/rt-20261128-1-v5` @ 22ce4f4, a journal of signed sends; the
pending nonce never read) passed its own scenes, but two reviews broke it:
- the second session 3198d1db proved a Critical: one lying "nonce too low: next nonce N" raises the journal's floor
  and wedges the last resort (`redteam/RT-20261128-1-v5-c1` @ 047f5fa220eddd5849bfd65b111c5003186c1de8), plus Highs
  for an unbounded wait and the last resort skipping a nonce;
- an attacker here proved seven more, 9 tests, 0 pass (local `review/rt-20261128-1-v5-attacks` @
  e257343863b81c54b81734d3112132571402433f): the journal never pruned on the normal path (every send refused after
  512), an unaffordable bump wedging a nonce, one read moving the floor, the last resort planning beside a pooled
  protect, a capped record blocking other accounts, the receipt scan's cost, and -12.
- 10 of the 15 pooled-node scenes served no lie on that design (they lie on `pending`).
The founder approved v5.1 (2026-11-29): the floor rises only on a readable receipt; a nonce is left only on a receipt
or an at-block read; fees follow the market (no fixed ceiling, the founder's choice); a fresh journal flushes before
any protect; the monitor never supersedes a record whose send may be out (-12).

Red team reviewed through: `6b64bbd67a6ddf6a468e7d2c6320c4adf5b8164d`
