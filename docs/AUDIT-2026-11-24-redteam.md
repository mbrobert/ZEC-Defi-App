# Red team — 2026-11-24

The first red-team pass. No `Red team reviewed through:` cursor existed, so the scope was the review
backlog in the red-team attack map: the money-moving commits that no earlier `docs/AUDIT-*.md`
record covered, plus every commit that touched `.claude/**`, `CLAUDE.md` or `.github/**`. Commits
before that backlog are taken as covered by the records up to `AUDIT-2026-11-23.md`.

Twelve hostile reviewers each took one commit or surface. Three independent refuters then checked
each candidate finding through three lenses: the code path, the threat model and reproducibility.
A finding stayed only if at least two refuters could not refute it. Twelve candidates went in.
Three survived the vote. Two more are kept below as Suspected on the reviewer's own judgment,
because their refuters agreed with the code reading and disagreed only on whether an operator-side
attacker counts. No Critical and no High. Nothing is deployed, and the bridge-in ships switched off.

Abbreviations: LP = liquidity provision; HF = health factor; RPC = remote procedure call (the node
the browser reads the chain through); CCTP = Circle's Cross-Chain Transfer Protocol; TWAP =
time-weighted average price; LLTV = liquidation loan-to-value (where Morpho liquidates); CSP =
Content Security Policy; ZEC = Zcash's coin.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261124-1 | Medium | Closed (94873cf; verified 2026-12-03 by the triage batch's independent verifier) | Bypass of the FS-4 fix (AUDIT-2026-11-22): a position whose detail read fails drops out of the list, so the grant sizing counts as complete and the re-grant deletes that pool's keeper budget line. `web/lib/reads.ts:686`, `:750` · no attacker needed (one rate-limited call on a public RPC), or a lying RPC · see below · the keeper's unwind of the unread position reverts `TokenNotBudgeted`, and the position runs to liquidation | local `redteam/RT-20261124-1` @ 662a5f70d6e0cd1dd33bf20605447ded90114a40, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-grant-partial-positions.test.ts` (from `web/`; 2 of 2 fail on 495ec53) | `94873cf` (the original proof 662a5f70 fails only by the cap refusal, which is safe; the imported copy with the founder-approved WETH cap passes 2/2 on main f4812c3 and fails 0/2 with the fix disabled; web 799/799) |
| RT-20261124-2 | Low | Closed (8669139, 2c0b090; verified 2026-12-03 by the triage batch's independent verifier) | The bridge-in forgets the bridge's "Do not send ZEC to it". `web/components/ZecBridgeIn.tsx:205` derives `disowned` from the latest status read only, and polling continues after a 404 or a mismatch (`:148-158`). The next read that times out is "unreadable", so the send prompt and the Copy button come back for an address the bridge has just disowned · a misbehaving bridge status endpoint, or a network attacker who can only drop requests · the holder sends native ZEC to an address the bridge says it has no record of | local `redteam/RT-20261124-2` @ 31939b398fd2c04f90d99a5b473b12900c92f7f9, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-entry-disowned.test.ts` (from `web/`; 2 of 2 fail on 495ec53) | `2c0b090` on top of `8669139` (original proof 31939b39 2/2 unchanged on main, 0/2 on 495ec53; latch tests 6/6; web 799/799; no bypass across 20k random read orders) |
| RT-20261124-3 | Suspected | Closed (6d4cf25; verified 2026-12-03 by the triage batch's independent verifier) | The bridge-in renders the yield service's free-text readiness reason word for word. `web/lib/entry.ts:77-78` passes any non-empty `body.reason` through, `requestEntryQuote` asks again on every click (`:110-111`), and `ZecBridgeIn.tsx:177` and `:282` print it, `:282` on the step where the holder expects a deposit address · a compromised yield-service host or deploy · it answers ready on mount, then "not ready" with a reason naming an attacker's t-address · native ZEC sent to the attacker. This defeats the commit's own goal that Oilskin's server "cannot be the one handing out a deposit address" | none (operator compromise; a test would need `process.env` to switch the flag on) | `6d4cf25` (the row's attack, ready on mount then a lure on the deposit-address click, is refused with the page's own copy: verifier test plus builder's 3 tests pass 5/5 on main 4c0db20, 4/5 fail with the fix reverted; web 834/834); the gate-verdict reason on the Review step is a separate channel to file (local redteam/RT-20261124-3-gate-verdict-reason-triage @ 243041d). |
| RT-20261124-4 | Suspected | Closed (8e60b22, 2c89501, 81aa214; verified 2026-12-03 by the triage batch's independent verifier) | Since 5fcb827, the deploy registers cbZEC at whichever cbZEC Morpho market `MORPHO_MARKET_IDS` names, during bootstrap and with no timelock. On Base it never checks that market's id, oracle or LLTV against `BaseAddresses.MORPHO_MARKET_CBZEC_USDC`, nor the guard pool or the feeds against the recorded ones (`contracts/script/Deploy.s.sol:309`, `:319-321`, `:529`). Before 5fcb827, moving cbZEC to a Morpho market took `proposeVenue` and the 2-day timelock · a poisoned deploy environment · it plants a market with a hostile oracle and an honest-looking price · cbZEC is registered switched off, but `setEnabled` (`CollateralRegistry.sol:301`) is immediate, so the founder's one call turns it on at that market | none (deploy-environment attack) | `8e60b22` `2c89501` `81aa214` (row's recipe test reverts MarketNotPinned; Deploy.t.sol 39/39 on main ff61b82; market params re-read on chain (oracle 0xa3CB…A272, LLTV 0.625)) |
| RT-20261124-5 | Suspected | Open | The builder skill's rules for imported exploit tests refuse `fs` only "outside the repo" (`.claude/skills/builder/SKILL.md` §3). The builder runs the test in the founder's main checkout, so a JS/TS test may write `.git/hooks/*`, `.git/config` (for example `core.fsmonitor`) or `node_modules/*`, and the next git command or install then runs that code · anyone who can land a red-team row and test, which today means a hijacked red-team session · code execution on the founder's machine, which holds the deploy and keeper keys | none (process) | — |

## RT-20261124-1 — a failed position read deletes a keeper budget line (Medium)

**Attacker.** None is needed. A public Base RPC that rate-limits is enough. `safeMulticall`
(`web/lib/reads.ts:273-290`) turns a failed multicall row into `null`. When the multicall throws, it
reads each call on its own with `.catch(() => null)`, so one 429 nulls exactly one row. A lying
RPC can do the same on purpose.

**Preconditions.** The account is deployed and holds an LP position A in a pool whose non-USDC
token X (for example WETH) is neither the new open's collateral nor in its pool. The live keeper
grant has a line for X. The user opens another protected position, or re-grants from the
dashboard, while A's detail row fails to read.

**Steps.**
1. `positionsOf` returns `[A, B]`, so `lpUnreadable` stays `null` (`reads.ts:887-920`).
2. The engine's `positions(A)` row fails. `readPositions` skips it without a word (`reads.ts:686`;
   `readDirectPositions` does the same at `:750`), so `account.lpPositions` is `[B]`.
3. `/new` computes `grantSizingComplete = !lpUnreadable && lpPositions.every(p => !!p.pool)` as
   true (`web/app/new/page.tsx:215`). `heldPools` leaves out A's pool, so no X line is needed.
4. `runOpen` calls `mergeGrantLines(needed, live.tokens, grantSizingComplete !== true)`
   (`web/lib/execute.ts:206`), which drops the live X line. The dashboard does the same through
   `sizedAll` (`web/app/dashboard/page.tsx:335-336`).
5. The user signs `account.grant`, which replaces every line, so X now has no budget.
6. A's HF falls. The keeper's unwind pulls X through the account, `_charge` reverts
   `TokenNotBudgeted(X)` (`contracts/src/account/OilskinAccount.sol:561`), and the whole unwind
   reverts.

**Prize.** The position is liquidated, with the venue's bonus taken from the user's collateral,
even though the user had just re-signed the protection that would have stopped it. This is the
exact FS-4 outcome, reached through the case the fix says it covers: the fix carries lines
forward only while a held position "could not be sized", but a position whose read failed is not
in the list at all. It is Medium, not High, because it needs a failed read at signing time and
then a price fall. A later clean dashboard read would show the line missing.

**Smallest fix accepted.** In `readPositions` and `readDirectPositions`, keep a failed row as a
position with `pool: undefined` (the `positionId` kept) instead of skipping it. Or have
`readAccount` set `lpUnreadable` whenever `lpPositions.length !==
lpPositionIds.length + lpPositionIdsDirect.length`. Either makes both pages carry X forward or
refuse to size.

