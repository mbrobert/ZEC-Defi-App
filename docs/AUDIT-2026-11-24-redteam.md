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
| RT-20261124-1 | Medium | Open | Bypass of the FS-4 fix (AUDIT-2026-11-22): a position whose detail read fails drops out of the list, so the grant sizing counts as complete and the re-grant deletes that pool's keeper budget line. `web/lib/reads.ts:686`, `:750` · no attacker needed (one rate-limited call on a public RPC), or a lying RPC · see below · the keeper's unwind of the unread position reverts `TokenNotBudgeted`, and the position runs to liquidation | local `redteam/RT-20261124-1` @ 662a5f70d6e0cd1dd33bf20605447ded90114a40, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-grant-partial-positions.test.ts` (from `web/`; 2 of 2 fail on 495ec53) | — |
| RT-20261124-2 | Low | Open | The bridge-in forgets the bridge's "Do not send ZEC to it". `web/components/ZecBridgeIn.tsx:205` derives `disowned` from the latest status read only, and polling continues after a 404 or a mismatch (`:148-158`). The next read that times out is "unreadable", so the send prompt and the Copy button come back for an address the bridge has just disowned · a misbehaving bridge status endpoint, or a network attacker who can only drop requests · the holder sends native ZEC to an address the bridge says it has no record of | local `redteam/RT-20261124-2` @ 31939b398fd2c04f90d99a5b473b12900c92f7f9, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-entry-disowned.test.ts` (from `web/`; 2 of 2 fail on 495ec53) | — |
| RT-20261124-3 | Suspected | Open | The bridge-in renders the yield service's free-text readiness reason word for word. `web/lib/entry.ts:77-78` passes any non-empty `body.reason` through, `requestEntryQuote` asks again on every click (`:110-111`), and `ZecBridgeIn.tsx:177` and `:282` print it, `:282` on the step where the holder expects a deposit address · a compromised yield-service host or deploy · it answers ready on mount, then "not ready" with a reason naming an attacker's t-address · native ZEC sent to the attacker. This defeats the commit's own goal that Oilskin's server "cannot be the one handing out a deposit address" | none (operator compromise; a test would need `process.env` to switch the flag on) | — |
| RT-20261124-4 | Suspected | Open | Since 5fcb827, the deploy registers cbZEC at whichever cbZEC Morpho market `MORPHO_MARKET_IDS` names, during bootstrap and with no timelock. On Base it never checks that market's id, oracle or LLTV against `BaseAddresses.MORPHO_MARKET_CBZEC_USDC`, nor the guard pool or the feeds against the recorded ones (`contracts/script/Deploy.s.sol:309`, `:319-321`, `:529`). Before 5fcb827, moving cbZEC to a Morpho market took `proposeVenue` and the 2-day timelock · a poisoned deploy environment · it plants a market with a hostile oracle and an honest-looking price · cbZEC is registered switched off, but `setEnabled` (`CollateralRegistry.sol:301`) is immediate, so the founder's one call turns it on at that market | none (deploy-environment attack) | — |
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

Red team reviewed through: `495ec53f35524f8283e59695054f43befba71e4d`