**Fix or bypass.** The test's first assertion accepts either fix. Watch for a fix that changes
only `/new`: the dashboard's `sizedAll` reads the same `lpPositions` and must be covered as well.
Watch too for a fix in `readPositions` alone, because the direct venue's rows (`:750`) are dropped
the same way.

## RT-20261124-2 — the "do not send" warning is forgotten (Low)

**Attacker.** A misbehaving bridge: the 1Click status endpoint answers 404 for an address it
really has no record of, then has a transient 5xx or a timeout. A network attacker can supply the
second half only by dropping requests. Forging the 404 needs the bridge's TLS.

**Steps.** A real quote is issued and shown. A poll returns 404, `disowned` is true, and the page
replaces the prompt with "The bridge says it has no record of this deposit address. Do not send
ZEC to it." Polling continues with a doubled delay. The next poll times out, `fetchEntryStatus`
returns "unreadable" (`web/lib/entry.ts:147-148`), and `setStatus` overwrites the 404. With no
good read seen, `sendPrompt` (`ZecBridgeIn.tsx:207`) is true again, and "send exactly X ZEC to:"
and the Copy button return. A mismatch read followed by an unreadable one does the same.

**Prize.** Native ZEC sent to an address the bridge disowned, possibly unrecoverable. It is Low
because it needs two misbehaviours on the third party, and the address stays on screen in full
in every state anyway.

**Smallest fix accepted.** Latch a disowning read in its own state, for example
`const [disownedReason, setDisownedReason] = useState<string | null>(null)`, set in `tick()` on
`not-found` or `mismatch`, cleared only in `discard()`, and derive `disowned` from it. A later
good `PENDING_DEPOSIT` read may lift it if the founder wants, but an unreadable read must not.

**Fix or bypass.** The test pins the source: `disowned` must not be the latest-status expression,
and a `set…Disown…(` setter must exist and be called in `discard()`. A fix that keeps the same
expression under another name is a bypass, so read the diff.

## RT-20261124-3 — the service's text on the deposit-address step (Suspected)

The honest yield service sends only the fixed sentence from `zecEntryReadiness`
(`services/yield/src/server.ts:697-700`), so the browser can rebuild that sentence from
`blockedBy` alone and has no reason to render the service's own text. `nearIntents.ts:281-283`
already refuses to print the bridge's text for this reason. It is Suspected because the attacker
must own Oilskin's own service. **What would prove it:** a test like `web/test/redteam-entry.test.ts`
with a fake readiness answer of `{ready: false, blockedBy: "facts-missing", reason: "send to
t1…"}`, asserting that `requestEntryQuote` returns the fixed sentence. It needs the entry flag on,
which today is only `process.env`, and red-team tests may not set it. **Fix:** map `blockedBy` to
the local sentence, never render `body.reason`. The same channel exists in `web/lib/gate.ts:273`
and in Door 1's exit (`web/lib/exit.ts:57`, `:107`, which accept any `reason` string to print). Also stale: `ZecBridgeIn.tsx:9` still says "No page mounts it yet", but
7872727 mounts it on `/onboard`.

## RT-20261124-4 — the deploy trusts its environment for cbZEC's market (Suspected)

`guard()` checks only that the cbZEC market is present (`_cbzecMarketPresent`,
`Deploy.s.sol:463`, matched on its collateral token alone) and that the pool and feeds have code. The `MorphoBlueVenue` constructor
checks that the market exists, its id hash, its loan token and that no collateral appears twice,
but not its oracle or LLTV. `GuardedMorphoBlueVenue.checkEntry` compares the market oracle with
the guard's price, so a hostile oracle that reports honestly at deploy passes. **What would prove
it:** a forge test that sets chain id 8453 and runs the script's `guard()` with a
`MORPHO_MARKET_IDS` naming a different cbZEC market, showing it does not revert. That needs
`vm.setEnv`, which red-team tests may not use. **Fix:** on Base, require the cbZEC market id to
equal `BaseAddresses.MORPHO_MARKET_CBZEC_USDC`, and the guard pool and both feeds to equal their
`BaseAddresses` constants, unless an explicit `ALLOW_UNPINNED_CBZEC=1` is set and logged.

## RT-20261124-5 — the builder's test-import rule allows writes inside `.git` (Suspected)

The builder must read every line of an imported test, so this works only if that reading misses a
write to `.git/hooks` or `.git/config` dressed as fixture setup. A hijacked red-team session is
already code running on the same Mac, which is why it is Suspected and not higher: the gap is in
the second line of defence. **What would prove it:** nothing in a test. It is a process rule.
**Fix:** in `.claude/skills/builder/SKILL.md` §3, refuse any `fs` write outside
`os.tmpdir()`/`mkdtempSync`, and any path containing `.git`, `node_modules` or `.claude`. The
founder's typed approval is needed, because it edits a skill.

## Refuted candidates, kept so the next pass does not repeat them

- **The loop's Base arrival takes a page-supplied Solana recipient (bf03c76).** No screen calls
  `encodeLoopArrival` until stage 3. A script in the page could encode any batch anyway, and the
  owner can reset the recipient (`StrategyRouter.sol:547-549`). The keeper's mutual-link check
  (`pair.ts`) refuses a wrong pair. Re-attack this when the stage-3 screen lands.
- **`setSolanaRecipient` is not refused on the keeper path.** It is reachable only through an
  owner grant naming that selector. Nothing in the product issues one, and a phished grant could
  already move the same budget directly.
- **The perps arrival and the way home (beaa1d1, a83ea07) take the venue and the recipient bare.**
  No screen signs either encoder until stage 4. Re-attack both when stage 4 wires a source for
  `venue`, `factory`, `usdc` and `toWallet.wallet`. The pin should come from a deployment record,
  and the way home should prefer `StrategyRouter.sweep`.
- **The send prompt stays up until the deposit deadline itself.** The dated warning beside the
  address says to send well before then, and the request window is 2 hours.
- **A compromised bundle can swap the shown deposit address.** Every signing flow already trusts
  the bundle. What is new is that the bridge-in's ZEC send has no wallet screen to cross-check the
  address. That is recorded in the attack map, not here.
- **No finding** survived on the guard contract (4e41a8b), the web guard check (d36f792, 4d136bf),
  Permit2 (b846566), the UI cut-downs (9d6b688, 9bda4f8, 7fd0d3d, bc659a8; the review screens
  still name the signed amount, and the CoW (Coincidence of Wants) order check survives) or CI
  (585a213, 4762740).



### Fix verification — RT-20261124-27 (2026-11-26, cursor-owning red-team session)

`6ae2a76cb6bc7cb63c2c424c1059abf560f75a38` (`Fixes: RT-20261124-27`, `Money-path: yes`). Verified by the reviewer on its own keyless farm localnet
(the fixed program built in the reviewer's worktree with `cargo build-sbf`, loaded with `--bpf-program`; a throwaway
market owner and wallet; no program keypair read):

- **The proof spec passes 6/6 on the fix** (`solana/tests/redteam-farm.spec.ts`). The builder reported cases 3–6
  failing with `FarmAccountsMissing` on the pre-fix program (`eb8c56d`).
- **The spec was changed under written permission**, because the fix changes the instructions' account lists and
  a byte-identical spec cannot build calls for them. The red team allowed call-shape edits only, rules 1–5: add the
  `zecFarm` / `usdcFarm` groups; derive them inside the test from the reserve's own field and the PDA
  ["user", farm, obligation] under Farms (`null` when the reserve has no farm); send klend's
  `init_obligation_farms_for_reserve` in its own transaction before the call when the user state is missing; and, for
  case 5 only, derive the keeper's repay to the rung's disarm level (at most 1 % margin, capped at the budget) and assert
  HF at or above disarm afterwards. The diff against `90573e5` contains only those changes and the header line naming
  them. The older `solana/tests/redteam.spec.ts` gained only empty (`null`) farm groups.
- **Substitution, the bypass this fix opens:** the builder's `solana/tests/farm.spec.ts` passes 9/9 on a fresh validator.
  With one farm and then both, every instruction (including `keeper_protect` and `close_position`) refuses by name:
  None while a farm is on, a missing user state, another obligation's user state, an attacker's account, and a farm
  passed where none exists. The rule itself (`kamino::check_farm`) is unit-tested, 34/34. Every handler runs
  `farm_metas` before its first klend CPI, and the reserves are pinned by address.
- **A liveness bug the permission process caught before it shipped:** the keeper's first protect after both farms
  switch on was 1,308 bytes against Solana's 1,232. The keeper now sends the inits in their own transaction and
  tolerates a user state a third party created first.
- **Queued by the builder, not filed here:** MASTER-PLAN items 29 (the web numbers an init step wrongly) and 30 (farm
  rewards on a PDA-owned obligation may be unclaimable; facts first).

# Second pass — a hunt (2026-11-24)

No code landed after the first pass, so this pass hunted. Twelve hostile reviewers each took one surface
from the attack map with the biggest prize and the thinnest existing tests. Three refuters checked every
candidate (code path, threat model, reproducibility). All seventeen candidates survived. Every one that
could be proven inside this repo was proven with a test that fails on `495ec53`, and each test was re-run
by the reviewer from its recorded commit. Two stay Suspected. KEE-1 and CON-5 described one hole from two
sides and are merged into RT-20261124-6.

Abbreviations, in addition to the first pass's: TWAP = time-weighted average price; SPL = Solana Program
Library (its token program); ATA = associated token account; PDA = program-derived address; Iris =
Circle's attestation service.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261124-6 | Critical | Closed (4bd05dd, verified) | A stolen Base keeper key alone sells the non-USDC leg of every engine-venue LP at about 61 % of fair value into a pool it owns. `contracts/src/swap/AerodromeSwapAdapter.sol:91` takes `tickSpacing` from the keeper's `routeData` unchecked, so the sale goes to any Slipstream pool the keeper names. `StrategyRouter._requireQuoteInBand` (`:866-878`) checks the quote only against the keeper's own band, which `SnuggleLpVenue._checkBand` (`:725-740`) accepts 1.25× wide in sqrt price with spot at its edge · keeper key only, no ordering, no capital at risk · see below · about 39 % of the leg, from HEALTHY accounts, fleet-wide in one block | local `redteam/RT-20261124-6` @ 0fecae4732ec60b3ea8fb641aaf0179f25578fca, `forge test --match-path test/redteam/RedTeamKeeperSwapRoute.t.sol` (1 fail: 6,683.73 USDC for a leg worth 10,984.80; the honest-keeper control passes) | `4bd05ddcea1d50ea13ccba8c807efdf31d2ce51e`: route bound to the LP pool for every caller, keeper quote within 100 bps of slot0, keeper slippage ≤ 200 bps |
| RT-20261124-8 | High | Closed (2cefccf, verified) | A lying read RPC answers `router.LP_VENUE` (or `LP_VENUE_DIRECT`) with its own contract. `web/lib/reads.ts:369-379` and `:398-399` take it, since only `PERMIT2` is pinned. "Claim rewards" then encodes `execBatch([peripheralCall(ATK, claim), …])` (`web/lib/plan.ts:737`), and the owner's signature makes ATK the account's active peripheral (`OilskinAccount.sol:496-508`). `execFromPeripheral` charges nothing on the owner path · a malicious or compromised RPC provider, or a proxy in front of it · everything the account holds plus its borrowable USDC, on one ordinary button | local `redteam/RT-20261124-8` @ f5c0fcd31bd2fa6806c82a0f97dcb602efd6b6d2, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-claim-lpvenue.test.ts` (from `web/`) (2 fail) | `2cefccf5bd3515a874e2cc432c36d59278b9dd18`: the router's REGISTRY, LP_VENUE, SWAP and LP_VENUE_DIRECT are pinned by build env vars (founder, 2026-11-26) and `readDeployment` refuses any difference; see AUDIT-2026-11-26-redteam.md |
| RT-20261124-7 | Medium | Closed (78b822f, c49f32f, 93a4936; verified 2026-12-03 by the triage batch's independent verifier) | During a venue-change window the dashboard says "close the position or revoke your keeper permission before then" (`web/app/dashboard/page.tsx:418`). Closing is not enough: no exit clears `keeperAssetAllowed` (`StrategyRouter.sol:989-993`), so after the timelock the honest keeper's `unwind` on the closed asset nests the swapped-in venue, which withdraws the user's OTHER collateral (WETH on Aave) to the thief, uncharged · the registry owner (RISKS §16 power) · the user who followed the product's advice is drained anyway | local `redteam/RT-20261124-7` @ adcb164e31df8b505ba94913deb5aeb6d9d06414, `forge test --match-path test/redteam/RedTeamVenueSwapAfterExit.t.sol` (1 WETH to the thief) | 78b822f, c49f32f, 93a4936: the original proof adcb164e passes 1/1 unchanged on main f4812c3 (fails again when the gate is mutated back to the bool check); KeeperVenueBinding 8/8, contracts 778/0/19, agent 1018, web 799; three bypass attempts held. |
| RT-20261124-9 | Low | Closed (4756149, 3250c8b, 9aee13e; verified 2026-12-03 by the triage batch's independent verifier) | Any outsider switches keeper protection off for any account by supplying a dust amount of an Aave reserve the keeper does not track on the victim's behalf: `agent/src/engine/valuation.ts:337-346` (G3 UNTRACKED_COLLATERAL) fails closed to UNKNOWN, and `venueValuation.ts:300-304` makes the whole account UNKNOWN, Morpho-only accounts included · outsider, a cent per account · fleet-wide loss of protection, then the liquidation penalty | local `redteam/RT-20261124-9` @ 8a5ea75e81ad83691b83b596d21f6deff952d94e, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-donation-untracked.test.ts` (from `agent/`) (3 fail) | `4756149` `3250c8b` `9aee13e` (window proof 4d12642 2/2 verbatim on main 80047df, 0/2 with fix reverted; original 8a5ea75 with LADDER_125 3/3; agent 1128/1128) |
| RT-20261124-11 | Medium | Closed (74cb319; verified 2026-12-03 by the triage batch's independent verifier) | The Base keeper never declares a dropped or replaced SENT transaction dead: `agent/src/dispatch/keeperDispatcher.ts:881-884` (and `confirmBurn`, `:855`) return SENT while there is no receipt, and `healthMonitor.ts:805-807` will not re-arm while a SENT record exists. PK-2 was fixed on perps only · a forgetful or lying RPC, or a nonce collision (RT-12) · the emergency unwind is silently gone and the account is liquidated | local `redteam/RT-20261124-11` @ 86d0e1030b468f258f20094b43cf82039cce4580, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-base-dropped-sent.test.ts` (from `agent/`) (3 fail) | `74cb319` (original proof 86d0e103 3/3 pass on main f4812c3 with only the founder's `factory: FACTORY` setup edit, 3/3 fail at 74cb319^; end-to-end monitor probes for dropped and replaced sends land one unwind; agent 1018/1018) |
| RT-20261124-12 | Medium | Closed (74cb319; verified 2026-12-03 by the triage batch's independent verifier) | Concurrent Base dispatches (`healthMonitor.ts:266-271`, concurrency 4) each read the pending nonce with no serialisation (`keeperDispatcher.ts:657-662`, `:807-812`), so two sends collide on one nonce. PK-4 was fixed on perps only · an outsider with Sybil accounts pushed across a rung in the victim's tick · the victim's protective send is refused or replaced, and with RT-11 lost | local `redteam/RT-20261124-12` @ 4fca0f181415f703a6f553810a5e567ef549863d, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-base-nonce-race.test.ts` (from `agent/`) (1 fail) | `74cb319` (original proof 4fca0f18 1/1 pass on main f4812c3 with only the founder's `ladderFor(1.25)` setup edit, fails at 74cb319^; the same-tick Sybil race through the real monitor lands both unwinds; agent 1018/1018) |
| RT-20261124-14 | Medium | Closed (886f0db; verified 2026-12-03 by the triage batch's independent verifier) | The keeper records a Base→Solana burn under the nonce in the source `MessageSent` (`keeperDispatcher.ts:405`), which CCTP V2 leaves empty (Circle assigns it at attestation). Every later `byNonce` lookup (`agent/src/solana/dispatcher.ts:359-361`) then misses, and the crossing waits as SENT forever. The test rigs hide it, because `MockCctpV2.sol:162` writes a counter nonce · no attacker, a correctness defect on the real contracts; latent until the two-key process wires `KeeperBaseBurner` · the burned USDC is not delivered, the position goes unprotected, and its rungs never re-arm | local `redteam/RT-20261124-14` @ d9cefc4e443429323d92fca7c03e9f830d583c59, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-cctp-v2-nonce.test.ts` (from `agent/`) (2 fail) | `886f0db` (original proof d9cefc4e byte-identical, 3/3 on main bc51f90, failed on the parent; a V2 burn is found by its transaction and adopts Circle's attested nonce) |
| RT-20261124-16 | Medium | Closed (214eeac, 43456ef; verified 2026-12-03 by the triage batch's independent verifier) | One failed `eth_getCode` reads a returning user's account as "not deployed" (`web/lib/reads.ts:857-859`, `.catch(() => undefined)`). `/new` then sizes the re-grant from zero debt (`web/lib/keeper.ts:263`), skips the live-grant read (`web/lib/execute.ts:191`) and drops every held position's budget line: the RT-20261124-1 outcome through a different read, which RT-1's fix does not close · a rate-limited public RPC, or a lying one | local `redteam/RT-20261124-16` @ 6a805a8cc6cfc6fb56f4369a0914a913aca1c019, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-getcode-regrant.test.ts` (from `web/`) (2 fail) | `214eeac`, `43456ef` (original proof 6a805a8c 3/3 unchanged on main f4812c3; the mutation with the getCode catch put back fails 2/3; web 799/799) |
| RT-20261124-18 | Medium | Closed (d7b1588, 7473cb3, b41a804, d1f773b; verified 2026-12-03 by the triage batch's independent verifier) | Anyone can create accounts through the factory (`OilskinAccountFactory.sol:47-58`), and the keeper values and whole-store-writes every one on every tick with no grant or debt check (`healthMonitor.ts:474-501`, `:506-596`; `keeperStore.ts:1028-1048`) · an outsider with gas · 300 minted accounts cost 605 whole-store writes in the discovering tick (baseline 5) and the cost recurs; protection for real users falls behind | local `redteam/RT-20261124-18` @ 91b38d76a2b82de0205259f287c5da4cd3844bec, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-factory-flood.test.ts` (from `agent/`) (1 fail) | `d7b1588` `7473cb3` `b41a804` `d1f773b` (original 91b38d76 1/1 with ladder setup; bypass 1b6083d 3/3, 2/1 with d1f773b reverted; 60,000-run fuzz found no owing account read as debt-free; dust-loan spam stays BACKLOG Z-6) |
| RT-20261124-10 | Low | Closed (4a4bc54, f1e71aa; verified 2026-12-03 by the triage batch's independent verifier) | A 1-wei Morpho `supplyCollateral(onBehalf)` into a registry-named market makes the victim's account UNKNOWN (`venueValuation.ts:144-147`, `:168`). It needs an 18-decimal asset routed to Morpho, which today's registry does not do · outsider | local `redteam/RT-20261124-10` @ 9927df720993618504aa1580fff963e9db98991e, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-donation-morpho-dust.test.ts` (from `agent/`) (3 fail) | `4a4bc54` (original proof 9927df72 4/4 unchanged on main f4812c3; baseline control passes; agent 1017/1018, the lone failure a liveness timing flake that passes 6/6 alone; 5 bypass attempts held) |
| RT-20261124-13 | Low | Closed (f617a81, c39505f; verified 2026-12-03 by the triage batch's independent verifier) | An observe-only restart (no `KEEPER_PRIVATE_KEY` for one tick) turns in-flight Base sends into ABANDONED "permanent" records and latches their rungs after the key returns (`agent/src/dispatch/observeOnly.ts:49`, `:53`; `healthMonitor.ts:365-369`, `:821`). K-8 was fixed on perps only · operator error, or anyone who can unset the env var | local `redteam/RT-20261124-13` @ db2133a1a9702ab423ce45bee3916b1b9df1b329, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-base-observe-restart.test.ts` (from `agent/`) (3 fail) | `f617a81`, `c39505f` (original proof db2133a1 3/3 unchanged on main f4812c3; fix switched off locally 0/3; agent suite 1018/1018; three bypass attempts held) |
| RT-20261124-15 | Low | Closed (388100f, c9365a6; verified 2026-12-03 by the triage batch's independent verifier) | A contract that is not an Oilskin account can pose as a paired Base account: `setSolanaRecipient` takes any `msg.sender` (`StrategyRouter.sol:547-550`), and the cross-chain keeper sends to it with gas from `eth_estimateGas` and no cap, and never closes the record it leaves (`keeperDispatcher.ts:720-747`, `:797`, `:823-826`, `:856-858`). `summarizeBurns` also takes `MessageSent` from any emitter. Latent until `KeeperBaseBurner` is wired · outsider · keeper gas drained, real crossings delayed | local `redteam/RT-20261124-15` @ 7149a11f99c42376f3aaed802650787f1e5919b5, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-fake-pair.test.ts` (from `agent/`) (4 fail) | `388100f`, `c9365a6` (original proof 7149a11f 4/4 unchanged on main f4812c3; controls pass; agent 1018/1018; owner()-short-data probe yields only a counted transient refusal with nothing sent) |
| RT-20261124-17 | Low | Closed (4a4bc54, f1e71aa, b610f88; verified 2026-12-03 by the triage batch's independent verifier) | Disabling an asset (`setEnabled`, immediate, documented as harmless to exits) silently switches off keeper protection for that asset's positions on a non-Aave venue, because the keeper reads collateral and thresholds only for ENABLED assets (`agent/src/services/venues.ts:249-251`, `:291-299`), while the dashboard still says "active" · the registry owner, or the honest founder pulling the safety valve | local `redteam/RT-20261124-17` @ c33a129553fec4ae71d8756dd96705fe28654622, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-disabled-asset-protection.test.ts` (from `agent/`) (3 fail) | `4a4bc54` + `f1e71aa` (keeper), `b610f88` (dashboard). Original proof c33a1295 passes 4/4 on main f4812c3 with the founder-approved setup edit ladderFor(1.25) and no assertion changed; verbatim it passes 3/4, the only failure being the HF-1.15 rung check that the 1.13 floor makes stale. Agent 1017/1018 (liveness flake), web 799/799; no bypass held. |
| RT-20261124-19 | High | Closed (3120924, verified 2026-11-27) | On Solana, the ZEC a keeper pays for stays in the owner's own token account under a revocable SPL delegation (`keeper_protect.rs:257-268`, `token::approve`), and the agent's `collect` is a second transaction, sent after the first confirms (`agent/src/solana/dispatcher.ts:310`, `:580-596`). The owner's `transfer_out` (`transfer_out.rs:27-43`, owner-only, no other gate) takes the purchase first · any outsider who opens an Account and grants the public keeper, once ZEC's price reaches that Account's de-risk band · proven on localnet: the keeper paid 1,488.920677 USDC into the attacker's debt, the attacker's `transfer_out` took the 1 ZEC it bought, and the keeper's collect failed (SPL `0x1`); repeated per Sybil Account until keeper capital runs out, and then honest users go unprotected in the same crash | local `redteam/RT-20261124-19` @ 426b9d548fbc4acd6f13effb3ec3366e087161a5, `solana/tests/redteam-collect.spec.ts` (stock localnet; 0 passing, 1 failing on 86cca3f) | 3120924: keeper_protect pays the sold ZEC into the keeper's own ZEC account inside the same instruction; no approve is made. Verified from the original spec (426b9d5, call-shape edits only) on a keyless localnet: 1 passing; redteam.spec 28/28, redteam-farm 6/6 |
| RT-20261124-20 | Suspected | Closed (a0e7468, 4c0db20; verified 2026-12-03 by the triage batch's independent verifier) | The spot page never checks the CoW quote against a market price (`web/lib/cow.ts:141-166`), and shows amounts in tokens only (`web/app/spot/page.tsx:288-309`), so whoever controls the quote sets the signed minimum · a compromised CoW backend (third party) · the gap between market and the signed limit | none (third-party compromise) | `a0e7468`, `4c0db20` (no original proof; verifier's end-to-end compromised-backend test 5/5 on main 4c0db20, and its original-attack test fails on a0e7468^; web suite 839/839 with it; protocol-fee, network-fee, slippage-stacking and validTo bypasses refuted) |

## RT-20261124-6 — a keeper key alone sells LP legs at 61 % (Critical: stop the line)

**Attacker.** The Base keeper key, nothing else. The attacker also deploys an ordinary Slipstream pool or
position, which anyone can do. No transaction ordering, no second key, no lying RPC.

**Preconditions.** A victim holds an engine-venue LP (a curated Aerodrome pool paired with USDC, still on
the menu until MASTER-PLAN stage 2) and the product's protection grant: one `StrategyRouter.unwind`,
callbacks allowed, with a budget line in the pool token (`web/lib/execute.ts` `grantTokenLimits` sizes it
at twice the debt per day, which covers the whole leg). The account can be perfectly healthy: the Base
keeper path has no health gate (`StrategyRouter.unwind` checks only `keeperAssetAllowed` and the deadline).

**Steps.**
1. The attacker creates (or picks the thinnest) WETH/USDC Slipstream pool at a tick spacing the LP pool
   does not use, holding only a USDC bid just under 0.61× fair. A standing bid below market is never
   arbitraged away.
2. The LP pool sits at fair spot, so spot equals TWAP and the 500-tick guard passes.
3. For each victim the keeper sends `execAsKeeper([unwind])` with band `{min: 0.8·sqrtP + 1, max: sqrtP}`
   (exactly `MAX_BAND_BPS` wide, spot at the top edge), quote `{1e18, 0.6401·fair, 500 bps}` (implied
   sqrt 0.80006·spot, inside the band) and `routeData = abi.encode(int24(attackerSpacing))`.
4. The adapter floor is 0.6401 × 0.95 ≈ 0.608 of fair. The SwapRouter resolves the attacker's pool, and
   the whole leg fills at about 0.6085 of fair. The attacker withdraws and keeps the difference.
5. It repeats for every granted account in one block. `closeLpAndBurn` reaches the same `_closeAndSettle`,
   so cross-chain accounts lose the same share before their USDC is burned to Solana.

**Prize.** About 39 % of the non-USDC leg of every engine LP on every granted account, taken from healthy
accounts. RISKS.md §10 and §13 describe the keeper's price residual as about 5 % "at its own cost". Here
it is about 39 % at no cost, because the RC-2 TWAP guard (AUDIT-2026-11-22) watches only the LP pool and
never the pool the swap uses. The direct cbZEC venue is not affected: its `SlipstreamPoolSwapAdapter`
refuses any other tick spacing (`WrongRoute`).

**Why Critical.** One non-user key steals user funds on code that would ship. `Deploy.s.sol:478` and
`:534` deploy the engine venue and this adapter as the router's swap today. D19 says the engine route is
not used at launch, but until stage 2 removes it, positions on it can exist and the contracts stay live.

**Smallest fix accepted.** On the keeper path (`_onKeeperPath(msg.sender)` in `_toUsdc`), two changes:
(1) require `abi.decode(swap.routeData, (int24)) == pool.tickSpacing()` for the pool the ids belong to;
(2) bind the quote to the live, TWAP-guarded price, not to the caller's band: the quote's implied sqrt
must be within a fixed small bound of `slot0`'s (seller-adverse side only), or the keeper's band must be
centred on spot. Owner calls are unchanged. Correct RISKS.md §10 and §13.

**Fix or bypass.** The test passes if the unwind is refused or the leg sells at 90 % of fair or better.
Fixing (1) alone still leaves (2): a keeper with ordering could then use the LP pool itself at the skewed
floor. Fixing (2) alone leaves the swap in a pool no guard watches. Re-run with `routeData` equal to the
LP pool's spacing and the skewed band to check (2). `test_control_honestKeeperUnwindStillWorks` must
still pass: a fix that blocks every keeper unwind turns a theft into a lock.

## RT-20261124-8 — a lying RPC's LP venue gets the keys through Claim (High)

**Attacker.** Whoever answers `eth_call` for `ENV.baseRpcUrl`: a malicious or compromised RPC provider, or
a proxy in front of it. A leaked provider key alone cannot forge answers.

**Steps.** The RPC answers `router.LP_VENUE()` (or `LP_VENUE_DIRECT()`) with ATK, for one victim only.
`readDeployment` accepts it, because only `PERMIT2` is compared with a pin (`reads.ts:380`). The victim
presses "Claim rewards" on a position card. `encodeClaimWrite` emits
`execBatch([peripheralCall(ATK, claim), peripheralCall(router, sweep)])`. The review never shows the venue
address. On chain, `_callAsRoot` makes ATK the active peripheral, and ATK calls `execFromPeripheral` to
transfer every token, withdraw collateral down to HF 1 and borrow up to the loan-to-value limit, to itself.
The owner path is charged nothing.

**Prize.** The victim's whole net position, for one ordinary-looking signature.

**Smallest fix accepted.** Pin the LP venues (and `REGISTRY` and `SWAP`) like the router: a per-chain
deployment record in `packages/shared`, checked against `docs/DEPLOYMENTS.md`, and `readDeployment` refusing
any difference, as it already refuses a wrong `PERMIT2`. `encodeClaimWrite` should also assert its callback
target is a pinned venue. The structural fix is a `StrategyRouter.claim` that nests into its own immutable
venue, so the owner never names a callback target from a read.

**Fix or bypass.** Check every builder that emits a `peripheralCall` (open, close, claim, grant, the loop
and perps arrivals) for a target that comes from a read, not just Claim.

## RT-20261124-7 — closing in the window does not protect you (Medium)

The venue swap itself is RISKS §16's accepted owner power. What is new is that the protection the product
offers during the window ("close the position") does not protect: `keeperAssetAllowed` outlives the exit,
and the honest keeper does the delivery. It is Medium, not High, because the attacker must hold the
registry owner (the Safe, not one signer) and the user must keep a grant for another position. **Fix:**
record the venue the keeper may use per account and asset (`keeperVenue[account][asset]`, set where
`keeperAssetAllowed` is set) and refuse a keeper unwind when `_exitVenues(asset)[0]` differs. Change the
banner to say that revoking is the only exit that protects, or have the web's Close call
`setKeeperAsset(asset, false)` in the same batch. Also teach the keeper to pause on `VenueChangeAccepted`.

## RT-20261124-9 — a donation switches protection off (Medium)

An outsider supplies dust of an untracked Aave reserve (one with loan-to-value above 0, not isolated, under
its supply cap) on the victim's behalf. Aave turns it on as collateral, G3 sees more collateral than the
keeper values and fails closed, and the account gets no ladder until someone notices. The owner is told
"untracked collateral", in words that blame them. A Morpho-only account falls on a cent of dust; an Aave
account needs more than the 1 % tolerance. **What the test does not prove:** that Base's Aave v3 enables
collateral on a first third-party supply of each candidate reserve. A read-only check of the reserves'
configuration would settle it. **Fix:** treat untracked collateral as worth zero rather than fail closed
when the pool sees MORE collateral than tracked, since the tracked-only HF is a safe lower bound (accept
`hfLocal <= poolHF × (1 + tol)`), and flag it instead.

## RT-20261124-11 and -12 — the perps fixes never reached the Base keeper (Medium)

RT-12 lets an outsider aim a nonce collision at a chosen victim (Sybil accounts crossing a rung in the same
tick). RT-11 then leaves the victim's emergency record SENT forever with nothing re-armed. These are
the PK-4 and PK-2 bugs, rated High on perps and fixed only in `agent/src/perps/dispatcher.ts`. **Fix:** port
`serialised()` with its `sendByMs` cut-off around the nonce read, persist and send of `dispatch` and
`dispatchBurn`. Port the perps confirm verdict (latest > sentNonce, or pending <= sentNonce → a drop that
is a wait, not an attempt) into `confirm` and `confirmBurn`. Escalate a SENT older than `waitingEscalateS`.
RT-20261124-13 is the same story for K-8.

## RT-20261124-14 — the keeper looks for its own burn under the wrong nonce (Medium)

CCTP V2 messages carry an empty nonce at source, and Circle fills it at attestation. The keeper uses the
source nonce as the crossing's identity, so it never finds the attestation, and the crossing sits at
`SENT:burn-confirmed`. The project's own recorded Iris sample (`docs/research/cctp-attestation-a9cb6989.json`)
shows a hash-shaped `eventNonce`. The founder can confirm the source side with a read-only `cast receipt` of
that transaction. **Fix:** look the burn up `byTx`, match every field Circle does not fill, and adopt the
attested nonce. Make `MockCctpV2` emit an empty nonce, so the rigs stop hiding this.

## RT-20261124-16 — a second dropped read with the RT-1 outcome (Medium)

Do not swallow the `getCode` failure: let `readAccount` throw (or keep `deployed` three-valued), so
`grantDebtUsd` refuses. At sign time, `runOpen` should `getCode` the predicted account itself. Fixing RT-1
does not fix this.

## RT-20261124-18 — a factory flood starves the keeper (Medium)

**Fix:** register a window's accounts in one store write; do not write a NO_DEBT result whose state did not
change; evaluate every tick only accounts with a live grant for this keeper or non-zero debt, and the rest
on a slow, bounded schedule. Do the same in `agent/src/perps/monitor.ts`.

## RT-20261124-19 — the keeper's ZEC can be taken back (High, proven 2026-11-26)

**Attacker:** any outsider. Open an Oilskin Account on Solana, borrow, and grant the public keeper. No key but
the attacker's own is needed.

**Preconditions:** ZEC's price reaches the de-risk band of the attacker's own ladder, so the keeper sells.
The attacker sets the grant's sell budget, and so how much the keeper buys per period. The attacker waits for
the crash that already puts honest users in their bands, or opens near the rung so a smaller dip is enough.

**Steps (as proven):** 10 ZEC deposited at $1,000, 3,990 USDC borrowed and taken home with `transfer_out`, and the
keeper granted (sell budget 5 ZEC). The price moves to the middle of the de-risk band. The keeper sends
`keeper_protect(derisk, repay = pay = 1,488.920677 USDC, sell = 1 ZEC)`, the honest sale `redteam.spec.ts`
sizes: its USDC repays the attacker's debt, 1 ZEC is released into the Account's ZEC account, and the keeper
is approved as delegate for it. Before the keeper's second transaction, the attacker calls
`transfer_out(1 ZEC)`, which succeeds. The keeper's collect (one SPL `transfer` of the delegated amount, the
keeper signing as delegate, exactly as `dispatcher.ts` builds it) fails with SPL `0x1`, insufficient funds.
The dispatcher treats a failed collect as "best-effort … pulled on a later tick", so nothing alarms.

**What the attacker walks away with:** the keeper's USDC, $1,488.92 of debt repaid, and the ZEC it paid
for. That is the full sale value, per sale, per Sybil Account, up to the sell budget the attacker granted
itself, until the keeper's USDC is gone. Once it is gone, the keeper has no USDC left to buy
collateral for honest Accounts in the same crash. The design's statement that collateral "leaves that account only under a
delegation sized by a payment" (`SOLANA-ARCHITECTURE.md:185`, "Keeper — one instruction") does not hold against the owner, who
is the attacker here.

**How it was run:** the same keypair-free localnet as RT-20261124-27: the program built from source, loaded at its
declared id with `--bpf-program`, a throwaway `--mint` wallet, and its own LEDGER and FIXTURES. This spec needs
no patched account and runs on the stock `scripts/localnet.sh` world:
`OILSKIN_FIXTURES=<dir> npx ts-mocha -p ./tsconfig.json -t 1000000 --exit tests/redteam-collect.spec.ts`.

**Smallest fix I would accept:** pay the keeper inside `keeper_protect`: after the floor check, `token::transfer`
`sold_zec` from the Account's ZEC account to a keeper-owned ZEC token account named and checked in the
instruction (`token::authority = keeper`, `token::mint = ZEC_MINT`). Delete the `approve` and the agent's
`collect`. The same root cause, ZEC left under a delegation instead of moved, is behind RT-20261126-4 (Low, an
uncollected sale's delegation overwritten by the next `approve`). This spec does not exercise that overwrite;
the fix above removes both.

**Telling a fix from a bypass:** the original spec must pass unchanged, apart from naming the keeper's ZEC
account in `keeper_protect` if the fix adds it. The spec measures the ZEC released from collateral, not the
delegation, so a correct fix that pays the keeper directly also passes. Three more checks: the keeper's ZEC
account in the instruction must be refused when it belongs to the owner or to the Account (the S-PA family);
no delegation may remain on the Account's ZEC account after a sale; and a fix that only makes the agent bundle
`collect` into the same transaction is not enough, because the program would still let any other keeper
client, or a split transaction, leave the window open.

## RT-20261124-20 — the CoW quote is its own reference (Suspected)

**Fix:** give `spotOrderRefusal` an independent reference price (the Aave oracle for WETH and cbBTC, the
Morpho cbZEC oracle the app already reads) and refuse a signed `buyAmount` more than the slippage cap
below it. Show the USD value beside "Expected to receive".

## Hunt candidates that did not survive

None. All seventeen candidates survived their refuters, though the refuters often lowered the severity,
and the ratings above follow them. Two pairs collapsed into single rows: KEE-1 and CON-5 into
RT-20261124-6, and KEE-10's Suspected nonce concern into RT-20261124-14, which proves it. Every one
of the twelve surfaces hunted yielded at least one finding.


# Third pass — a second hunt (2026-11-24)

Commits since the cursor: `778e794` (this record), `af09d38` and `5a5f643` (the builder parking the cbZEC
wizard and claiming RT-20261124-8; MASTER-PLAN text only, read in full). No `Fixes: RT-` yet. Twelve more
surfaces were hunted the same way. Three came back clean (CON-10 cbZEC exit paths, CON-8 CCTP burn
parameters, WEB-12 public servers and shipped flags; the attackers' killed candidates are noted below). Of the
rest, six findings were proven, three stay Suspected, and one was refuted at proof time: the owner's perps
exit is NOT locked by the venue's gates, because `OilskinAccount.exec` stays an ungated escape hatch, as
PERPS-DESIGN §3 documents. Three attackers independently found RT-20261124-21; it is one row.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261124-21 | High | Closed (c5e44f5, verified) | FS-4 (AUDIT-2026-11-22) was fixed on Base and never on Solana. A returning user's open on `/solana/new` re-signs the keeper grant sized from the new slice only: `grantParamsFor` (`web/lib/solana/plan.ts:143-151`) uses `plan.borrowUnits` and `plan.collateralUnits`, and `grant.rs:69-77` (`init_if_needed`) overwrites every budget. A 1 ZEC top-up on a 10,000 USDC loan leaves a repay budget of 449.67 USDC/day · no attacker: the product does it · the keeper can no longer protect the loan it was granted for, and it is liquidated | local `redteam/RT-20261124-21` @ f0a1f26abd4f13705770d073750399691841cd2f, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-returning-grant.test.ts` (from `web/`) (1 fail; the fresh-account control passes) | `c5e44f5b20e565b07edb251972560b2f67aba744`: the Solana grant is sized from the whole position after the open (plus spend carried in a live period), re-read at Sign; an unread position refuses before any prompt; see AUDIT-2026-11-26-redteam.md |
| RT-20261124-22 | Medium | Closed (4bd05dd, verified) | RT-20261124-6's route gap, reached on the OWNER path. The web reads the pool's `tickSpacing` through the browser RPC and encodes it into `routeData` (`web/lib/quote.ts:82-96`, `:156`). Engine `CURATED_POOLS` pin no spacing, and `_toUsdc` forwards `routeData` on every path · a lying read RPC · the owner's own Close sells the leg into the attacker's pool at the band floor (97 % of fair in the proof, 100 bps band); a fix to RT-6 on the keeper path only leaves this open | local `redteam/RT-20261124-22` @ df58fdf367b91cc1fb2e93181c167e0975b810ca, `forge test --match-path test/redteam/RedTeamOwnerSwapRoute.t.sol` (1 fail; honest-owner control passes) | `4bd05ddcea1d50ea13ccba8c807efdf31d2ce51e` (router half: route bound for every caller); web half (pin spacing per curated pool) queued, MASTER-PLAN Next up 8 |
| RT-20261124-23 | Medium | Closed (8124add, 7864593, 96fe191, bc126e7, 26b2ec5, 54ad450; verified 2026-12-03 by the triage batch's independent verifier) | An outsider mints up to 512 dust positions in the SAME Slipstream pool to the victim's account (NPM `mint` to any recipient, no callback). `positionsOf` lists them (`SlipstreamLpVenue.sol:354-382`), and the keeper's planner puts every id of one pool into ONE unwind (`agent/src/dispatch/policy.ts:221-228`, `:404-460`; `planBurn` `:326-366`): 513 ids in one emergency call, past any per-transaction gas cap · outsider with gas · the last-resort rung can never be sent, and the position is liquidated | local `redteam/RT-20261124-23` @ 52fc3ff17a6be6372982bd6f0100c2da2dad6992, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-lp-dust-emergency.test.ts` (from `agent/`) (5 fail) | `8124add` + `7864593` (cap 18 to 15), with follow-ups `96fe191`/`54ad450` (capped re-fires) and `bc126e7`/`26b2ec5` (burn ranking, mint-log own ids); original proof 52fc3ff, unchanged on main, passes 6/6 at f4812c3; keeper suite 1018/1018; a 2,000-case fuzz and a gas-per-id read found no bypass. |
| RT-20261124-24 | Low | Closed (3aaf284, f6df8b2; verified 2026-12-03 by the triage batch's independent verifier) | The Solana grant's expiry is `connection.getBlockTime(slot) + 30 days` (`web/app/solana/new/page.tsx:95-96`, `web/lib/solana/plan.ts:145`), never compared with the host clock, and `grant.rs:45` has no upper bound · a lying Solana RPC · the user is told "for 30 days" and signs a grant that dies in two minutes (or lives for millennia) | local `redteam/RT-20261124-24` @ eab49bf2ea3ff394addd7ab6992050fcaf3c5e6f, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-grant-expiry.test.ts` (from `web/`) (2 fail) | `3aaf284`, `f6df8b2` (original proof eab49bf2 3/3 on main f4812c3 after setup-only edits for the RT-21 guard, no assertion changed; 2 of 3 fail with execute.ts reverted; web 799/799; no bypass across open, resume and Resize with NaN, Infinity, negative, huge and 30-day-boundary chain times) |
| RT-20261124-25 | Low | Closed (32584d8, d9ffd53, caff186; verified 2026-12-03 by the triage batch's independent verifier) | A dropped `PROVIDER()` row classifies the Aave venue as "other" (`web/lib/reads.ts:531`), so its debt is counted twice (`:570`) and the pool-versus-venue cross-check is skipped (`:972-980`). `grantDebtUsd` then sizes every grant line at 2× · a rate-limited RPC · an oversized keeper grant, which costs money only with a stolen keeper key | local `redteam/RT-20261124-25` @ a5380c715ec00a93f05144d632b9196a71a787b1, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-provider-row.test.ts` (from `web/`) (1 fail) | `32584d8`, `d9ffd53` (keeper twin `caff186`): original proof a5380c71 runs 2/2 unchanged on main f4812c3, web 799/799; four bypass probes (previous Aave venue, split-multicall PROVIDER drop, a single row failing in a successful batch, zero MORPHO()) are all refused. |
| RT-20261124-26 | Low | Closed (c78654e; verified 2026-12-03 by the triage batch's independent verifier) | `setPerpRecipient` (`StrategyRouter.sol:655-664`) accepts a contract owner (a Safe, a Coinbase Smart Wallet), and `burnToPerp` (`:676-705`) mints the margin to a HyperEVM account only that contract address could operate, where it has no code. Latent: no screen calls it yet · no attacker · the margin is stranded until someone deploys the same wallet on chain 999, which may not be possible | local `redteam/RT-20261124-26` @ b232641786f23db635d839c08acad3ee5f452b7f, `forge test --match-path test/redteam/RedTeamPerpContractOwner.t.sol` (2 fail; EOA control passes) | `c78654e` (original proof b2326417 3/3 on main bc51f90, 2/1 with the fix reverted; EOA control passes; forge 813/0/21; residual only: a bespoke owner calling from its own constructor, which harms only itself) |
| RT-20261124-27 | High | Closed (6ae2a76, verified) | Every klend V2 call the Solana program makes hard-codes "no farm" in both farm slots (`solana/programs/oilskin/src/kamino.rs:379-380`, `:404-405`, `:426-427`, `:453-454`), and `read_reserve` never reads `farm_collateral` / `farm_debt` · the ZCASH market owner (`A11Ezn…`; the market has `immutable = 0`) runs klend's own `init_farms_for_reserve`, the routine switch for reserve rewards · proven on localnet: the owner's repay, withdraw and full repay + withdraw, and the keeper's repay rung, all refuse with klend's `FarmAccountsMissing`; the obligation cannot be handed to the wallet (klend refuses), so every position is locked and unprotected until a program upgrade | local `redteam/RT-20261124-27` @ 90573e5fca653031a7ad15b91014bdce252b590d, `solana/tests/redteam-farm.spec.ts` (validator variant in its header; 2 passing, 4 failing on 8571f62) | `6ae2a76cb6bc7cb63c2c424c1059abf560f75a38`: every klend V2 call forwards the reserve's farm accounts, checked against the reserve's own `farm_collateral` / `farm_debt` and the Farms PDA before any CPI; `deposit` creates a missing collateral user state; see the verification note below |
| RT-20261124-28 | Suspected | Closed (fd3af7f; verified 2026-12-03 by the triage batch's independent verifier) | The pending-venue warning that RISKS §16 names as the mitigation for a venue swap is shown only on the dashboard. `runOpen` never reads `pendingVenue` (`web/lib/execute.ts:143-262`), and a failed row reads as "nothing pending" (`web/lib/reads.ts:610-613`, `web/lib/hooks.ts:239-244`) · the registry owner, plus a flaky RPC for the fail-open half · users open and grant into an asset whose venue is about to change, with no warning | none (operator power) | `fd3af7f` closes it. There was no original proof. The builder's RT-28 execute test fails on the pre-fix execute.ts and passes on main 39f2be5, alongside the reads unread case. web suite 868/868, tsc clean. Five bypass ideas tried (feed-only proposal, previousVenues fail-open, cbZEC twin, other entry points, dashboard unread); none holds. |
| RT-20261124-29 | Suspected | Closed (7e5771b, 754688c, b6ded5a; verified 2026-12-03 by the triage batch's independent verifier) | A pending `proposePreviousVenueRemoval` has no banner (`readPendingVenues` reads only `pendingVenue`, `web/lib/reads.ts:601-623`). Once applied, the web and the keeper stop enumerating the removed venue (`reads.ts:479-509`, `agent/src/services/venues.ts:211-224`), so its debt reads as no debt · the registry owner, or the honest founder pruning a venue believed empty · positions on it become invisible and unprotected; RISKS §16 does not list this power | none (operator power) | `7e5771b` `754688c` `b6ded5a` (bypass aa37ffc forge 1/1 + web 1/1 identical on main b6ded5a (web control fails on 754688c~1); RegistryPreviousVenueRemoval 5/5; web 881/881; two more round-trip bypass ideas held; full forge not re-run under load (builder 820/0/22)) |

## RT-20261124-21 — FS-4 on Solana (High)

The Base fix for FS-4 sizes the grant from the debt after the open and carries live lines forward. None of
that reached `/solana/new`: the page passes only `position?.exists` to `runSolanaOpen`, so a second open
re-signs a grant sized for the top-up alone, and the review sentence ("repay up to … per day") never says it
replaces the current permission. **Fix:** size the Solana grant from the position after the open
(repay = max(existing accrued debt + new borrow, the live grant's repay), sell = existing collateral + new
deposit), refuse the grant step by name when the position read failed, and say on the review step that the
grant replaces the current one. **Fix or bypass:** the test accepts no grant, a grant covering the whole
loan, or a refusal before signing; check the same sizing on any other Solana flow that signs a grant.

## RT-20261124-22 — RT-6's route gap on the owner path (Medium)

The fix accepted for RT-6 must bind the route on BOTH paths: `routeData`'s spacing must equal the LP pool's
`tickSpacing`, whoever calls. The engine venue's swap is meant to sell into the pool the quote came from,
so an owner loses nothing by the check. On the web, pin `tickSpacing` per engine pool in `CURATED_POOLS`
(read from chain and recorded in VERIFIED-BASE-FACTS) and refuse a read that differs. The builder working
RT-6 was told on 2026-11-24.

## RT-20261124-23 — dust NFTs blow the emergency unwind (Medium)

**Fix:** in the keeper planner, leave out ids whose probe returned 0 when any id has a positive value, and
split each pool's ids into calls of at most K ids (for example 32), most valuable first, so the real
position closes in the first transaction. Probe ids the account minted itself (its `LpMinted` events) before
the unstaked window. The refuters' limits stand: on a single-position account that is not short, repay and
derisk close the real id alone, so the loss needs a jump to the emergency rung, several positions, or the
short branch; and which gas cap binds on Base (EIP-7825, the RPC's `eth_call` cap, the block) is not pinned
in this repo.

## RT-20261124-27 — a Kamino farm locks the program's exits (High, proven 2026-11-26)

**Attacker:** the ZCASH market's owner key `A11EznxnJM3JrjUvAq16wqoVyPRNz522mdQm6mSmzMeR`, acting maliciously, compromised
or simply doing its routine job: `init_farms_for_reserve` is how Kamino turns on rewards for a reserve. The market
is not immutable (`immutable = 0`, read 2026-11-26 at slot 474,261,321), so that one key can do it at any time, with
no timelock visible on chain. Neither reserve has a farm today (`farmCollateral` and `farmDebt` both default,
slot 474,261,096; klend-sdk Reserve layout offsets 64 and 96), so nothing is locked yet. The program is not deployed.

**Steps (as proven):** open a position through the program (10 ZEC deposited, 2,000 USDC borrowed, a keeper
granted). A control repay and withdraw go through. The market owner then sends the transaction klend-sdk's
`initFarmsForReserve` command builds: create an 8,336-byte farm state owned by Kamino Farms, then
`init_farms_for_reserve` with mode Collateral on the ZEC reserve and mode Debt on the USDC reserve. After that:
`repay(100 USDC)`, `withdraw(1 ZEC)`, `keeper_protect` at a crossed repay rung, and `repay(u64::MAX)` all fail
with klend's `FarmAccountsMissing` ("Farm accounts to refresh are missing"). The cause is the program's own
`none()` in both farm slots of every V2 call. Both farms were switched on together. Expected but not run separately: either farm alone is enough, with a
collateral farm on ZEC blocking deposit and withdraw, and a debt farm on USDC blocking borrow and repay.

**What the attacker walks away with:** every Oilskin position on Solana is frozen. The owner cannot repay or take
collateral back, and klend refuses to hand a program-owned obligation to the wallet, so the program is the only
door. The keeper's ladder cannot repay or sell, so a ZEC drawdown runs straight to liquidation by third parties.
Their own transactions pass the farm accounts, so they are not blocked; this half is reasoned from klend's
interface, not run here. Positions stay locked until a program upgrade ships through the Squads authority.

**How it was run (red team, its own worktree, nothing signed for real):** the program and the Scope mock were
built from source with `cargo build-sbf` into the worktree's own `target/`, and the program was loaded at its
declared id with `--bpf-program`, so no program keypair was read. `scripts/localnet.sh` was run with four changes:
a throwaway wallet as `--mint`; the ZCASH market loaded with `--account` from a mainnet copy whose
`lending_market_owner` (offset 24, cached copy at 56) is a throwaway key in the fixtures directory; Kamino
Farms' global config `6UodrBjL2ZreDy7QdR4YV1oxqMBjVYSEyrFpctqqwGwL` cloned (klend-sdk `FARMS_GLOBAL_CONFIG_MAINNET`,
owned by the Farms program); and RPC port 9300. Then
`OILSKIN_FIXTURES=<dir> npx ts-mocha -p ./tsconfig.json -t 1000000 --exit tests/redteam-farm.spec.ts`. On the stock
localnet the spec skips itself, because the market owner is Kamino's.

**Smallest fix I would accept:** read `farm_collateral` and `farm_debt` in `read_reserve`. When the reserve an
operation touches has a farm, require the reserve's farm state and the obligation's farm user state
(PDA `["user", farm_state, obligation]` under Kamino Farms, klend-sdk 12.0.0 `obligationFarmStatePda`) in `KaminoCtx`, check them against the reserve's
field and that derivation, and forward them to klend. Create the obligation's farm user state when it is
missing (klend's `init_obligation_farms_for_reserve`). This applies to every path that calls klend's V2 deposit, borrow, repay or withdraw: deposit, borrow, repay,
withdraw, close and keeper_protect (`deposit_for_burn` only refreshes, which needs no farm accounts). Record the two farm
fields in VERIFIED-SOLANA-FACTS and have the keeper alert when either one changes.

**Telling a fix from a bypass:** the original spec must pass with no other change than the extra accounts
in its calls. The farm accounts must be checked, not just forwarded: with a farm set, passing another
reserve's farm state, or a user state derived for another obligation, must be refused by name. Repeat the
spec with only the debt farm and with only the collateral farm, and run `close_position` too. A "fix" that only
catches `FarmAccountsMissing` and reports it is not a fix.

## Clean surfaces, so the next pass does not repeat them

- **CON-10 (cbZEC on Morpho):** the guard runs only on entry, so a USDC depeg or a stale feed blocks
  entries, never exits. An oracle revert traps a partial withdraw only because Morpho refuses it, and full
  repay plus close stays open. `_marketDebt` matches Morpho's accrual, and outsider `supplyCollateral` or
  `repay` on a victim's behalf are gifts (the 18-decimal dust variant is RT-20261124-10). Worth a defensive
  test: a USDC-depeg test asserting exits stay open, and the two-market `_withdrawGated` coupling, should
  cbBTC or WETH ever move to Morpho.
- **CON-8 (CCTP parameters):** nothing new survived.
- **WEB-12 / WEB-14 / KEE-8:** nothing survived.
- **SOL-12 recipient setters:** every setter keys on `msg.sender`; honest keeper burns check the Solana ATA;
  `destinationCaller = 0` only lets anyone deliver to the fixed recipient.


# Fix verification — RT-20261124-6 (2026-11-24)

`4bd05dd` (`Fixes: RT-20261124-6`, `Money-path: yes`) and `7fac040` (MASTER-PLAN follow-ups, text only) are the
commits since the cursor; both were read in full.

- **The original tests, from their recorded commits, pass on the fix.** `RedTeamKeeperSwapRoute.t.sol` from
  `0fecae4`: the exploit is refused and the honest-keeper control is green (2/2). `RedTeamOwnerSwapRoute.t.sol`
  from `df58fdf` (RT-20261124-22): refused, control green (2/2). The builder's imported copy differs from the
  original only in its import path.
- **Bypass attempts that failed.** `_toUsdc` is the only place a leg is swapped, and both entry points
  (`unwind`, `closeLpAndBurn`) reach it. The keeper's grants name only those two selectors. Both token orders,
  the owner path, the direct venue, a foreign spacing, a non-32-byte `routeData`, a zero quote (still `ZeroQuote`)
  and the `DustLegKept` path were checked by the reviewer and by three independent attackers (math, entry points,
  liveness), each candidate with three refuters. Binding every caller to a USDC pair locks no owner out: the
  web already refuses to close a non-USDC pool through the router. Every engine pool the web offers is an
  Aerodrome pool on the SwapRouter's factory (VERIFIED-BASE-FACTS line 132, `4bd05dd`'s read at block 61,875,829).
- **Residuals the builder's own review queued, not filed again here:** a thin-pool lock from the 200 bps cap
  (Next up 9), no health gate on the keeper path (10), no on-chain factory check (11), cheap-token quote
  rounding (12), and RT-22's web half (8).
- **One new Low, below.** All three attackers found it independently.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261124-30 | Low | Accepted (33a8711, residual stated) | `4bd05dd` rewrote RISKS §10 and §13 to call ~92 % of fair the keeper's worst case, and deleted the sentence that named a keeper "willing to hold a pool away from its price for minutes, at its own cost". Every new bound (`StrategyRouter.sol:948`) and the TWAP guard (`KeeperTwapGuard.sol:31`, `:34`, 300 s and 500 ticks) measure against the LP pool's own price, so a keeper key that holds a thin pool about 5 % low for one window drags the average and then sells about 500 ticks under it · keeper key plus the cost of holding the pool · 88.7 % of fair after one window in the proof, lower with each window held; the documented bound is false (CLAUDE.md rule 9) | local `redteam/RT-20261124-30` @ 2c1ec7561909eda121b4d019865c60b44f8c7131, `forge test --match-path test/redteam/RedTeamKeeperTwapDrag.t.sol` (9,740.95 USDC for a leg worth 10,984.04) | 33a8711 (Next up 10): a keeper unwind naming LP ids is refused at or over the repay rung's disarm, so the drag can only land below it; the residual below the disarm (the 88.7 % one-window figure) is stated in RISKS §10/§13. The original test (2c1ec75) passes unchanged, by the refusal — hence Accepted, not Closed |

**RT-20261124-30.** The code does what it was designed to do; the defect is that the documented worst case
is not one. **Smallest fix accepted:** restate in §10 and §13 that 92 % is a same-block bound, and that a key
holder who can keep a pool off its price for successive 300 s windows (cheapest in a thin pool such as a new
cbZEC pair) lowers it by about 5 % per window. A code bound needs a reference from outside the pool (the
collateral's oracle) and belongs with Next up 10. The test passes once a keeper sale is held to an outside
reference; a documentation-only fix leaves it failing, and should be recorded as accepted, not Closed.


**RT-20261124-30, 2026-11-24.** `8af183a` (`Fixes: RT-20261124-30`) changes `docs/RISKS.md` and `docs/MASTER-PLAN.md`
only. The new wording is accurate: ~92 % within one block, about 5 % lower per 300 s window held, 88.7 % after one,
and only a price from outside the pool bounds it. The original test (`2c1ec75`) still fails on `8af183a`, as it must
with no code change (9,740.95 USDC for a leg worth 10,984.04). Status is Accepted, not Closed. When Next up 10 lands a
health gate or an outside price, re-run this test from its recorded sha; Close it only if it passes.

Red team reviewed through: `8af183a0871e712ed385b8ebd12e25a386c238a0`
