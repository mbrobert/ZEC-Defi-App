# Changelog

Abbreviations: ABI = application binary interface; HF = health factor; LP =
liquidity provision; EIP = Ethereum Improvement Proposal.

## 2026-12-07 — Next up 70: two books on one account, and the perps rail on its own contract

- **Next up 70 (the RT-20261127-4 remainder).** One `OilskinAccount` can hold the cross-chain loop's LP
  (`openLpOnly`) and a Base leveraged position's LP. `StrategyRouter.lpOnlyId` records which book each id is;
  a base rung (`planAction`) never names a loop id and a burn never crosses a Base position. The loop's
  `unwind` is exempt from the Base books' health gate so the Solana ladder can come home beside a healthy
  Base loan. The burn's own line stays item 10's whole-account debt gate (a per-id refusal locked the last
  resort after an engine re-key and was withdrawn). `docs/AUDIT-2026-12-07.md` states what remains open.
- **The perps rail split out (`PerpsRouter`).** The router was 38 bytes under EIP-170 (24,538 of 24,576) and
  could not take the two-book record. `setPerpRecipient`, `burnToPerp`, `perpRecipient`, two events and three
  errors moved to `contracts/src/router/PerpsRouter.sol`, deployed only when the HyperEVM rail is on. The
  router's storage slots shifted (`keeperVenuesHash` 4→3, `lpOnlyId` 4); `web/lib/reads.ts` follows.
  `StrategyRouter` 24,440 bytes (margin 136); `PerpsRouter` 3,778.

## 2026-11-23 — The in-app ZEC bridge-in, built and switched off; NEAR Intents read live (stage 1 items 1 and 3)

`MASTER-PLAN.md` D16. SPL = Solana Program Library (Solana's token standard); ISO = the ISO 8601 date format.

- **Facts.** The 2026-11-22 pass recorded that no live quote could be read without a partner key. The cause
  was the request, which named the Solana ZEC mint as the recipient. Fifteen keyless dry quotes were read
  (`ZEC-ROUTES-PARTIAL-2026-11-22.md` §6, raw in `docs/research/`):
  - into Solana: a flat 1,255-zatoshi fee from 0.1 to 100 ZEC, and a minimum of 0.00132 ZEC;
  - out to Zcash: 0.00032 ZEC per transfer;
  - shielded addresses are refused both ways;
  - the bridge answers browsers from any origin.
  Step Z1 is still incomplete. Unread: the signers, a measured delay, a real refund, an unfilled deposit.
- **Built, switched off** (`NEXT_PUBLIC_ZEC_ENTRY_ENABLED`, no page mounts it yet). The holder sends ZEC from
  their own Zcash wallet to a deposit address NEAR Intents issues, and receives the SPL token in their own
  Solana wallet. The founder chose that the browser asks the bridge directly, so Oilskin's server never
  sees the holder's two addresses together.
  - `packages/shared/src/nearIntents.ts`: strict readers. A quote must echo this request, and its numbers
    must be positive with the floor honouring the 1 % allowance. A real deposit address must be a mainnet
    t1/t3 whose deadline names a zone and leaves at least 30 minutes.
  - The entry has its own facts line and questions (`ZEC_ENTRY_FACTS_READY_LINE`), checked by the yield
    service's `/v1/entry-readiness`.
  - `web/lib/entry.ts` and `web/components/ZecBridgeIn.tsx`. A real quote worse than the preview holds its
    address back until acknowledged again. The send prompt is withdrawn at the deadline, when the bridge
    reports a deposit, or when it disowns the address.
- **Review.** Three attackers and a skeptic confirmed 41 findings, all addressed except two left to the
  founder: a browser spec needs the component on a page, and storing an issued quote in the browser is a
  privacy choice.
- **Proof:** shared 199; yield 210; web 409 and typecheck clean; keeper 553. The preview step was run
  against the live bridge in a browser. No real quote was asked for, because one issues a live deposit
  address.
- **The founder's:** a real transfer to answer the entry's questions; the 30-minute window and the 1 %
  allowance; bridge-out (not built).

## 2026-11-23 — Android's in-browser Solana wallet connection is stated as unsupported (WB-4, the founder's call)

`AUDIT-2026-11-23.md` WB-4. The production Content-Security-Policy refuses Solana Mobile Wallet Adapter's
`ws://localhost` connection. The founder chose "say unsupported" over widening the policy. The Solana wallet
button now says so on exactly the browsers where the adapter would offer that connection (Android, not a
WebView), and points to a computer with a wallet extension. The policy is unchanged and pinned by test.
Checked in the browser pane with an Android and a desktop user agent. Run: web 356 (+3); typecheck clean.

## 2026-11-23 — The production web bundle, inspected: no page fetches from Google, and the shipped CSP no longer depends on NODE_ENV

`AUDIT-2026-11-23.md`, "The production web bundle". CSP = Content-Security-Policy. A `next build` with no
`.env`, read by three inspectors (leaks, dev-only code, headers), with a skeptic per finding. 37 checks came
back clean: no secret, source map or build path ships, the mock wallet and the localhost default are
unreachable, and no analytics beacon loads.

- **WB-1:** the Solana wallet adapter's stylesheet opened with a Google Fonts `@import`, so every page sent
  every visitor's IP to Google. `next.config.mjs` now serves `web/styles/solana-wallet-adapter.css`, the same
  file without that line, and a test fails if the installed package drifts from it. `PRIVACY.md` §3 says
  which fonts load from where.
- **WB-2:** the shipped CSP is chosen by Next's build phase, not by `NODE_ENV`. A build run with
  `NODE_ENV=test` had frozen the development policy (`unsafe-eval`, localhost) into the production headers.
- For the founder: **WB-4**, Android's in-browser Solana wallet connection (Mobile Wallet Adapter) is
  refused by the production CSP. Allowing `ws://localhost:*` or saying it is unsupported is his call.

Run: web 353 (+3); web typecheck clean; `next build` with `NODE_ENV=test` ships the production CSP and no
stylesheet mentions `googleapis`.

## 2026-11-23 — Stage 0 closed: ZEC leads every surface, and the copy stops promising Aerodrome rewards

`MASTER-PLAN.md` §5 stage 0 asked for the landing page, onboarding and navigation to lead with ZEC (D14),
and for `README.md` and `CLAUDE.md` "What this is" to match. 5af4ad0 did the landing headline and the nav;
a sweep of every page, component and the two entry documents (four finders, each checked by a skeptic,
then a three-lens review of the diff) found the rest. Copy and display order only: no contract, keeper or
venue logic changed, and cbZEC is still disabled in code (D18's switch is stage 1 item 4).

- **ZEC first (D14).** The site description and the wallet dialog lead with ZEC; the cbZEC card comes
  first in the Base wizard's collateral step and in "Already on Base?", still disabled with its reason;
  cbZEC is second in the spot dropdowns, after USDC; the nav's `/new` tab is named "cbBTC / WETH" and the
  cbBTC-only price chip is gone; the dashboard's buttons and empty state open on `/onboard` with the
  cbBTC/WETH flow beside them; `/new` and the home-page preview say they are the cbBTC/WETH side door and
  point a ZEC holder to `/onboard`. The wrong-network banner no longer says "Oilskin runs on Base only".
- **D18.** cbZEC's disabled reason, the review risk, the onboarding note, `README.md` and `CLAUDE.md` no
  longer say the Morpho market's oracle is unreviewed or that Oilskin waits for a market to list cbZEC.
  They say the market exists, its oracle was read (it prices ZEC and does not check age, Addendum 20), and
  the registry switch is not built. The cbZEC risk note separates Oilskin's entry guard from the market's
  own oracle, which decides liquidation.
- **D19.** Every present-tense AERO reward claim is corrected. Aerodrome's gauges stopped paying on
  2026-10-22, and `SlipstreamLpVenue` holds a new position unstaked in a dead gauge. This covers the
  position card (Aerodrome pools only), the cbZEC/USDC pool's note and description, the forecast and
  direct-venue risks, the dashboard's reward hint, the home page and the Solana loop step. A forecast
  sampled before 2026-10-22, such as the demo snapshot, now says its reward numbers are history
  (`emissionsHistoryNote`, one new web test).
- **The Base wizard's header** no longer says "one transaction". The flow is an approval (asked on every
  open until the allowance is read, `docs/FLOWS.md` §9), a Permit2 signature, the transaction that opens the position, and the optional keeper grant
  (`web/lib/execute.ts`).
- **`CLAUDE.md` "What this is"** lists the Solana module first and names all four launch capabilities
  (D15), including long/short. It also says to start with `MASTER-PLAN.md`.
- **Proof:** on 1009485, shared 185, web 344 and typecheck clean; on 3443831, yield 208, keeper 531,
  browser 24/24 and prototypes 130 / 116 / 62 / 6 (the two commits between touch none of this change's files).
- **Not done:** the prototypes' own Aerodrome prose is unchanged:
  only the two strings they copy from the shared registry were updated.

## 2026-11-23 — Door 1 decodes the Zcash address it pays, and its first lock reads a line, not a name

`AUDIT-2026-11-23.md`, ZX-1 to ZX-5. UA = unified address; TEX = transparent-source-only address;
EVM = Ethereum Virtual Machine; ZIP = Zcash Improvement Proposal.

- **ZX-2:** `packages/shared/src/zcashAddress.ts` decodes every Zcash address kind in full: Base58Check
  t-addresses and Sprout, Bech32 Sapling, Bech32m UAs (ZIP 316, F4Jumble, padding, every receiver rule)
  and TEX (ZIP 320). It is tested against the 143 official vectors of `zcash-test-vectors`, librustzcash's
  strings, and one constructed case per MUST-reject rule. The primary sources are in
  `ZEC-ROUTES-PARTIAL-2026-11-22.md` §5. It replaces `zecAddressShape`, which read two characters.
  The wallet that signs Door 1 is an EVM or Solana wallet and never sees the Zcash address, so nothing
  else checked it.
- `checkZecExitDestination` accepts only a mainnet t1 or t3 address with a correct checksum, because
  NEAR Intents pays transparent addresses only (routes pass §2). `web/lib/exit.ts` refuses any other
  before a quote is requested and sends the decoded address. The screen states the rule before the field.
- **ZX-1** (`b927f3c`) and **ZX-4:** the "route has been read" lock opens only on
  `ZEC_EXIT_FACTS_READY_LINE`, written at the start of a line outside code blocks and comments, in a
  file named exactly `VERIFIED-ZEC-ROUTES-<yyyy-mm-dd>.md`. A partial pass or a template under that
  name stays shut.
- **ZX-3, ZX-5:** only ASCII whitespace is trimmed, and input is capped at 2,048 characters. Both
  came from three adversarial reviewers, with a skeptic re-running each finding.
- `@noble/hashes` (already in the tree at 1.8.0 through viem) is now a declared dependency of
  `@zyo/shared`, for SHA-256 and BLAKE2b.

Run: shared 185 (+17, on 168); yield 208; web 343 (+2, on 341); web typecheck clean.



## 2026-11-23 — A keeper may name only a collateral asset its owner allowed

`docs/AUDIT-2026-11-22.md`, Seventh batch. The last residual of RC-1: `StrategyRouter.unwind` refuses a keeper naming a
collateral asset the owner has not allowed (`KeeperAssetNotAllowed`). Opening through the router allows the asset, so
the product's own flows are unchanged; `setKeeperAsset` lets an owner allow a position opened directly on the venue,
or withdraw an allowance, and a keeper cannot call it. The keeper reports the refusal to the owner as a grant problem.

- **Proof:** contracts 625 / 0 / 14 skipped; ABI bundle 573; keeper 532; web 341.

## 2026-11-23 — The remaining engineering items: the Scope sale price, the perps entry at its worst fill, Base's sequencer, CI installers, delivery costs, the cbZEC probe, and the keeper's notifications

`AUDIT-2026-11-22.md`, "Sixth batch". One implementer per item in its own worktree, two independent reviewers per
diff, a repair round; merged and re-run here. LP = liquidity provision; CI = continuous integration.

- **Solana program.** The keeper's sale floor prices ZEC only from the ZEC reserve's own Scope feed, through its
  single-index chain, no older than the reserve's own maximum age; three errors appended (6031–6033).
- **Perps venue (SC-2).** `open` measures the entry from the worst fill its band allows, not the mark.
- **Oracle adapter.** `ChainlinkOracleAdapter` refuses a price while Base's sequencer is down or inside a grace period
  after recovery (feed in `VERIFIED-BASE-FACTS.md` Addendum 22). **The grace period is a new founder parameter**
  beside `maxAge` (D-1).
- **CI.** Aderyn and Agave are downloaded, checked against pinned SHA-256 digests, then used. Aderyn is retired
  upstream and was already failing CI; whether to keep it is the founder's call.
- **Keeper.** Every CCTP delivery's cost to the keeper is read back and recorded (O-3, accounting only). The Solana
  keeper's notifications match the Base keeper's — URL validated, token sent, no silent start without a person
  channel — and its events carry the owner. Each keeper refuses the other's key in its environment unless
  `KEEPER_ALLOW_BOTH_KEYS=1`.
- **Web.** The cbZEC B20 policy probe runs before a new position that moves cbZEC; `/onboard`'s cbZEC row follows
  the direct venue.
- **Proof:** contracts **617** passed / 14 skipped; ABI bundle 568 (unchanged); shared 168; yield 208; keeper 531;
  web 341; Solana seams 22; program unit 30; localnet **65 passing**; the new fork test 1/1 alone.

## 2026-11-23 — Fourth batch of the attacker's-view list: the web's missing hardening, a prunable exit list, a deploy check for the keeper's price guard, and the perps venue under attack

`docs/AUDIT-2026-11-22.md`, "Fourth batch". A content security policy; the test wallet out of production bundles;
the Solana sign gate checks the view's age itself and cross-checks the yield service's ZEC price against Scope read
through the wallet's own RPC (500 bps); a production build refuses a localhost or plain-http service URL; the registry
can drop a retired venue from an asset's exit list behind the timelock; `Deploy.s.sol` refuses a pool with no
observation history for the keeper's price guard; the hand-over window is pinned by a test; 24 attack tests on the
perps venue, all refused. The founder confirmed the price guard's numbers (300 s, 500 ticks). A router rule binding a
keeper's unwind to assets the owner opened was written and backed out (it removed protection from positions opened
directly on the venue).

- **Proof:** contracts 598 / 0 / 13 skipped (the full run on the merged tree had 597 + the one perps test fixed after,
  re-run alone 24 / 24); ABI bundle 568 and the web copy re-synced; keeper 493; web 324; shared 167; web e2e 24 passed
  / 6 skipped earlier in the batch, one run with a network-timeout flake (23 + 1).


## 2026-11-22 — Twenty-one more: a fresh pass over code no audit had covered, and the rest of the open list

`AUDIT-2026-11-22.md`, "Third batch". Four read-only reviewers on the keeper's planner, the shared CCTP and
perps math with the yield service, the Solana program's owner instructions, and the oracles, math libraries
and venues; each finding was re-read and fixed with a test that failed before it. CCTP = Cross-Chain
Transfer Protocol; LTV = loan-to-value; HF = health factor.

- **Keeper planner.** An emergency burn across a large and a small pool reverted on every retry (KB-1, High:
  one fee bound sized from the batch, checked per call); an unvalued id was never chosen (KB-2); an emergency
  fee bound fell to 1 unit (KB-3); a band wider than the venues accept was simulated (KB-4).
- **Contracts.** A `max` burn above Circle's 10,000,000 USDC per-message limit is capped at it, a fixed one
  refused by name (C-L3); one HyperCore-moving owner action per account per block on the perps venue (SC-1);
  `tokenBudgetOf` reports nothing for a dead grant (G-1). ABI bundle 557 → 560.
- **Yield service and shared.** The registry floor is actually read (SY-1); stale prices no longer make fresh
  emissions (SY-2); the offered LTV matches the registry's at any floor (SY-3); the CCTP allowance, attestation
  and cross-chain price fixes (SY-4, SY-5, SY-6); `/v1/band` lost the removed 50 % cap (SY-7); the calibration
  checks its rebalance delay (SY-8).
- **Solana program.** An obligation at an unknown layout fails closed instead of reading as closed (SP-1); the
  repay budget hands back what klend did not take. The IDL is unchanged.
- **Web.** The Solana close tops up to the debt accrued to the reserve's rate (W-B; the offset is
  `VERIFIED-SOLANA-FACTS.md` Addendum 7).
- **Keeper, other.** A permanent Base refusal reaches a person (O-10). **CI:** Slither and halmos pinned.
- **Proof:** contracts **568** passed / 13 skipped; shared 166; yield 208; keeper 493 (ABI seam with the 560
  bundle); web 320; Solana seams 22; program unit 28; localnet (below in TESTING.md).
- **Not done:** SC-2 (perps entry measured at the mark), C-L1 (fee policy — founder's), Y-1 (a display limit).

## 2026-11-22 — The keeper knows the venue's price guard by name, and waits for it

RC-2's guard (`KeeperTwapGuard`) holds a keeper's LP close while the pool's live price is far from its
300 s average. The keeper met that as an unnamed failure and gave up after five attempts — 150 s at the
default poll. `SpotFarFromTwap` is now a refusal marked `waiting` (retried each tick, not an attempt,
escalated past twice the window); `TwapUnavailable` is permanent and escalates at once.
`AUDIT-2026-11-22.md`, "Fixed on 2026-11-22, second session".

- **Proof:** keeper **486** with its ABI seam and IDL seam.

## 2026-11-22 — Ten open findings closed outside the contracts: the forecast, the ladder seam, the keeper's replays and recovery, two Solana program fixes

From `AUDIT-2026-11-16.md` and `AUDIT-2026-11-22.md`; each has a regression test and each record is updated
in place. Nothing under `contracts/` is touched here (RC-1, RC-2 and RT-6 were another session's the same day).
RPC = remote procedure call; CI = continuous integration.

- **Forecast (Y-A, Medium).** A cross-chain loop's net no longer lets the Solana reserve earn the pool's rate:
  one shared identity, `positionNetPct` = supply + LTV × ((1 − R) × lpNet − borrow), used by the yield service
  and the web. The cross-chain demo snapshot is regenerated (18 numbers moved).
- **Ladder seam (K-L1, Low).** The float `hysteresisFor` rounds halves up as the chains' integer rule does;
  the seam test walks every basis point from 1.10 to 25.00 (61 disarm levels disagreed before, none now).
- **Keeper.** The perps dispatcher has the replay guard the Base one got (K-M2's open half) and never sends
  unpinned; the store's last-good copy is the write that just succeeded, not the one before (K-L3); the
  Solana keeper refuses a cluster whose genesis hash is not the one configured; one "mismatch" from Circle
  waits and is counted — three in a row end the rung.
- **Solana program.** `keeper_protect` rounds the cToken amount down, so a sale can never release more ZEC
  than the grant was charged for (RS-2); `close_position` repays dust debt instead of skipping it (S-PB).
  The IDL is unchanged.
- **CI.** Every action is pinned to a commit; Aderyn's installer comes from a named release.
- **Disclosure (C-L2).** The site's operator-powers note and `RISKS.md` §16 say what a raised entry floor does
  to a position that already exists.

- **Proof:** shared **163**; yield **205**; keeper **482**; web **293**; Solana seams 22; program unit **26**; localnet **65 passing** on a validator started for
  this (`RPC_PORT=9200`, `FIXTURES=fixtures-w`), the rebuilt program deployed to it; prototypes 130 · 116 · 62 · 6.
- **Not done / not verified:** W-B (the web's close top-up on Solana), C-L1 and C-L3 stay open; the pinned
  CI workflows have not run on GitHub; S-PB's failure on the old binary was inferred, not reproduced.
## 2026-11-22 — An attacker's-view pass: two ways through the contracts, closed

`docs/AUDIT-2026-11-22.md`. Four passes wrote 247 attacks as tests across the contracts, the keeper, the Solana
program and the web.

- **RC-1, High.** A new asset could be registered with no delay, and the router runs an asset's venue as the
  account's peripheral — so a compromised registry owner and a compromised keeper together could take collateral at
  once. Registrations after the launch window now wait out the registry's timelock, are announced, and can be
  withdrawn; the window closes itself at the ownership hand-over.
- **RC-2, Medium.** A keeper names its own price band and could move the pool's live price inside its transaction.
  Both LP venues now also hold a keeper's action to the pool's 300-second average (500 ticks). `RISKS.md` §10 said
  this could not happen; it says what the code does now.
- **Earlier the same day:** the web derives the account address locally where it trusted the RPC for it, checks the
  CoW order against the screen, and sends security headers; the keeper cannot be told a crossing was delivered by
  rent sent to an address; a Solana grant period that wrapped is refused; CI workflows are read-only.
- **Also:** `docs/AERO-MIGRATION-2026-11-22.md` and `VERIFIED-BASE-FACTS.md` Addendum 19.

## 2026-11-16 — A collateral sale on Solana is paid for inside the instruction (AUDIT-2026-11-16 S-PA, High)

`keeper_protect` gained `keeper_usdc_in` and a `keeper_usdc` account: the program pulls the keeper's payment
itself and holds the sale floor against that payment, where it used to hold it against a repay that could be
the owner's own idle USDC. `KeeperPaymentMisused` is appended to the errors. The keeper's dispatcher drops its
separate transfer; the IDL, the keeper's seam and the web's generated copy are re-synced. A keeper key now
needs a USDC token account before its first action, a plain repay included.

- **Proof:** localnet **36 passing** (the unpaid sale returned OK against the unchanged program first); program
  unit 12; keeper 411 with its IDL seam; web 217; Solana seams 22; shared 161.
- **Also:** `keeper.spec.ts`'s interest tolerance is now relative to the debt; the SBPF-version note is in the
  audit record.

## 2026-11-16 — Seven weeks on: the chain moved, four audit passes, and the home page rebuilt around the one decision

`docs/AUDIT-2026-11-16.md` and `docs/VERIFIED-BASE-FACTS.md` Addendum 18.

- **The chain moved.** Aerodrome's gauges have been dead since 2026-10-22 (Aero is a separate deployment with a
  different gauge interface) and the MaxFi/Snuggle engine has not followed: the curated Aerodrome pools earn nothing.
  Recorded, not built on; the choice of what replaces them is the founder's (EXT-1). A Morpho Blue market lists cbZEC
  (EXT-2): every surface that said none did is corrected; the asset stays disabled.
- **Keeper.** A crossing that failed once mid-flight was re-dispatched as a new burn and the first was lost (K-H1,
  High) — an undelivered crossing now always returns to the stage machine. `planProtect`'s one-unit overshoot (K-M1),
  the Base send's unpinned nonce (K-M2), a crossing dropped when health recovered (K-M3), resume rotation (K-L2).
- **Perps venue.** A full `reduce` no longer clears the entry before the order fills (PV-1); a stressed owner can
  partly reduce or add margin (PV-2). No selector, event or error changed: the ABI bundle is still 543.
- **Web.** A connected wallet can no longer sign a loan sized from the demo snapshot when the live read fails (W-A,
  Solana and Base); the Solana slider's two directions agree when USDC is off $1 (W-C). The home page no longer
  describes the forecast as a gate (D4/D5).
- **Design.** Two typefaces (Bricolage Grotesque for headings, Hanken Grotesk for text) on the Oilcloth palette, a
  twill ground, visible keyboard focus and reduced-motion support everywhere; the home page opens on a working
  health-factor slider driven by the shared ladder functions, and lists the three starting points as one list.
- **Open, by name:** S-PA (High — the Solana program's collateral sale is not tied to a keeper payment; fix before any
  Solana deploy), Y-A, W-B, the perps dispatcher's nonce guard, and the Lows in the audit's table.
- **Proof:** contracts 469 → **477** / 44 suites; keeper 395 → **411**; web 212 → **217**; shared 161, yield 194,
  Solana seams 22 unchanged; prototypes 130 / 116 / 62 / 6; web e2e 24 passed / 6 skipped.

## 2026-09-26 — Every order the perps venue sent would have been rejected: the D7 pass's first wave, and its fix

`docs/AUDIT-2026-09-26.md` — the adversarial read of D2, D4 and D5 the model policy reserves the stronger model for,
done the day the keeper path and the rail landed. Regression file `contracts/test/audit-regressions/PerpOrderPrice.t.sol`.

- **P-1, High.** `HyperliquidPerpVenue._toE8Px` shaded the precompile's eight-figure mark by the band and sent that as
  the IOC's limit price (1538.9417 × 0.995 = 1531.24699150). Hyperliquid's own page — read 2026-09-26, quoted in
  `VERIFIED-PERPS-FACTS` §7.7 — allows five significant figures and 6 − szDecimals decimals: HyperCore rejects such an
  order, and a rejected CoreWriter order is silent. No `open`, no `reduce`, no keeper reduce could ever have filled on
  the real venue; the D0b script built the same prices, so D3's run would have read "did not fill" without the
  reason. Fixed: `HyperCoreLib.roundOrderPxE8` rounds INSIDE the band (a sell's floor up, a buy's ceiling down), the
  shared twin `roundOrderPxE8` / `orderPxE8ForMark` / `orderSzE8` pins it value for value, the script uses it, the four
  pinned prices moved (1531.3 / 1546.6 / 1855.9 / 2165.2).
- **P-2, Low.** Neither the venue nor the keeper knew the venue's $10 minimum order value (the exchange-endpoint
  page's own error example). The venue refuses `OrderBelowMinimum(valueE6, minimumE6)` by name in `open`, `reduce`
  and `protect`; the keeper's plan lifts a de-risk reduce to the minimum size when the fraction and the budget allow,
  drops it and says why when they do not, and at the close rung says when the whole short is under it; the dispatcher
  classifies the error as transient.
- **Re-read, no change:** the two D4 findings (the budget charged on the receipt; the fraction) stay with the
  founder and D6. Five observations recorded (the order of two CoreWriter actions in one transaction; a fill versus a
  liquidation at confirm; the entry record before the fill; the recipient check's dependence on the deploy; the
  adapter's pause).
- **Proof:** contracts 464 → **469** / 42 suites (the fuzz in the regression file included); shared 160 → **161**;
  keeper 393 → **395** / 81 suites, its ABI seam 167 → **168**; the root ABI bundle 542 → **543** and the web's
  generated file re-synced (web 212). The pass over D6 is still owed before the freeze.

## 2026-09-26 — The perps rail's Base half (Stream D, D5): the account burns its margin to its own HyperEVM account, checked by derivation where Base can check it

BUILD-PLAN Stream D step D5, against `docs/PERPS-DESIGN-2026-09-25.md` §6 (its §6 "as built" paragraph and
who-signs-what table are the record). Nothing has crossed a chain; the testnet crossing is the founder's.

- **`StrategyRouter.setPerpRecipient(address)` / `burnToPerp(BurnToPerpParams)`** beside the Solana pair. The
  record is the account's own `OilskinAccount` on HyperEVM; when the router was deployed knowing the HyperEVM
  factory and its implementation (`PERP_FACTORY`, `PERP_ACCOUNT_IMPLEMENTATION`, new immutables) the address
  must be the one the SAME owner's account has there — an EIP-1167 clone's CREATE2 address is a pure function
  of (factory, implementation, owner) and the factory's salt is `keccak256(abi.encode(owner))` — else
  `PerpRecipientMismatch(given, expected)`; both zero = unchecked, the owner's word, as the Solana recipient is.
  The burn goes to `HYPEREVM_DOMAIN` (19, `VERIFIED-PERPS-FACTS` §7.4: `localDomain()` on chain 999 and Base's
  `remoteTokenMessengers(19)`) with the record left-padded, `destinationCaller` zero, the fee below the amount
  and at 1 %, the approval exact and reset, Fast (offered into HyperEVM at 1.3 bp) or Standard as the caller
  asks. **Each rail is switched by its own domain**: `closeLpAndBurn` now refuses `CrossChainDisabled` when
  `SOLANA_DOMAIN` is 0, `burnToPerp` when `HYPEREVM_DOMAIN` is 0; a messenger needs at least one.
- **Deploy:** `Deploy.s.sol` reads `CCTP_DOMAIN_HYPEREVM` (default 19), `PERP_FACTORY` and
  `PERP_ACCOUNT_IMPLEMENTATION` (default 0, together or `PerpFactoryIncomplete` at the guard) and on Base
  requires the messenger to know the route; Base Sepolia deploys with the rail off. A deploy note: a factory
  deployed from the same key at the same nonce lands at the same address on both chains, so the user's HyperEVM
  account address equals their Base one.
- **HyperEVM side, unchanged and now proven:** the arrival is `receiveMessage` by anyone, minting Circle's USDC
  into the account with no signature from it; `fundCore` (D2) moves it onto HyperCore; `burnToBase`'s message
  decodes as Circle attests it for Base (19 → 6, Standard).
- **Shared:** `CCTP_DOMAINS.hyperevm = 19`, and `HYPERLIQUID.cctp.domain` derives from it (one source).
- **Proof:** `StrategyRouterPerps.t.sol` (6), `HyperliquidPerpVenue.t.sol` +2, `Deploy.t.sol` +1 — contracts 455 →
  **464** / 41 suites; the root ABI bundle regenerated (532 → **542** entries, the router's constructor and pair)
  and the web's generated file re-synced (web 212 green); shared 160; the keeper's ABI seam 167/167 unchanged.

## 2026-09-26 — The keeper's perps path (Stream D, D4): the short's distance read where `protect` reads it, the reserve before any reduce, and an order judged by what landed

BUILD-PLAN Stream D step D4, against `docs/PERPS-DESIGN-2026-09-25.md` §4–§5 (its §5 "as built" paragraph is
the record). Nothing is deployed and nothing was signed. HF = health factor; IOC = immediate-or-cancel.

- **`agent/src/perps/`** — config, reader, valuation, policy, dispatcher, monitor, keeper; `npm run dev:perps -w
  @zyo/agent`. The reader makes the seven precompile reads `HyperliquidPerpVenue.protect` makes, by `eth_call` at
  ONE block, decoded by shared and each failure recorded by name; the valuation is fail-closed P0–P5 (a read that
  did not decode, a moved venue parameter, mark against oracle beyond the venue's own bound, the venue's API mark
  against the precompile's, a long or an isolated position, a second position on the account) and reads a wiped
  account value as distance zero — every rung fires — not as unknown. Each account's ladder derives from the
  venue's `entryOf` through shared `perpLadderFor` (D9).
- **The plan puts the reserve first at every rung.** A top-up keeps the hedge whole and a reduce does not (design
  §9 item 6), so size is closed only for what the reserve cannot reach: the smallest reduce that reaches the
  disarm level plus the margin, capped at a third of the short (`PERPS_DERISK_FRACTION_BPS`) and the grant's
  budget, the whole short at the close rung, every reduce sized for the worst fill the grant's band allows. Every
  clamp is named; a top-up-only grant is refused by the owner's choice, not as an exhausted budget.
- **An action is judged by a later read, never by the receipt.** The dispatcher persists the nonce AND the intent
  (`DispatchRecord.perp`: what was asked, the size and reserve it was asked against) before the broadcast;
  `confirm` waits `PERPS_ACTION_DELAY_BLOCKS` (ten by default) after the receipt and re-reads the position and the
  spot reserve. An IOC that did not fill is CONFIRMED and said — the rung re-arms and re-plans, bounded per rung
  with the owner told once at the cap, the close rung never giving up. A simulated revert is classified by the
  venue's own error name: permanent when only the owner clears it, superseding when the world moved, transient
  when a budget or the reserve binds.
- **Two findings for D7** (`RISKS.md` §23): `protect` charges the grant's budgets on the EVM receipt, so an IOC
  the book does not fill spends reduce budget and moves nothing — a thin book can exhaust a period; and whether a
  third is the right de-risk fraction is a keeper knob the adversarial pass must answer.
- **Proof:** 45 keeper tests on the Foundry suite's scene (distance 4350 bps / HF 1.7699 at the open, the sizing
  numbers 67 and 104 reproduced, RISKS §23's 1.38×) over a behavioural HyperEVM fake driven through real viem —
  keeper 348 → **393** / 80 suites; the keeper's ABI seam 123 → **167** with the venue's fragment diffed against
  its artifact and `PERP_GRANT_SELECTORS` pinned to exactly `protect` with `allowCallback`. Every other suite
  unchanged (`docs/STATUS.md`).

## 2026-09-25 — Three things the cross-chain keeper path got wrong, found the day it gained its adapter; the lookup table's script; a cache that outlived the table

The first part of ROADMAP H3's internal wave over everything merged since 2026-09-16, read adversarially the
same day the bridge route gained its Base burner adapter: `docs/AUDIT-2026-09-25.md`. Fix commit `35dc728`.
CCTP = Circle's Cross-Chain Transfer Protocol; HF = health factor; LP = liquidity provision.

- **CC-1, Medium, this morning's own code.** `KeeperBaseBurner` handed the Base dispatcher a record whose
  `action` was the Solana rung's name; `planBurn` keys its close fraction on that name and knows only
  `burn-derisk` / `burn-emergency`, so every bridge burn would have been refused as unknown — protection that
  could not fire, behind a test that faked the Base dispatcher and never reached the planner. The record now
  names the burn action, and the adapter is tested end to end over the **real** `KeeperDispatcher` on the mock
  chain: one `closeLpAndBurn`, the message the router emits carrying the chooser's threshold (1000) and bound
  (2 bp of the expected proceeds plus one unit), the receipt judged through the adapter. The defect is pinned by
  a test that hands the planner the untranslated record.
- **CC-2, Medium.** The monitor's resume path built its own dispatch intent — the record and the pre-send write
  only — so a rung refused with "a Base burn is in flight, waiting" was re-dispatched the next tick with **no
  in-flight age**, and `bridgeDecision` would have burned a second time while the first was in Circle's hands.
  One intent builder now serves the fire path and the resume path. And a Base leg that **refuses** (no grant, a
  half-link, unreadable LP state, Circle's schedule outside the policy) no longer dead-ends the rung until the
  attempt cap: the Solana path answers it the same tick — the reserve, then the keeper-funded sale inside the
  Solana grant — with the Base refusal carried on the result. A FAILED Base send is left for the receipt.
- **CC-3, Low.** The bridge route never read the Solana grant's `allowed_rungs`; the Base grant has no rung
  mask, so a rung the owner excluded on Solana was taken on Base. Refused permanently, by name, before the Base
  leg is asked.
- **The address lookup table, scripted** (`c81083c`): `node solana/scripts/lookup-table.mjs` prints the 31
  static addresses both cross-chain transactions share — every one from `@zyo/shared`, plus klend's
  `["lma", market]` authority derived with the recorded seed — and the `create` and three `extend` commands for
  the founder; `--verify <table>` decodes the lookup-table program's own 56-byte layout and exits 0 / 1 / 2 for
  complete / short (the missing named, their extends printed) / absent. It signs nothing. The runbook's §4 item
  1 and `SOLANA-DEPLOY.md` §2b now point at it.
- **O-8, closed the same day** (`89e14dd`): the dispatcher cached the lookup table and Circle's fee account for
  the process lifetime, so a table extended after startup — which the founder's first devnet run will do, chunk
  by chunk — failed every delivery until a restart. A failed delivery now drops both caches and the next tick
  re-reads them. Two observations to `BACKLOG.md` §1b (O-9 the allowance tested on the need, O-10 a permanent
  Base refusal not escalated on its own).
- Tests: keeper **337 → 348** / 66 → 68 suites (`solana-dispatch-bridge.test.ts` new; `base-burner.test.ts`,
  `solana-monitor.test.ts` and `bridge-stages.test.ts` extended); Solana seams **14 → 22** (`lookup-table.test.mjs`).
  ABI seam and IDL seam unchanged.

## 2026-09-25 — Perps D2: the venue adapter and the short's health on chain, four D0b items closed read-only, and the founder's testnet script

BUILD-PLAN Stream D's first code, against the design of the same day (`PERPS-DESIGN-2026-09-25.md`). HF = health
factor; CCTP = Circle's Cross-Chain Transfer Protocol; ABI = application binary interface.

- **Read before written** (`VERIFIED-PERPS-FACTS-2026-09-14.md` §7, raw in `docs/research/hyperevm-reads-2026-09-25.json`;
  nothing signed): the `position` precompile's five words decoded against a live ZEC short and the API at the same
  second (D0b item 2 closed — `szi` negative for a short, `entryNtl` in 10^6); four more precompiles that answer —
  `accountMarginSummary` (the account value in one read), `perpAssetInfo` (margin table 52 and the size decimals on
  chain), `tokenInfo`, `coreUserExists`; **USDC has two contracts on HyperEVM** — Circle's `0xb883…630f` (Circle's
  page and the CCTP minter agree) and HyperCore token 0's linked `0x6b9e…0a24`, an adapter holding 674.76 M USDC whose
  `deposit(uint256,uint32)` pulls Circle USDC, emits the linked `Transfer` to the system address and hands the wei
  (10^8) to the caller's dex through a CoreWriter `sendAsset` — all read from one live transaction, which also fixes
  the CoreWriter encoding rule and action 13's tuple from chain (item 4's addresses closed); Circle's CCTP V2
  contracts on HyperEVM at Base's addresses with `localDomain() = 19` (item 5 closed); and the venue's own
  cross-margin liquidation formula reproduced its `liquidationPx` for every short sampled to 0.001 % (design §4
  verified against the venue's numbers, not its prose).
- **Built:** `packages/shared/src/perps.ts` — the venue facts, the CoreWriter encoders and precompile decoders (each
  refusing what it cannot decode), the short's distance and equivalent HF in integers, the ladder in distance terms,
  the top-up / reduce / reserve identities, the funding history's statistics (19 tests, the decodes pinned to the raw
  bytes beside the API). `contracts/src/libraries/PerpHealthLib.sol` — the shared ladder derivation in Solidity, value
  for value with `ladderBpsFor`, and the distance ↔ HF mapping. `contracts/src/libraries/HyperCoreLib.sol` — the only
  code that knows HyperCore's byte layouts. `contracts/src/venues/HyperliquidPerpVenue.sol` — `OilskinAccount`
  unchanged as the account, the venue its one peripheral: `fundCore` / `open` / `addMargin` / `reduce` /
  `withdrawToEvm` / `burnToBase` on the owner path, each re-recording the entry (D9), and `protect(rung, topUp,
  reduceSz)` on the keeper path inside a `PerpGrant` (rungs allowed, top-up and reduce budgets per period, slippage,
  the account's `grantEpoch` so `revokeAll` kills it too), refusing by name a rung the live equivalent HF has not
  crossed, a reduce at the top-up rung, a second position on the same HyperCore account, a venue whose parameters
  moved, a mark that disagrees with the oracle, a precompile that does not answer. 20 Foundry tests against
  `MockCoreWriter` and `vm.etch`ed precompile doubles (`test/mocks/MockHyperCore.sol`), every number produced by the
  TypeScript twin first. `scripts/perps-d0b-testnet.mjs` — the D0b gate as a script the founder runs on chain 998 with
  a throwaway key: the order bytes, action 7's unit, the adapter's spot dex, a fresh account's leverage, a contract's
  first credit, each recorded raw.
- **Finding, for the founder's §10 item 4:** the 1× reserve is the top-up from EXACTLY the repay rung to its disarm;
  a +10 % move in one tick lands 243 bps past the rung and the top-up to disarm is 1.38× the reserve. The venue
  refuses the shortfall by name (`ReserveShort`) and the keeper's policy must top up what the reserve holds.
- **Still a page's word:** action 1's and action 7's parameter tuples; the adapter's spot destination is inferred.
  Nothing is deployed; the first run of the script is the founder's.
- Suites: shared **160** (141 + 19); the ABI seam regenerated for the venue; contracts and web counts in `TESTING.md`.

## 2026-09-25 — The perps design (D1): a short's distance to liquidation as an equivalent health factor, so the ladder stays one ladder

BUILD-PLAN Stream D's first step after the facts, and the piece §4 calls "the one with no precedent in the tree":
`docs/PERPS-DESIGN-2026-09-25.md`, written before any code, for the founder to read (D1's own gate). Nothing is
built. HF = health factor; CCTP = Circle's Cross-Chain Transfer Protocol.

- **Two facts read today changed the shape** (`VERIFIED-PERPS-FACTS-2026-09-14.md` §6, raw bodies in
  `docs/research/hyperliquid-zec-2026-09-25.json`): Hyperliquid's `meta` now carries the margin tables, and ZEC's
  table 52 is "tiered 10x (2)" — 10× to $20 M notional, 5× above, so the maintenance margin is **5 %** for every
  beta-sized position (D0b's third item, settled); and Circle lists **HyperEVM as CCTP V2 domain 19** — Fast inbound from
  Base at 1.3 bp, Standard only on the way back (read both ways at 22:31 UTC, after a peer session's read caught the
  first draft saying Standard in both directions) — which is why the design keeps a reserve on HyperCore rather than
  bridging at a rung. CoreWriter's action table (quoted whole) has **no action that sets leverage or moves isolated
  margin**, so the account runs **cross margin with one position** and tops up through action 7. ZEC itself went
  **+44.1 % in the twelve days** between the two reads — on a 2× short that is the whole distance to liquidation.
- **The unprecedented piece, answered in one mapping.** The venue's own `liq_price` formula gives a short's up-move
  to liquidation `d`; a borrow at health factor HF dies on a fall of `1 − 1/HF`; so the short's **equivalent HF is
  `1 / (1 − d)`** and `packages/shared`'s `ladderFor`, `hysteresisFor`, D10's cap and the 1.05 floor run on it
  unchanged — the emergency rung is a **4.76 % move** on either kind of position, which is what the seconds of
  CoreWriter delay are for. The slider is the up-move ↔ the margin, both ways, with Sheltered at L = 1.5 (58.7 %)
  and Expert at L = 2 (42.9 %) as marks; the floor is proposed at L = 2 and is the founder's.
- **What else the design fixes:** the account (`OilskinAccount`'s shape with a `PerpGrant` in the Solana grant's
  shape, because nothing leaves the account and what must be bounded is how much of the short the keeper may
  close); the keeper's one instruction `protect(rung, topUp, reduceSz)` judged by the next read, not the sending
  receipt; USDC in and out through the user's Base account as the hub (one router change: a perp recipient and a
  burn to domain 19); the reserve in the HyperCore spot balance; the screen with the measured funding history and
  never a rate; nine module-specific risks; the test plan in the Solana module's order with **testnet as the
  localnet** (a forked HyperEVM cannot run the precompiles); seven decisions for the founder (§10); and a
  seven-item D0b gate (§2) that no encoder, valuation or rung is written before.
- **Named and not built:** the Kamino-funded composition — a loan and a short with opposite liquidation directions,
  each leg's gain the other's rescue over the CCTP rail — is v1.1 (§6).
- No suite changed; the tree's counts are the previous entry's.

## 2026-09-25 — The keeper chooses Fast or Standard from Circle's live numbers, and the Base burner adapter exists

`CROSSCHAIN-RUNBOOK-2026-09-13.md` §5's open item and `ROADMAP.md` §1's item 4: *"the keeper sends whatever
threshold the caller passes; nothing yet chooses Fast when the Fast allowance is exhausted."* Now it does, and the
piece that will carry the choice into a real burn — the adapter between the Solana dispatcher's "bridge" route and
the Base keeper's `dispatchBurn` — exists, so what the founder's two-key process has to build is the Base wallet and
nothing else. CCTP = Circle's Cross-Chain Transfer Protocol; bp = basis point.

- **The reads, recorded.** Circle's fee schedule and Fast allowance re-read live at 21:58 UTC (`/v2/burn/USDC/fees/6/5`
  1.3 bp Fast / 0 Standard, `/5/6` 1 bp / 0 — unchanged from 2026-09-12 — and an allowance of $54.4 M stamped with
  Circle's own time), verbatim in `docs/research/cctp-fees-2026-09-25.json`; the response schema from Circle's API
  reference and the one documented rule the choice rests on — *"If fees increase, your Fast Transfers may be degraded
  to Standard Transfers when the provided maxFee is below the required threshold"* — in `VERIFIED-SOLANA-FACTS.md`
  **Addendum 5**, with what a real transfer would still have to settle.
- **The choice, pure, in shared** (`parseCctpFeeResponse`, `parseCctpAllowanceResponse`, `chooseCctpFinality`,
  `CCTP_FINALITY_POLICY_DEFAULTS`): Fast at Circle's minimum plus headroom (1.3 bp → a 2 bp bound) under a ceiling;
  Standard when a fresh allowance figure says the amount cannot be Fast, or when Fast's minimum is above the
  ceiling; a refusal when the *Standard* minimum is above the ceiling, because that burn reverts on chain; and an
  unreadable schedule sends Fast at the ceiling, because Circle degrades a Fast request it cannot honour rather than
  failing it. The asymmetry is the whole design: a wrong Standard costs a protective rung minutes, a wrong Fast
  costs at most the bound. The bound is rounded **up** to the whole basis point the contracts take — `planBurn`
  floors its bps, so a 1.3 bp fee handed over as-is would have been a 1 bp `maxFee`, and Circle would have quietly
  turned every Fast burn into a Standard one.
- **The keeper's side** (`agent/src/solana/`): `CircleFeeClient` (the two bounded GETs, every network shape
  classified `unavailable` — a read that did not happen is a null the chooser has a rule for, never a failed rung);
  `KeeperBaseBurner`, the adapter; four config knobs with defaults that need no setting (`CCTP_MAX_FAST_FEE_BPS`
  10, `CCTP_FEE_HEADROOM_PCT` 50, `CCTP_ALLOWANCE_HEADROOM_PCT` 10, `CCTP_ALLOWANCE_MAX_AGE_S` 300 — runbook §4
  item 5). The bridge record carries the threshold and the bound the burn was sent with.
- **What building the adapter found**, none of it able to lose or lock funds (`ROADMAP.md` rule 3):
  1. The `BaseBurner` seam handed the Base dispatcher the *Solana* record, whose `account` is the PDA; `dispatchBurn`
     reads `solanaRecipient(record.account)` and matches `BurnedToSolana` on it, so every burn would have been a
     permanent "not a linked pair" refusal — nothing moved, nothing protected. The adapter hands over a record
     naming the Base account and writes that account onto the bridge record, so a later tick's `confirm` can judge
     the receipt without re-reading the pair; a bridge record without one is refused by name.
  2. The Solana path had no pre-send write for a Base burn: the Base dispatcher's `persistBeforeSend` was simply not
     given, so a crash between the broadcast and the store write would have re-dispatched a second burn with no
     trace of the first. The hook now rides the intent (`persistBeforeBurn`), the monitor writes the Base nonce and
     the closed ids on disk before the send — the same rule as C-MED-1 on Base — and a re-dispatch of such a record
     says "a burn may already be out" and re-reads the LP state before planning.
  3. The flooring above.
- Tests: shared **132 → 141** (the parsers on the recorded bodies, every rule of the chooser, the rounding);
  keeper **319 → 337** / 61 → 66 suites (`circle-fees.test.ts`, `base-burner.test.ts`, `solana-config.test.ts`; the
  monitor pins the pre-burn write on disk and the store's validation of the new bridge fields); ABI seam 123 / 123
  and IDL seam 77 / 77 unchanged.
- **Not done, and named:** the process that holds a Base key beside the Solana one (the founder's — runbook §4
  item 3 says exactly what it constructs), and one real transfer, which is also what would show what Circle
  charges on a Fast request it degrades for the allowance (Addendum 5, open item 1).

## 2026-09-20 — The web's Solana library signs on localnet for the first time, and finds three things

B5's last item: "a wallet-driven run on localnet." No browser and no real key — `web/test/localnet/open.test.ts`
hands `runSolanaOpen` and `runSolanaClose` a throwaway keypair as the `SolanaWalletLike` the wizard would hand
them, on the validator `solana/scripts/localnet.sh` starts, with the harness's mint authorities and the mock
Scope stamped fresh. What runs is exactly what a wallet signs: the hand-encoded instructions, the plan from the
demo snapshot, the step order, the error decoding; the dashboard's reader reads it back. Init, deposit, borrow,
grant; top-up, close, ZEC home, USDC home — 8 signatures, 10 ZEC and the USDC back in the wallet less a few
seconds' interest. `npm run test:localnet -w @zyo/web`; a row of `npm run status -- --all`.

Its first three runs each stopped on something the demo could never have shown:

- **A borrow at exactly Kamino's cap is refused** — klend's `BorrowTooLarge` — because its allowed borrow value
  comes from the obligation's own valuation (cTokens × the exchange rate, at its oracle prices) and lands a hair
  under the plan's. The slider's "most Kamino allows" was exactly the cap (HF 1.625); it is now a quarter of a
  percent above it (`VENUE_CAP_MARGIN_BPS`, HF **1.629** — where the localnet specs have always borrowed).
  `web/lib/solana/plan.ts`, pinned in `solana-plan.test.ts`.
- **The web's Grant was 165 bytes; the program's is 173** (`_reserved: [u8; 32]`, counted as 24). The first grant
  ever read from a live program was refused as "173 bytes or wrong discriminator" — a real user's position page
  would have failed the same way, while the keeper's layout had 173 all along. `web/lib/solana/reads.ts`; the IDL
  seam test now derives both account sizes from the committed IDL's types and pins the constants to them.
- **The close's last step planned a transfer of zero and was refused.** The USDC-left estimate was the pre-close
  balance less the debt (nothing, for a fresh position), while the close leaves the top-up margin less interest.
  `runSolanaClose` now reads each token's live balance before moving it home and reports a token the account no
  longer holds as done with nothing to sign. `web/lib/solana/execute.ts`.

None can lose or lock funds (`ROADMAP.md` rule 3): a refused borrow moves nothing, an undecodable grant is a page
that does not render, and USDC left after a failed transfer stays in the user's own account, movable at any time.
Web unit **211 → 212**, the signed path **1 / 1**.

## 2026-09-20 — The cross-chain loop's forecast in the Solana wizard, shown and not yet signed

B5's remaining web item besides the wallet-driven run. The loop (D6) is in beta by D11, nothing has crossed a
chain, and ROADMAP §3's fallback is that it ships behind a flag. So the wizard now shows the loop as the forecast
it is and says plainly what this build cannot yet sign.

- **A sixth screen, "Borrowed USDC"**, between the health factor and the review (`DeployStep`): keep the USDC on
  Solana (the default), or cross to the user's own Base account into an Aerodrome pool. The cells are the
  service's `/v1/forecast?crossChain=1` — priced by Kamino's rate after the borrow, the ZEC reserve's threshold
  and cap, the USDC pool's depth — Simple listing one cell per pool at its best setting, Advanced every pool ×
  setting with both models. The reserve of §14.3 is named on the screen as what stays on Solana whatever is
  chosen; a chosen pool shows what crosses, the user's net at this position's LTV, the two cross-chain
  disclosures, and the Base wizard's acknowledgment with the loop's own sentence. Only a safety refusal stops a
  cell (D4/D5).
- **The choice is gated** by `NEXT_PUBLIC_CROSS_CHAIN_LOOP`: off, the forecast is information and the option says
  the crossing is not in this build; on (the e2e server), a pool may be chosen, the review names both amounts,
  and the sign screen lists §14.6's four crossing signatures — record the Base account, burn to Base, receive and
  open, the cross-chain grant — as **not signable in this build**. The USDC stays on Solana until they exist.
- **The service's Kamino-side reader is one pure function** (`venueBorrowFromKamino`, `services/yield/src/solanaBorrow.ts`),
  extracted from the server so the demo generator can run it on the recorded capture:
  `gen-demo-forecast.mjs` now also writes `samples/demo-forecast-crosschain.json` (27 cells, mirrored into
  `web/lib/solana/`), pinned by `test/demo-forecast-crosschain.test.ts`. The Base snapshot regenerated byte-identical.
- Tests: yield **192 → 194**, web unit **206 → 211**, e2e **22 → 24** (6 skipped); the web's type check clean.
- **Backlog T-1 closed** by its own rule: twenty consecutive `npm run status` runs, twenty green prototype rows,
  the two non-zero exits in the series being the web unit suite against this entry's test mid-edit — named as
  such by the kept log. The 1,069 s hang was never reproduced under the instrumented harness; if it returns, the
  harness says which check it stopped after.

## 2026-09-20 — Advanced mode may tell the keeper not to sell ZEC; the Solana suites measured live

The last web item B5 listed as remaining besides the wallet-driven run: **the sell budget of zero.** Founder's
decision 1 (2026-09-12) is that the keeper may sell collateral, on by default; the grant's `sell_zec_per_period`
was always the whole collateral and nothing offered the owner the other setting.

- **The review step, in Advanced mode only**, asks whether the keeper may sell ZEC to protect the position. Yes is
  pre-selected. No sets the budget to zero and nothing else — every other field of the grant is the default's —
  swaps the "keeper may sell your ZEC" card for **"You chose: the keeper may not sell your ZEC"**, which says that
  rungs 3 and 4 then cannot act beyond idle USDC and that Kamino liquidates at a health factor of 1 whatever the
  keeper is allowed, and rewrites the grant step's sentence ("… and nothing else"). Simple mode shows no control and
  takes the default whatever was chosen before the switch (`web/lib/solana/plan.ts` `SolanaGrantChoice`,
  `SolanaReviewStep`, `web/app/solana/new/page.tsx`). The position card names a zero budget as the owner's choice.
- **The keeper's policy** (`agent/src/solana/policy.ts`) refuses a sale under a zero budget **by name** — "the owner
  chose repay-only … only the owner can add USDC, repay or close" — instead of calling it an exhausted budget that
  will roll over; `GrantBounds.sellAllowed` is read from the grant by the dispatcher.
- Tests: web unit **205 → 206** (the choice and the two sentences), keeper **318 → 319** (repay-only versus
  exhausted, told apart), e2e **20 → 22** (the Advanced control, the swap, and Simple's silence, at both widths).
- **`npm run status` stages the model table where it is read.** The first status run after the Mac's reboot came
  back with the web suite skipping one test and the prototypes "not parsed" — and, because the 18th's change keeps a
  red suite's output, the log said why in one line: `verify-toggle` crashed writing its grep report into a missing
  `/tmp/build`. The script had been staging `MODEL-NUMBERS.md` into `os.tmpdir()/build`, which on macOS is not
  `/tmp/build`, so on the founder's Mac the staging never reached the two consumers and the counts depended on a
  copy someone had run by hand. It now stages into `/tmp/build` once, before any suite; the toggle suite treats its
  report file as a report and not a check.
- **The Solana suites, measured today** on a fresh localnet from the 4.2.2 toolchain: program unit **12**,
  localnet **36 passing / 0 failing** in 42 s. The first attempt failed to deploy because the machine's active
  Solana release was 3.1.10 until it was switched mid-session — a 3.1.10 loader calls an SBPFv3 ELF an invalid
  file header. Recorded in memory, not a repo change.

## 2026-09-19 — The corrupted-store flake, named by the new harness on its first CI occurrence, and fixed

CI's prototypes job went red on the docs-only commit `c787de6` (run 35414440672), and for the first time the log
said which check: `verify-simple 129 / 1` on **"store: a corrupted store resets to fresh state on load with a boot
note and zero console errors"**, the whole run 36.7 s — the assertion flake of backlog T-1, not the hang. The cause
is in the pages, not the test's timing: both prototypes save on an interval (Simple on every price-jitter dispatch,
Advanced unconditionally every 4 s) and `save()` overwrites a store it cannot validate, so a tick between the
probe corrupting the store and the reload committing puts the valid state back and the fresh document boots
clean with no note. A two-core runner widens that window. Both probes now clear the old document's timers
before corrupting, and the Simple probe reports what it read instead of only the (empty) console errors.
Prototypes alone **130 · 116 · 62 · 6**; the hang stays open in T-1 on its own.

## 2026-09-19 — The reserve sized against ZEC's own history: a model for the founder, not a change

`ROADMAP.md` §1 item 4 and `CROSSCHAIN-RUNBOOK-2026-09-13.md` §5 both said the Solana-side reserve — the rung-2
requirement, 4.11 % of the debt at a 1.625 entry — had never been sized against a real ZEC drawdown. Now it has,
with every input stated and nothing in code changed: **`docs/MODEL-RESERVE-2026-09-19.md`**.

- **`services/yield/src/reserveSizing.ts`** — the pure model: close-to-low drops per window, a seeded block bootstrap
  of de-meaned returns, a replay of the record as it happened, and the ladder walk (one repay per episode under the
  hysteresis, de-risk selling exactly the ZEC that lifts HF to its disarm level, a top-up landing after a stated delay).
- **`services/yield/scripts/reserve-sizing.mjs`** — reads a dated Kraken ZEC/USD sample (`--fetch` writes a new one:
  15-minute, hourly, 4-hour and daily candles, 720 each) and prints the tables the document carries.
  **`samples/zec-usd-kraken-2026-09-19.json`** is the run's data; **`samples/reserve-sizing-pin-2026-09-19.json`** its
  headline numbers, which `test/reserve-sizing.test.ts` asserts the sample still reproduces. Yield **181 → 192**.
- **What it says.** On the bridge's timescale the reserve is not the constraint (0.14 % of hours in the last 30 days
  fell the whole rung-2→3 gap). Over a month the ladder's cushion is spent on two thirds of paths at ZEC's 130 %
  volatility; five reserves cut the share of paths on which the keeper sells ZEC from 39 % to 21 %, while an entry
  at HF 2.2 (LTV 29.5 %) cuts it to 15 % at one reserve — the entry is the lever. One requirement is short by the
  tick's overshoot on nearly every rung-2 event (`BACKLOG.md` O-7). The 45 % day of 2026-06-04 is in the record.
- The roadmap, the runbook and backlog O-1 point at the document; the multiple, the cross-chain entry mark and a
  top-up threshold are listed as the founder's options with the numbers beside each.

## 2026-09-18 — A stalled prototype suite names the check it stopped after, and a red suite's output is kept

Backlog T-1, the slice that row asked for. On 2026-09-16 the Prototypes row of `npm run status` came back
red three times while the same command alone was green; the third time it took 1,069 s and left nothing
but that number. Two things made it illegible, and neither was the flake: the harness had no way to say
which suite or which check it was stuck in, and `scripts/status.mjs` captured every suite's output and then
dropped it, so not one failing check's name survived. Both fixed; the flake itself is not explained, and the
row stays open saying so.

- **`prototype/test/_harness.mjs`.** The runner remembers the last check that completed. If none completes for
  90 s (`OIL_STALL_S`; the fuzz suite gets 300 s — one check there is 5,000 actions in one `evaluate`) it prints
  `<suite>: STALLED … last completed: "<check>"` and exits 124; Playwright's own exit handler kills the browser,
  proven by tripping it with `OIL_STALL_S=0.5` — no Chromium left behind. `done()` lists every gap of ten
  seconds or more between checks, and each summary line now carries the suite's seconds. Playwright bounds
  every navigation and locator action at 30 s, but `page.evaluate` and `browser.close()` carry no timeout,
  which is where a silent hang has to live.
- **`prototype/test/run-all.mjs`.** Each suite runs under its own 300 s ceiling (`OIL_SUITE_TIMEOUT_S`) and a
  timeout is reported by suite name with its wall time; `OIL_SUITE_TIMEOUT_S=3` proved the kill and the report.
- **`scripts/status.mjs`.** A suite that is not green keeps its whole output in `<tmpdir>/oilskin-status/<area>.log`,
  named in the terminal and in `STATUS.md`'s red sentence — which used to say the output was "in the terminal that
  produced this file"; it never was. The prototype parser reads the STALLED and TIMED OUT lines and puts the last
  completed check's name in the row.
- **The 390 px overflow probes settle instead of sampling.** Four in the Simple suite and three in Advanced used to
  read `scrollWidth` once after a fixed 80–200 ms sleep; `settledWidths` polls for up to 3 s and a layout that never
  settles fails by the same name with the same numbers. The corrupted-store probe is untouched: both pages set the
  boot note synchronously inside `load()`, before `window.__oil` exists, so nothing there is timing-sensitive on the
  page side — the kept log will say what it actually was.
- **Docs reconciled.** `ROADMAP.md` H2 had four boxes unticked that `git log` says closed on 2026-09-12 and 15: the
  A5 receiving side (`e931bc0`), Solana `deposit_for_burn` (`1bdbe63`), the pool-size refusal (`67307df`) and the two
  disclosures with the banned-words test (`937d4fa`, `b9849aa`). `BACKLOG.md` D-2 moved to Done: the untracked
  handoff bundle is gone from the tree and `git status` is clean.

Prototypes alone: **130 · 116 · 62 · 6** in 29.8 s, unchanged counts. The first `npm run status` under the new
harness, prototypes last after the seven suites before them: every suite green, the prototypes in 30 s at the same
counts — the flake did not show, one run of the twenty T-1 asks for. No other suite's count moved.

## 2026-09-16 — Four backlog rows closed, the open questions put in the RFP, and a ceiling on `npm run status`

Written up on 2026-09-18 from the commit messages, which carry the full reasoning; `ROADMAP.md` rule 7 sends
history here and the 15th and 16th had none.

- **O-5 and L-1 closed** (`3eb6937`). A Circle message that is not our burn now fails the rung **permanently**
  (`SolanaDispatchResult`'s `FAILED` arm gains `permanent?`) and the monitor abandons it on the first tick with
  one escalation, instead of re-logging the identical error every tick to the attempt cap — Circle is
  deterministic about a nonce. The dashboard's ladder line says the owner's raw `exec` is a hatch the ladder does
  not see (L-1's owed sentence). Tests named in `BACKLOG.md`'s Done table.
- **Backlog §6, all eight reaches** (`e6cd46a`). Nine invariant `Handler` actions reach the eight gaps
  `AUDIT-2026-09-11.md` W3-MED-3 named, each proved by the *effect* of its branch (`test_theEightNamedGapsAreReached`);
  180,000 calls, 0 failures. Two observations fell out and are recorded in `AUDIT-2026-09-16.md` and the backlog:
  G-1 (`tokenBudgetOf` does not consult expiry) and C-1 (`unwind` reverts wholesale under a refusing position manager).
- **The three questions go into the EVM RFP** (`dda0788`). O-4, G-1 and C-1 are §4b of `RFP-EVM-2026-09-13.md`
  as Q-A, Q-B and Q-C — decisions deliberately not made, each pinned by a test asserting today's behaviour, so a
  firm sees the code and the open question side by side.
- **A hanging suite is bounded** (`68755ef`). Every suite in `scripts/status.mjs` runs under a timeout (20 min;
  5 for the prototypes) and a timeout is reported as one, by name, not as "output not parsed". Backlog T-1
  opened for the flake itself; the 2026-09-18 entry above is its next slice.

## 2026-09-15 — ZEC becomes a set of forms; Door 2 opens; Door 1 is built and shipped dark

`docs/ZEC-FORMS-AND-DOORS-2026-09-15.md` §7, steps 1–7, in seven commits (`c1aec05`, dated the 14th, is step 1).
Nothing here enlarges what the 2026-12-11 freeze prices: no Solidity, no Anchor.

- **Step 1** (`c1aec05`): `packages/shared/src/zecForms.ts` — one row per form of ZEC, described by its properties
  rather than its brand, `verifiedIn` mandatory and a `docs/VERIFIED-*-FACTS.md` section. Two rows: `cbzec-base`
  (custodial, disabled — D3 stands, no Morpho market) and `zec-solana-bridged` (bridged, enabled on Kamino's ZCASH
  market).
- **cbZEC's price source catches up** (`07220e6`): the off-chain collateral row names Chainlink ZEC/USD, as decided
  2026-09-13 and read live in `VERIFIED-BASE-FACTS.md` Addendum 16; the Pyth claim it still carried, and the test
  titled for it, are gone.
- **Step 2** (`fed6189`): the collateral registry keeps its Base symbols and the cbZEC row points at its form
  (`zecForm: "cbzec-base"`) instead of keeping a copy; `CollateralSymbol` was deliberately not widened — a Solana
  mint with no Base address means nothing to the ~80 sites that consume the type as a Base table.
- **Step 3** (`90d5047`): the copy sweep found eleven places still promising cbZEC as collateral "in v1.1", three
  days after that was reversed. All gone; very little renaming was owed, because most "cbZEC" genuinely means the
  Coinbase token.
- **Step 4, Door 2** (`b9849aa`): `/onboard` opens with one question — where is your ZEC? — and four answers, each
  saying on the button whether a loan is reachable from there. `packages/shared/src/zecRoutes.ts` is the table;
  `zecRouteFaults()` fails the suite if a route claims a venue whose form is not enabled.
- **Steps 5–7, Door 1 dark** (`2c76ac0`, and `76a52cb` for the thirteen modified files a bare `git commit` left out
  — fixed forward, never force-pushed): the exit to a Zcash address the user controls is built end to end and does
  nothing, under two locks that are not the same lock — the operator's flag (`ZEC_EXIT_ENABLED`, exactly `"1"`) and
  the precondition (`docs/VERIFIED-ZEC-ROUTES-<date>.md`, Step Z1, not run), on which `/v1/exit-quote` answers 503
  `facts-missing` and fails closed on a `docs/` it cannot read. The lawyer's item is written down and
  `BETA-SCOPE-2026-09-13.md` updated.

## 2026-09-14 — README carries prose, `docs/STATUS.md` carries the numbers, and a generator writes them

`README.md` stated the contract suite's size **three different ways in one file**: 374 in the repo-layout
table, 380 in the run block, and neither matched the 388 the tree held that morning — itself long superseded
by **433**. The keeper (233 → 316), the yield service (131 → 179), the web app (152 → 199), shared (85 → 99)
and the root ABI seam (327 → 444) were stale the same way, and the "Verified state (2026-09-10, this tree)"
column dated the whole table to four days earlier. Every one of those numbers had been typed by a person.

- **`scripts/status.mjs` + `npm run status`** (new). Runs each suite, parses that runner's own summary line
  (forge's epilogue, `node --test`'s TAP counts, Playwright's, cargo's, mocha's, the prototypes' own line) and
  writes **`docs/STATUS.md`**: the suite table, what is deployed (parsed from `DEPLOYMENTS.md`, which is still
  empty on every row), the forecast verdict (read out of the generated `demo-forecast.json`), the audit history
  with the severities each record states, and an index of `docs/` built from an `ls`. `-- --all` adds the fork,
  cargo, localnet and Playwright suites; `-- --check` exits 1 when the file is stale. A suite whose output
  cannot be parsed is reported as unparsed — the script never writes a number it did not read.
  First generated run, all green: contracts **433 passed / 0 failed / 13 skipped** (446 total, 39 suites), root
  ABI seam **444**, shared **99**, Solana seams **14**, keeper **316** (+ ABI seam 123/123, IDL seam 77/77),
  yield **179**, web unit **199**, prototypes **130 · 116 · 62 · 6**.
- **`README.md` rewritten.** One screen before the first code block: what Oilskin does in plain words, who it is
  for, the risk slider (which the old README never mentioned), the two modules in two sentences each, how to run
  it, where to read next. No counts, no dated block readings, no contract paths in the opening. The repo-layout
  table lost its stale "verified state" column and gained the **`solana/`** row it never had; the audit
  paragraph names **waves 2 and 3**, the nightly invariant finding and the four passes of 2026-09-13, not just
  wave 1; the docs index is the generated one.
- **"A loan never crosses a chain" is gone** — it contradicted D6 as any reader would take it. Everywhere it
  appeared (`README.md`, `CLAUDE.md`, `package.json`, `SOLANA-ARCHITECTURE.md` §2 and §14) it now says what is
  true: **a loan stays on the chain it was borrowed on — debt, collateral and repayment never move; the
  borrowed USDC may cross by CCTP (Circle's Cross-Chain Transfer Protocol) to be deployed.** `package.json` also stopped calling the Solana module
  "designed, not built".
- **`TESTING.md`** says which of the two count tables was measured by a machine, and that its own is the one
  that can drift. `CLAUDE.md`'s reading order now names `STATUS.md`.

## 2026-09-13 — Five findings from driving the site, and the overflow test that could not have caught the first

The web app was walked page by page in demo mode at 1024 and 375 wide. Web unit **199 / 199**, e2e **18 passed /
6 skipped**, zero console errors on every page, before and after.

- **Collateral cards painted outside themselves.** At 1024 the cbZEC card's "disabled" chip ended 31 px past the
  card's right edge, in the gutter before the projection panel — `overflow-x: visible`, so nothing was clipped and
  nothing scrolled; it simply escaped. The same cards also **centred their content vertically** (a `<button>`'s
  default), so Price / Liq. threshold sat at three different heights across the row. Both fixed in
  `CollateralStep`: the card is a top-aligned column that may shrink (`min-w-0`), the header row wraps.
- **The e2e overflow test could not have caught it.** It measures `documentElement.scrollWidth` only — page-level
  sideways scroll — and its two viewports are 1360 and 390, neither inside the band where three cards sit beside
  the projection panel. It now also checks every collateral and strategy card against **its own** box at 1024.
  Reverting the fix makes it fail by name ("collateral-cbZEC: content 198px in a 167px card"), which is the only
  evidence a regression test is worth anything.
- **The forecast line is grouped, not shortened.** Every number D5 asks for is still there — both LP-net models
  are a decision, not decoration (`BETA-SCOPE` yield row) — but the run-on now wraps at its separators instead of
  mid-phrase, and the two-model comparison is one step dimmer because it qualifies LP net rather than standing
  beside it. The first attempt used `whitespace-nowrap` and pushed the 390 px phone sideways by 44 px; the
  overflow test caught that too.
- **The Solana step stopped printing its own title twice.** `BridgedZecStep`'s heading and the first disclosure's
  heading are one string by design (`SOLANA-ARCHITECTURE` §8 names the step after it), so the card now carries the
  body alone — two identical headings in a row read as a rendering fault.
- **The nav tab strip.** It shared a row with the controls from `sm` up, so between 768 and 1180 it was squeezed to
  a scrollable sliver and "ZEC on Solana" sat off-screen with nothing to say so. It takes its own full-width row
  below `xl`, which is where the 1180 px container can actually hold logo + tabs + controls. On a phone the nav's
  fourth row of chrome is gone: the "Demo" chip said exactly what the full-width demo banner below it says.

## 2026-09-13 — ROADMAP §1 stops keeping its own copy of the counts, and `git status` is clean

§1 was measured at `d2f7760` and never re-measured. By the end of the same day every number in its table was
superseded — contracts 388 → 433, the ABI seam 425 → 444, shared 85 → 99, the keeper 269 → 316, web 180 → 199,
the Solana localnet 26 → 36 — and its "not done" list still named four things that had since shipped: the
cross-chain loop (A5 + Stream C), the pool-size gate, the two audit packages and the launch parameters. This is
the same failure rule 7 names for `TESTING.md`, in the file that states the rule.

- **The counts table is gone from §1**, replaced by a pointer to `TESTING.md`'s summary, which is now the one
  place a suite's command and number live. §1 keeps only what it is for: which workstreams are done (deferring
  to `BUILD-PLAN` §4, reconciled at `18c8684`) and what is left.
- **The remaining list is rewritten to what is actually left**: the Sepolia deploy, the beta scope sign-off, the
  cross-chain loop's *operational* half (the two-key process, the address lookup table, the devnet ↔ Sepolia
  run — the code is built and nothing has crossed a chain), the two non-code questions behind it (Fast versus
  Standard, the reserve never sized against a drawdown), the founder's walk-through, and the H3 items.
- **`docs/handoff/` is gitignored**, so `git status` is clean rather than clean-except-one-line. Every file in
  that bundle is already in the repo at its real path and its own `CLAUDE-CODE-HANDOFF.md` says it is not
  committed. Ignored, not deleted — removing it is the founder's call, and it is one line to undo.

## 2026-09-14 — D12/D13 decided, and Stream D opened against chain reads rather than a plan

The founder took the trade and the venue: **perps is in beta, `MorphoBlueVenue` comes out of beta scope to
pay for the audit surface (D12), and Hyperliquid is the venue (D13).**

**What the verification pass proved**, at `https://rpc.hyperliquid.xyz/evm` on 2026-09-14T22:53:44Z:

- The **ZEC perp asset index is 214** of 234 — the index *is* the asset id a limit order takes.
- The mark and oracle **read precompiles agree with the API to the last digit**: `0x…0806` → 11,691,000 →
  **1,169.1000** against `markPx` 1169.1, and `0x…0807` → 11,692,826 → **1,169.2826** against `oraclePx`
  1169.2826. That fixes the price scaling as **10^(6 − szDecimals)** by agreement rather than assumption.
- `position(address, uint16)`, `spotBalance(address, uint64)` and `withdrawable(address)` answer without
  reverting, so their shapes are confirmed; `0x…0802` reverts on the input shapes tried.
- **Three facts are still taken from a document, and are marked as such**: the limit-order action bytes, the
  `position` struct's fields, and the margin table behind `marginTableId: 52`. The order encoder is not to be
  written until they are proven on testnet — the documented order scaling (10^8) disagrees with the
  precompiles' price scaling (10^4 for ZEC), which is exactly the sort of gap that becomes a silent bug.

**Stream D is in the build plan** — D0 done, D0b to D7 not started, in the order the Solana module proved:
facts, design, program, keeper, web, audit. Its one step with no precedent is **D1**: every rung the keeper
knows is a borrow against collateral, and a short against a spot holding fails the other way. Between this
file's two price reads **ZEC moved +9.9 % in 23 hours**, on a venue whose maximum leverage is 10× — the
liquidation distance of the short, not the funding, is what the keeper will have to watch.

**Morpho out of beta, precisely.** `MorphoBlueVenue` duplicates Aave's role for the same two assets, the
registry pointer was always staying Aave at launch, D3 keeps cbZEC off it, and it is disabled on Sepolia
because no market exists there. The code stays in the repo with its tests; it leaves the **frozen, audited
scope**, which is the part that costs money.

## 2026-09-14 — D11: the cross-chain loop is in beta; perps priced against the chain rather than guessed

Founder, 2026-09-14: *"These things need to be included in beta: cross chain loop, perps too. how feasible is
that?"*

**The cross-chain loop is in (D11)**, which closes `ROADMAP.md` §3's scope valve early. Defensible: it is
built on both chains, internally audited, and **already inside both RFP packages' scope**, so including it
adds nothing to the audit. Closing a valve means keeping a fallback, so one is written down now — if the
devnet ↔ Sepolia run has not passed by **2026-11-13**, the loop ships **disabled behind a flag** at the
freeze rather than the freeze moving. Nothing has crossed a chain for real yet; that is the one item left
that can still surprise us.

**Perps: accepted in principle, and the research it was resting on was wrong in the way that matters.**
Everything below was read from the venue's own API or from chain on 2026-09-13/14 and recorded in
`docs/VERIFIED-PERPS-FACTS-2026-09-14.md`:

- **There is no ZEC perp on Base.** Avantis lists BTC/ETH/SOL/XRP/HYPE; Synthetix left Base in July 2025. So
  the delta-neutral trade cannot be done on Base at all, and perps means a **third chain**.
- **Hyperliquid has one, and it is deep**: $476 M open interest, $284 M of 24-hour volume, 10× max leverage.
  It is the only **non-custodial** venue found with a ZEC perp — the others are exchanges, which would mean
  the user giving up their coins.
- **The funding is real, and better than the old estimate.** Measured over 31 days of hourly samples rather
  than one aggregator on one day: **+10.7 % to +22.4 % annualised paid to shorts**, positive in ~96 % of
  hours — but with extremes of −64 % and +241 % annualised. It goes on a screen as a measured history with
  its variance, never as a rate, and never as "yield".
- **The architecture fits, chain-verified.** CoreWriter (`0x3333…3333`) carries 544 bytes of code and its
  `sendRawAction(bytes)` selector `0x17938e13` appears in the deployed dispatch table; **the position belongs
  to the calling contract's own address**, so a per-user HyperEVM account owns its own short exactly as
  `OilskinAccount` owns its Aave position. It is EVM, so Solidity, Foundry, the ABI seam and the grant model
  carry over — much closer to a second Base than to a second Solana. USDC reaches it from Base **via CCTP**,
  the rail already built.
- **Cost: ~3–5 weeks and one genuinely new risk class** — the short leg can be liquidated, and the keeper's
  ladder knows only about borrows against collateral, not shorts against a spot holding.

`docs/PERPS-FEASIBILITY-2026-09-14.md` names the four options and the trade rule 2 requires, and recommends
two together: perps in beta, **tell the audit firms this week while they are still scoping and have not
quoted**, and take the Morpho venue — a second Base lending venue that duplicates Aave's role and is disabled
on Sepolia — out of beta scope to pay for the surface. One question blocks any code: is Hyperliquid the
venue, given the alternatives are custodial.

Also: `docs/handoff/2026-09-12-cowork/` deleted at the founder's request, after checking every file — six
were superseded earlier copies, one identical, and the two unique ones were the 2026-09-07 guide for moving
the repo onto the Mac. `git status` is now completely clean.

## 2026-09-13 — The Sepolia dry run re-proved against the live chain, six days on

`DEPLOY-SEPOLIA.md` §3's dry run was last run on 2026-09-07. Re-run today against live Base Sepolia — a
simulation only, no `--broadcast`, no key, nothing signed: **`SIMULATION COMPLETE`, `Chain 84532`**, every
deployment and the faucet mint simulated, and the script's guard clear. So no dependency has drifted in six
days, and Aave's reserve parameters are the ones Addendum 2 records (re-read the same day at block
46,775,968: WETH LT 8500 / LTV 8350, WBTC LT 8300 / LTV 8150).

- **The gas estimate has moved and the runbook now says so: 25,658,546 gas ≈ 0.000282 ETH**, up from
  19,505,395 / 0.000215 on 2026-09-07 — the tree has grown since, `ChainlinkOracleAdapter` and the
  cross-chain router code among it. §2c now recommends holding **0.05 ETH**, which covers §5.5's four
  signed transactions too and saves a second trip to the faucet.
- The runbook already told the founder to re-read the mainnet cbZEC/USDC tick before deploying; that it has
  genuinely moved (−24509 → **−24046**, 4.7 % in price) is recorded at §2d so the step reads as live rather
  than boilerplate.

## 2026-09-13 — `docs/BACKLOG.md`, the file ROADMAP rule 3 has been pointing at

Rule 3 says non-safety bugs go to `docs/BACKLOG.md`. The file did not exist, so everything deliberately
deferred was scattered across four audit ledgers as observations a reader had to go and find. It exists now,
gathered from what was already recorded — nothing new was invented, and nothing safety-related is in it.

Sixteen entries in six groups: the five open cross-chain observations (O-1, O-3 to O-6); the two limits D9
left on purpose (the owner's raw `exec` bypassing the re-record, and Solana's `deposit` not re-recording
because it only raises the health factor); the feed policy being derived once at startup, and the fact that
no measurement can bound a deviation-only feed's heartbeat; the forecast's display-only precision gap; the
two decisions the founder has deferred (`ChainlinkOracleAdapter.maxAge`, and the untracked `docs/handoff/`
bundle that is the only thing between `git status` and clean); and the eight handler actions the invariant
fuzzer cannot reach.

Each entry says **why it waits**, and three carry a "revisit before" — O-3 before any launch wider than D8's
25 addresses, O-4 as a question for the audit firm, and the eight fuzz gaps before the freeze, because an
auditor will ask what the invariants actually explore and eight named gaps is a better answer than a number
of runs. The file also says what is *not* in it: anything that can lose or lock funds, unbuilt scope, and
polish.

## 2026-09-13 — TESTING.md carries the command and the number, and nothing else (ROADMAP rule 7)

Rule 7 has been on the roadmap since it was written: *"`docs/TESTING.md` rows have become multi-page
changelogs inside table cells; that file is now expensive to read and is read often. History moves to
`docs/CHANGELOG.md`; each TESTING row keeps the command and the current count only."* It had not been done,
and the cost showed twice in one day — the summary claimed a superseded **407** for the contracts suite and
**442** for the ABI seam while the tree said 433 and 444, because the numbers were buried at the end of
7,600-character table cells nobody re-reads.

- **The summary table is now three columns of one line each**: area, the command as you would type it, and
  today's number. Longest line in the file: 7,600 characters → 2,314.
- The running notes worth keeping were pulled out of the cells and stated once, in prose: Playwright uses its
  own Chromium and a non-existent `CHROMIUM_PATH` is ignored; a stray server on :3111 will be tested instead
  of yours; a second Solana validator needs its own ledger, ports and `FIXTURES=` directory.
- **The commands are now the ones that actually work.** The prototypes row no longer carries the container's
  `CHROMIUM_PATH`, and the Solana localnet row carries `--skip-build`.
- **The dated slice log at the end is kept, not extended** — a banner says the changelog is canonical, that
  nothing new goes below the line, and that those sections describe the tree as it was on their date. They
  stay because several carry detail that never reached the changelog (slice J's Sepolia rehearsal package
  most of all) and because the audit ledgers cite them.

## 2026-09-13 — A8 closed: the forecast audited, and a stale Kamino sample no longer priced

**FORECAST-1 (Low, `AUDIT-2026-09-13.md` Part 4).** The forecast's two branches disagreed about a stale
sample. On Base, `rates.stale` pushes the refusal and the whole block is skipped, so **no** cell field is
set. On the cross-chain path the branch pushed the same refusal and then carried on: the borrow rate, the
liquidation threshold, the venue's LTV cap, the pool depth, and in §2 the entry LTV, the borrow amount and
the rate-after-borrow were all derived from a read the service had already declared too old. The sibling
view enforces the opposite on the same sample — `solanaBorrow.ts` refuses a stale read and returns with the
comment *"shows NO number derived from it (Base's rates_stale rule)"*.

The user-visible part: the strategy card renders a cell's numbers **beside** its refusal, not instead of it,
so a stale Kamino sample put a borrow rate and a year's net on screen under a red "rates are stale" line.
Nothing could be done with it — `allowed` is false and the button disabled — which is why it is Low.

**Fix:** one symmetric rule. A `venueUsable` binding is null when the sample is stale; the refusal and *which*
venue refused are still reported, and every derived field reads `venueUsable`, so a stale cross-chain sample
now yields exactly what a stale Base one yields — the refusal and nothing else.

- **Regression test verified to fail without the fix**: with `forecast.ts` reverted that subtest reads
  `not ok`; restored, `@zyo/yield` is **179 / 179** (+1).
- **Checked and found sound** in the same pass: the borrow curve cannot divide by zero on any input the
  reader admits (`optimalUsageRatio` of 0 throws at read; a 10,000 optimal makes the other branch
  unreachable); a pool that cannot fund a borrow yields `null` and the `pool_cannot_fund` refusal on both
  venues, never an optimistic rate; and `MAX_ENTRY_HF = 1_000` is safe now only because D10 caps the ladder —
  recorded because the two are safe together, not separately.
- **A8 is closed.** Every BUILD-PLAN step A1–A9 has had an internal audit pass.

## 2026-09-13 — Audit inquiries are out; both RFP packages re-measured at the current tree, and H1 reconciled

- **The founder sent the audit inquiries on 2026-09-13.** That was §0 of the roadmap — the one item with no
  slack — so the clock that decides the year is running. Kickoff windows from here: mid-October at the fast
  end, mid-December at the slow end. `ROADMAP.md` H1 ticked, with the date.
- **Both RFP packages re-measured at `18c8684`**, not `e1d57a4` as first cut. Firms will price from these, so
  the numbers have to be the tree's: EVM **6,446 lines of Solidity across 32 files** (was 6,213 / 30),
  tests 15,598 lines across **39 suites**, keeper 11,070 lines; Solana **2,644 lines of Rust**, 144 of them
  generated from shared. Suite counts refreshed: contracts **433 / 0 / 13**, fork **13 / 13**, ABI seam
  **444**, shared 99, keeper 316, yield 178, web 199, localnet 36, Rust 12, IDL seam 77.
- **Each package now carries a delta note** rather than leaving a firm to diff two hashes: the new
  `ChainlinkOracleAdapter` (audit as code — it is deployed by no script and its `maxAge` is deliberately
  unchosen), and the two trust-boundary changes D9 and D10 with pointers to `AUDIT-2026-09-13.md` Part 3.
- **H1's reconciliation re-verified at `18c8684`** in `BUILD-PLAN` §4: **A4 moves from in-progress to done**
  (its two open §2b questions are now D9 and D10, fixed on both chains); A8 records the day's three internal
  passes and names **A3 — the forecast service — as the only step still owed one**; A5 and Stream C unchanged,
  still on the founder's two-key process and the address lookup table. §6's grep list returns **zero on live
  files**.

## 2026-09-13 — D9: an owner action re-records the entry health factor, and the keeper's never does

**The defect (LADDER-1, Medium, `AUDIT-2026-09-13.md` Part 3).** The ladder derives from the health factor
a position was opened at, and `entryHfWad` was written by the open and by nothing else — while withdrawing
collateral is gated by the registry floor (1.25) and nothing else. The two rules disagreed about what a
position is. An owner who opened at **2.60** and then legally withdrew 51 % of their collateral landed at
HF **1.27** — above the floor, so the router allowed it — and was then **below their own derisk rung of
1.58**, so the keeper repaid the debt and closed their liquidity position seconds after they had
deliberately moved it. An owner who simply opened at 1.25 and sat at the same 1.27 was left alone: **the
more conservative opener was the one punished.**

**The decision (D9).** An OWNER action that moves debt or collateral re-records the entry, in both
directions. `StrategyRouter.unwind` now calls `_rerecordEntryHf` when `repaid != 0 || withdrawn != 0`.
Three exclusions, each a defect of its own if got wrong:

- **The keeper must not re-record.** Its protective rungs move debt too, and a keeper that could rewrite
  the ladder it is judged against would loosen its own bounds on every rung it fired. The router asks the
  account: **`OilskinAccount.keeperActor()`** (new, on `IOilskinAccount`) exposes the transient actor slot
  the account already kept — the keeper's address during `execAsKeeper`, zero on every owner path, zero
  outside any call.
- **An unwind that moves nothing must not re-record** — closing liquidity positions alone changes neither
  debt nor collateral, so the health factor is wherever the market has taken it, and writing that in would
  quietly relax the owner's chosen protection at the worst moment.
- **No debt, no record:** cleared to 0, which the keeper already reads as "run the registry floor's ladder".

**The Solana twins carry it too** — `withdraw`, `repay` and `close_position` — where the owner/keeper
distinction is free, because `keeper_protect` is a separate instruction. `deposit` is deliberately excluded:
it only RAISES the health factor, leaving the ladder tighter than it needs to be, which is the safe
direction. The owner's raw `account.exec` to the protocol still bypasses the router and so the re-record;
that is the documented exit hatch and is recorded as a known limit, not closed.

- Also: a `LADDER` import in `keeper_protect.rs` that had been unused in the parent module since
  `1bdbe63` moved it to `ladder_for_recorded`. **Removing it outright broke the build** — the test
  module picks it up through `use super::*` — and the three CI runs after `f3ab935` failed on
  `solana-program`'s `anchor build`, which compiles the test target to emit the IDL. It is now
  imported inside `mod tests`, where it is actually used: `cargo test` 12 / 12, `anchor build`
  exit 0 with no unused-import warning, committed IDL unchanged. Every other CI job was green
  throughout, including all three contracts groups, the ABI seam and static analysis.
- Measured: contracts **433 passed / 0 failed / 13 skipped** (39 suites, +7 — `EntryHfRerecord.t.sol`),
  ABI seam **123/123 strict** and the bundle regenerated for `keeperActor` (260 functions), agent 316,
  web 199, shared 99, Rust 12, Solana seam 14.

## 2026-09-13 — D10: the acting rungs stop deriving above an entry of 2.00, so the keeper cannot unwind a position that is nowhere near danger

**The defect.** The ladder is `rung = 1 + (e − 1) × k`, so every rung scales with the entry health
factor without limit. The wizard's slider runs from the floor all the way to "borrow nothing", so a
large deposit against a small borrow opens at a very high HF — and at an entry of 78 the rule put
**repay at 50.28 and derisk at 28.72**. The keeper would spend the owner's USDC and close their
liquidity position on something roughly fifty times clear of liquidation. Recorded as observation
O-2 on 2026-09-12 and left open; the founder decided it on 2026-09-13.

**The decision (D10).** `MAX_LADDER_ENTRY_HF = 2.00`. Above it the **acting** rungs — repay, derisk,
emergency — stop deriving and take the 2.00 ladder's **1.64 / 1.36 / 1.09** (disarms 1.73 / 1.45 /
1.18). **`warn` is not capped**: it only notifies, and telling a conservative owner their position
has moved a long way from where they opened it is exactly what they asked for. At entry 78 the
ladder is now warn < 71.07 (notify) and the cap's three acting rungs.

- **Nothing at or below 2.00 moved** — 1.25, 1.30, 1.55 and Kamino's 1.625 are byte-identical, rung
  and disarm, and the test asserts that explicitly rather than leaving it implied.
- Applied in **both twins**: `ladderFor` (float) and `ladderBpsFor` (the integer rule the Solana
  program runs), which agree rung for rung at every entry tested up to 78.
- **The Solana program** carries it too: `MAX_LADDER_ENTRY_HF_BPS` generated into `ladder.rs` from
  shared, and `health.rs` `ladder_for` capping the acting rungs; the Rust shape sweep now runs to
  25.00 instead of 5.00 so it crosses the cap.
- **Both prototypes' pinned block** mirrors it (byte-equal, and `verify-toggle` proves the mirror
  against shared rung for rung).
- **A consequence worth naming:** `reserveFractionFor` reads the repay rung, so the cross-chain
  reserve also stops growing with the entry — 5.2 % of the debt above the cap, where a 2.60 entry
  used to require 6.91 %.
- Measured: shared **99 / 99** (+1, the D10 test), agent 316, yield 178, web 199, Solana seam 14,
  Rust 12, prototypes 130 · 116 · 62 · 6.

## 2026-09-13 — Three things that would have gone wrong on Sepolia, and a test command that could not run on this Mac

The 2026-09-12 floor decision (1.25, and the 50 % product cap deleted) did not reach three places that
only bite at deploy time, which is why no suite caught them. Found by walking the Sepolia runbook as
if running it.

- **`scripts/sepolia-postdeploy-check.sh` would have FAILED on a correct deploy.** It asserted
  `entryHfFloorWad() == 1.55e18` and `maxOfferedLtvBps == 5000` for both assets — the old floor and the
  removed cap. The floor expectation is now one named constant (`ENTRY_HF_FLOOR_WAD`, default 1.25e18,
  overridable), and **both LTV rows are now DERIVED** from what the registry and the venue actually
  report — `min(LT × 1e18 ÷ floor, venue maxLtv)`, the registry's own formula — so a future floor change
  cannot rot them again.
- **`docs/DEPLOY-SEPOLIA.md` §5.2 taught the same three wrong numbers.** Corrected to 1.25e18, and to
  WBTC **6640** / WETH **6800**, with the derivation written out. Those follow from Sepolia's Aave
  parameters **re-read live 2026-09-13 at block 46,775,990** — WETH LT 8500 / LTV 8350, WBTC LT 8300 /
  LTV 8150, unchanged from Addendum 2 — and 1.25: the floor binds on both assets, the venue LTV does not.
- **`prototype/test/run-all.mjs` failed every suite on macOS** while each suite passed when run
  directly: it FORCED `CHROMIUM_PATH=/opt/pw-browsers/chromium`, the container's path, whenever the
  variable was unset. It no longer overrides the environment, and `_harness.mjs` now ignores a
  `CHROMIUM_PATH` that does not exist instead of forwarding it to Playwright. `node
  prototype/test/run-all.mjs` → **every suite green: 130 · 116 · 62 · 6.**
- **Both prototypes' pinned block** said `ladderFor(1.55) is HF_LADDER`; it is `ladderFor(ENTRY_HF_FLOOR)`,
  which is 1.25. One edit applied to both files, byte-equality re-verified.
- **`docs/BUILD-SPEC-2026-09.md` carried a History banner it never had** — it still said "all engineers
  build to THIS" while naming container paths, the `master` branch, "Base-first", and the deleted 5000
  cap. Banner added pointing at the plan of record, and the `maxOfferedLtvBps` line corrected in place.
  This was also the last live (non-History) doc matching BUILD-PLAN §6's grep list.

## 2026-09-13 — The feeds' own history, read whole: a 0.5 % deviation threshold, no ZEC heartbeat at all, and a keeper probe that was measuring volatility

- **The question Addendum 16 left open was `ChainlinkOracleAdapter`'s immutable `maxAge`.** Answering it
  properly meant reading whole histories rather than eight rounds: **1,000 rounds of ZEC/USD (10.61 days),
  600 each of ETH/USD and cbBTC/USD**, read read-only from Base and recorded as **`VERIFIED-BASE-FACTS.md`
  Addendum 17**.
- **ZEC/USD publishes on deviation only, at 0.5 %.** Of 999 consecutive publications, 998 moved the price by
  at least 0.50 % and all 999 by at least 0.333 %; **not one heartbeat publication appears anywhere in
  10.61 days.** So the heartbeat is longer than the largest gap seen (**17,920 s**) and **cannot be measured
  from history at all** — the largest gap is a lower bound, never an estimate. Addendum 16's 3,090 s figure
  is superseded as a cadence estimate; everything else in it stands. **No max-age is written anywhere**:
  Addendum 17 sets out the three honest ways to get one and leaves the choice to the founder (rule 4).
- **ETH/USD and cbBTC/USD do show a heartbeat: 1,232 s**, told from the near-zero price move that ends each
  of their longest gaps.
- **Finding FEED-MED-1 (Medium), `AUDIT-2026-09-13.md` Part 2.** The keeper derived each feed's staleness
  bound from `max(gap over the last 6 rounds) × 2`. Six rounds sampled in an active market contain only
  deviation-driven gaps, so the bound lands **under the feed's own heartbeat** — and when the market calms,
  every heartbeat publication reads stale, the account goes UNKNOWN and the ladder stops. That is C-HIGH-2's
  failure by a different route. Replayed over the real history: **34.7 % of possible start-up points on
  ETH/USD — a wired, live feed — derive a bound below its heartbeat, and at p90 the feed reads stale 59.0 %
  of wall-clock time.** cbBTC/USD escaped only because its median gap already is its heartbeat, which is why
  the fixtures never caught it.
- **Fix: the probe samples a WINDOW OF TIME with a cap on calls.** `readRoundHistory` walks back until the
  sample spans `FEED_HEARTBEAT_WINDOW_S` (**24 h**) or `FEED_HEARTBEAT_ROUNDS` (**120**, was 6). `FeedPolicy`
  carries `windowCoveredS` / `windowRounds`, both logged; a walk that could not cover the window is marked
  **`probe-short`** and takes the fallback rather than a tight bound it did not earn. p90 stale time falls
  **59.04 % → 0.00 %** on ETH/USD and **49.86 % → 4.48 %** on ZEC/USD. The defaults are the smallest pair
  that reaches 0.00 % on both wired feeds — chosen from the measurement, not picked.
- **`scripts/feed-cadence.mjs`** (new, read-only): reads any Chainlink proxy's own history and reports the
  gap distribution, which gaps were heartbeat publications and which were deviation-driven, and a replay of
  the keeper's rule at every start-up point. It **refuses to print a distribution if any round failed to
  read** — a gap measured across a missing round is a fiction — and says so explicitly when a sample contains
  no heartbeat at all, so it cannot hand back a volatility figure dressed as a cadence. Run it before
  choosing any max-age.
- Measured: agent **316 tests / 61 suites** (+5, `fixFEED1-heartbeat-window.test.ts`), ABI seam 123/123,
  IDL seam 77/77. No other suite touched.

## 2026-09-13 — cbZEC is priced from Chainlink ZEC/USD, exclusively: `ChainlinkOracleAdapter`, and the 18-decimal hazard pinned by a test

- Founder's decision, 2026-09-13: "use chainlink zec/usd for now exclusively until a cbZEC/USD source is
  available." Pyth is not read by the new adapter at all — its on-chain ZEC price was **8.88 days stale**
  at that moment, quoting $1,035.20 against Chainlink's $1,097.34.
- **`contracts/src/oracle/ChainlinkOracleAdapter.sol`** (180 lines, immutable, no admin), with
  `IChainlinkAggregator`. Chainlink is the only price source; it fails closed on a non-positive answer, an
  incomplete round (`answeredInRound < roundId`), a zero or future `updatedAt`, and an answer older than
  `maxAge`. There is no `refresh()` and no fee path: a push feed needs nothing posted before a read, which
  removes the Pyth adapter's whole update-and-refund surface. **The peg breaker survives the switch** and
  matters more, not less: the feed prices ZEC while the market holds cbZEC, and the aggregator's own
  `minAnswer` is 1 with an effectively unbounded `maxAnswer`, so the Aerodrome cbZEC/USDC TWAP is the only
  thing bounding it.
- **The 18-decimal hazard is a test, not a comment.** `FEED_DECIMALS` is read from the feed in the
  constructor and bounded to [1, 18]; an 18-decimal and an 8-decimal feed carrying the same dollar price
  must produce the identical oracle price, which is the guard against the 10^10 error that is the Moonwell
  cbETH failure class. `ChainlinkFeed.decimals` in shared is now `number`, not the literal `8` it had been.
- `CHAINLINK_ZEC_USD` moved from `null` to the verified proxy in `packages/shared`, in both prototype
  pages (byte-equal), and as `BaseAddresses.CHAINLINK_ZEC_USD`. **cbZEC stays registered-disabled: D3 is
  untouched, a price source is not a lending market.**
- **Addendum 16 corrected in the same commit.** Its first pass proposed a 6,180 s max-age from an
  eight-round sample; the new fork test disproves it — at the pinned block the feed's latest round was
  **8,228 s** old. No max-age is pinned anywhere; it is a deploy-time parameter needing Chainlink's
  published heartbeat or a much longer measurement.
- Measured: forge **426 passed / 0 failed / 13 skipped** (38 suites), fork **13 / 13** at block 51,222,568
  against the live feed, root ABI seam **442**, shared **98**, agent **311**, yield **178**, web **199** +
  typecheck clean, Solana **14**, prototypes **130 · 116 · 62 · 6**.

## 2026-09-13 — A Chainlink ZEC/USD feed exists on Base: read live, recorded, and every "no such feed" claim superseded

- The founder supplied the proxy on 2026-09-13; read read-only at block 51,260,504 (14:39:15 UTC) and
  recorded as `VERIFIED-BASE-FACTS.md` **Addendum 16**. `0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0`,
  `description()` "ZEC / USD", **`decimals()` 18** (every other Chainlink feed in that file is 8),
  `version()` 6, aggregator `0xb00e68fb…2e0e` reporting **`DualAggregator 1.0.0`**, live answer
  **$1,097.3405** 336 s old at the tip. Provenance: `owner()` is the same address that owns the four
  Base feeds the file already verified, and the answer matches two independent market trackers.
- **Measured, not assumed:** update gaps across rounds 996 → 1003 were 3,090 / 242 / 270 / 270 / 1,110 /
  1,052 / 1,350 s. The heartbeat and deviation threshold are published by no getter on the contract and
  were not read from a primary source, so none is typed anywhere; the keeper's own
  `buildFeedPolicies` rule over the measured maximum gives 6,180 s as the only defensible bound.
- **Nothing depends on it yet.** The addendum is the rule-3 prerequisite, not the integration. Three
  constraints are recorded for whoever builds it: 18 decimals (an 8-decimal assumption is off by 10^10 —
  the Moonwell cbETH failure class), the feed prices **ZEC and not cbZEC** so the peg cross-check and
  max-age bound of the existing `PythOracleAdapter` design carry over unchanged, and the aggregator's
  min/max answer are effectively unbounded so it offers no circuit breaker of its own.
- Superseded in the same commit (rule 6): the flat claim in `VERIFIED-BASE-FACTS.md`'s Chainlink section,
  `BASE-PIVOT-2026-09.md` §3b and its summary line, `CBZEC-2026-09.md` (where a Chainlink feed is
  condition (1) of the written adoption test, **now met**), and `docs/research/VENUES-2026-09.md` (where
  it is the precondition for Aave listing cbZEC). `packages/shared/src/base.ts` still carries
  `CHAINLINK_ZEC_USD = null` on purpose — changing it is the integration, which is a product decision
  (D3) and not this commit. Suites re-run because they parse the facts file: shared **93**, web **197**,
  yield **172**, agent **286**, prototypes **130 · 116 · 62 · 6**, all green.

## 2026-09-13 — The fork job is VERIFIED on the runner: `12 passed / 0 failed / 0 skipped at block 51,222,568`

- Run `34768905298` (`workflow_dispatch`, head `16cf235`, job `103754763916`, 16:32:50 UTC), with an archive
  endpoint in `BASE_RPC_URL`, printed the line the job was written to print:
  `fork: 12 passed / 0 failed / 0 skipped of 12 at block 51222568 (chain tip at run time: 51264012)`, the suite in
  78.84 s, and beside it `check-cbzec-b20: OK at block 51222568 (pinned), chain 8453` (code `0xef`, decimals 8,
  symbol cbZEC, `multiplier()` 1e18). Every other job in that run is green.
- **Every job in `ci.yml` has now proved itself on the runner** — not true from slice I (2026-09-12) until now.
  The fork job stayed NOT VERIFIED for a day and a half through three distinct causes, in order: no secret at all;
  a secret whose value was not a URL (`vm.createSelectFork: invalid rpc url`, Foundry then resolving it as a path
  under `contracts/`); and a secret pointing at a pruned node (`state at block #51222569 is pruned`). Each was
  read from the job's own output; the secret itself was never looked at.
- Recorded in `docs/TESTING.md` (the "Contracts, fork" row and the CI section) and `VERIFIED-BASE-FACTS.md`
  Addendum 10, which now carries the runner's line beside the founder's Mac's first run and says why the endpoint
  must keep archive state: the tip had moved ~41,400 blocks past `FORK_BLOCK` by then.

## 2026-09-13 — The fork job's second blocker: the RPC secret points at a pruned node, not an archive node

- With the URL fixed (secret updated 14:34:46 UTC) the job gets past `invalid rpc url` — it reads the chain tip
  (51,260,573) — and fails inside `setUp()` with `state at block #51222569 is pruned`, one backend also answering
  `HTTP 410 … This endpoint has been discontinued` from a Lava gateway. The endpoint serves the tip, not the
  state at `FORK_BLOCK`. Moving the pin forward is not a fix: a pruned node holds ~128 blocks.
- Probed read-only at exactly that block: `https://mainnet.base.org` and `https://base.drpc.org` serve it;
  `https://1rpc.io/base` returns the CI error character for character; publicnode returns 403 (archive needs a
  token). The whole job then ran locally against `mainnet.base.org` **cold** (`--no-storage-caching`, the state
  CI is in): **12 / 12 in 85.6 s**, plus `check-cbzec-b20.sh` OK at the same block. The suite, the block and the
  workflow are all sound; the secret's value is the one open item. `docs/TESTING.md` carries the table.

## 2026-09-13 — Slice L closed out: Actions runs again, the nightly is green on the runner, the fork job waits on the secret's VALUE

- The founder raised the Actions spending limit and created `BASE_RPC_URL` (14:22:24 UTC). Jobs start again: the
  run queued on `300550c` finished **twelve of thirteen jobs green**, `static-analysis` included.
- **The nightly is proven on the runner**: its 08:17 UTC cron died in 5 s on the billing block; dispatched by hand
  at 14:24 it is **success in 4 min 02 s, 10 / 10 invariants at 1500 × 120** plus `test_handlerPathsAreLive`
  (artifact `invariant-call-summary-34762589751`). No `--threads 1` was needed.
- **The fork job is still NOT VERIFIED** — but the reason moved from "no secret" to "the secret's value is not a
  URL": `vm.createSelectFork: invalid rpc url`, with Foundry falling back to resolving the value as a path under
  `contracts/` and `cast block-number` failing too, which together say the value carries no `https://` scheme.
  Nobody read the secret to learn that. The founder updates it and re-runs the job.
- `ci.yml` gains `workflow_dispatch` so a run can be re-taken without a commit (both workflows dry-parsed with
  PyYAML 6.0.3 plus the structural checks: runners, steps, one of `uses`/`run` each, pinned actions, resolvable
  `needs`, known expression contexts, five-field crons). A job reads secrets when it STARTS, so a run queued
  before a secret exists never sees it — that cost one attempt today and is written down in `docs/TESTING.md`.

## 2026-09-13 — Slice L: the fork job and the nightly's first cron run, as found (nothing to verify yet)

- The `BASE_RPC_URL` repository secret still does not exist (checked 02:42 and 04:47 UTC): the `fork` job stays
  NOT VERIFIED on every push; no RPC URL was looked for anywhere else. The nightly's 03:17 UTC cron had not fired
  by 04:47 UTC. From 04:34 UTC every Actions job in the repository fails to START — zero steps, the annotation
  "recent account payments have failed or your spending limit needs to be increased" — so the runs on `ecfb86f`
  and `fa578e2` are red without having run anything; the last complete CI results are `7a91157` (all green but
  `fork`) and `2913589` (green but `fork` and the peers' IDL-drift `web` red, fixed in `ecfb86f`). Both the secret
  and the spending limit are the founder's; `docs/TESTING.md` "CI" records the state.

## 2026-09-13 — Slice N: the stale references and the vocabulary sweep (BUILD-PLAN §6); every suite re-measured

- `/tmp/fix2` is gone from the tree's live text: the skipped web test pinned to the 2026-09-06 hand-off
  `MODEL-NUMBERS-v2.md` deleted (web unit 198 → **197**, 0 skipped), both prototypes' `OIL_CONTRACTS` comment
  points at `docs/CONTRACT-ABI.md`. The gate vocabulary: the report's summary line is "No pool × setting beats the
  borrow on both models…" / "Beats the borrow on both models:" (`lp-sim.py`, the three parsers, the report
  regenerated through the tool at the same block), the title "the Base module's yield model"; README's "only when
  the yield gate says that pool clears the borrow rate" → the forecast and the acknowledgment; "the yield gate reads"
  (RISKS §16, shared comments, `web/lib/math.ts`) → the yield service / the forecast; "Base-first" in the prototypes
  and their suites → "the Base module". `SETUP.md`'s CI paragraph (pre-slice I) now describes the workflow.
- Re-measured at `ecfb86f`: forge **404 / 0 / 12** (36 suites), root ABI seam **440**, shared **93**, Solana seams
  **14**, keeper **271** + 113/113 + 77/77, yield **172**, web unit **197 / 0 / 0**, e2e **18 / 0 / 6**, prototypes
  **130 · 116 · 62 · 6**; `docs/TESTING.md` Summary and `SETUP.md` carry them, dated.

## 2026-09-13 — Slice M, the refresh: the demo snapshot at block 51,241,497 (04:05:41 UTC), one read-only command

- `scripts/refresh-demo-snapshot.mjs --block latest` (→ 51,241,497, the tip less a 20-block margin) re-read
  everything the demo quotes at one block: the yield sample pinned (publicnode), the model, the ledger
  (`docs/research/ledger-read-51241497.json`), the USDC reserve read from the same words, both demo recordings,
  the facts file's top ledger (the 2026-09-12 read as the drift column), `web/lib/demo.ts` and the banner,
  both prototypes' `OIL_CHAIN_READ` and `OIL_MODEL`, `docs/MODEL-NUMBERS-2026-09-13.md` (2026-09-12's carries
  the superseded banner). USDC borrow 4.5174 → **4.5143 %**; the gauges' staked liquidity fell 62 % / 74 % on
  the two majors so a marginal staker's emissions nearly tripled; the best cell is −3.75 % (break-even 1.72×),
  every priced cell still negative, nothing clears — `RISKS.md` §14 re-written from the report, not softened.
- The pin test found the sim without the gate's plausibility ceiling: `lp-sim.py` now refuses
  `emissions_implausible` in `gate.ts`'s order from the gate's own constant (`model-inputs.json` `bounds`,
  pinned by `model-pin.test.ts`), and the report prints no net figure for such a cell. The closed form's
  tolerance breach moved to cbBTC/USDC working (6.03 pt), named in the test and in `RISKS.md` §21.
- The kit's levers measured on the pages' own `gate()` and moved by the tool: ×12.2 → **×3.17**, ×8.67 →
  **×23.1**, the whole-multiple lever ×5 → **×2** (cbBTC/USDC opens at ×1.72). Every test that typed a snapshot
  figure derives it or is re-pinned to the 2026-09-13 report (`docs/TESTING.md`, the four rows). The tool also
  learned: `latest` = tip − 20, a 6 s GeckoTerminal pace, `--redo-model`, the sim's exit 1 as a reported breach.
- Suites: yield **172**, web typecheck clean, unit **198** (197 + 1 skipped), e2e **18 / 0 / 6**, prototypes
  **130 · 116 · 62 · 6**. A further run at the same block is byte-identical. Nothing signed, no acceptVenue.

## 2026-09-13 — Slice O: the day's three fixes as properties (`AUDIT-2026-09-12.md` "Properties")

- `contracts/test/audit-regressions/DustLegProperty.t.sol` (1 fuzz over leg, `quotedIn`, quoted price inside the
  band, tolerance up to the cap): `StrategyRouter._toUsdc` either attempts the swap under the adapter's floor of
  at least one USDC unit — `Swapped.minOut` equals `minOutFor`, or the refusal is for that floor (the router's
  `TooLittleReceived`, the adapter's `InsufficientOutput`) — or emits `DustLegKept(account, token, amount)` and
  leaves the token balance untouched; a zero floor never reaches the router. NI-HIGH-1 as a property, not four
  cases. A halmos harness would be `RouterBalanceHalmos`'s cost for no new reach (said in the ledger).
- `contracts/test/audit-regressions/ToRatioToleranceBound.t.sol` (2 fuzzes): `SlipstreamLpVenue.toRatioToleranceBps`
  ≤ min(BPS / 2, `SWAP.MAX_SLIPPAGE_BPS()`) for every band the venue accepts and for any ordered pair — the bound the
  Aderyn `unsafe-casting` suppression relies on. Forge 388 → **391** / 0 / 11 (35 suites).
- `agent/test/valuation.test.ts` (+2): `evaluateSnapshot` is a pure function of the snapshot, and no snapshot
  carrying a single applied poison evaluates to OK, whatever the baseline; the sticky-UNKNOWN property stays as
  fixed in `0ce71c5`. Agent 269 → **271**, `verify-abi` 113 / 113, IDL seam 77 / 77.
## 2026-09-13 — Solana B5, part 2: the web flow — wallet, five-screen wizard, position page with the exit hatch

- **`/solana/new`**: Kamino's own words about bridged ZEC first (a dated quotation held equal to the facts file
  by test) and Oilskin's additions — the bridge is upgradeable and the only minter, Circle can freeze USDC,
  Kamino's owner can change every parameter, the way out is through the program and its upgrade authority; the
  amount beside the pool as it is (`/v1/solana/borrow`: what it can lend today, the rate now, the deposit room,
  with the slot); the Base slider on Kamino's numbers with **Kamino's 40 % cap (HF 1.625) named as the lowest
  offered**, the rate **after this borrow**, `ladderFor(entryHf)` in words; review with every number's slot and
  the disclosures; sign — `init_account`, `deposit`, `borrow`, `grant` as separate transactions, each refusal
  decoded to the program's error and said plainly. **`/solana`**: the wallet's account, collateral and debt, the
  HF recomputed from Scope beside Kamino's cached one, the keeper's grant and budgets, and one button that repays
  everything and brings the ZEC home (top-up, `close_position`, `transfer_out`), plus revoke. Instructions are
  hand-encoded from the committed IDL (`web/lib/solana/idl.generated.ts`, `scripts/sync-solana-idl.mjs`) and
  pinned by a seam test; a demo snapshot of the market (the yield evaluator on the 2026-09-12 capture) runs the
  surfaces when no cluster is named. +18 web unit tests (198), +2 Playwright scenarios. Not yet: a wallet-driven
  run against localnet; the cross-chain forecast.

## 2026-09-13 — Slice M, the tool: the demo snapshot refresh as one read-only command

- `scripts/refresh-demo-snapshot.mjs --rpc <url> --block <n|latest>`: the yield sample pinned to the block
  (`backfill -- sample --block N` — `sources/aave.ts` `sample(block?)`, `sources/gauges.ts` `sample(…, block?)` /
  `gaugeFor(…, block?)`: every `eth_call` carries the tag, the sample is stamped with the block's timestamp and
  says `pinned`), the model on it, `scripts/ledger-read.sh` parsed into `docs/research/ledger-read-<N>.json`,
  the USDC reserve read from the same words, the demo payloads, the facts file's top ledger (regenerated from
  the record, the previous read as the drift column), `web/lib/demo.ts` and the demo banner, both prototypes'
  `OIL_CHAIN_READ` and `OIL_MODEL`, the kit's disagreement-band levers measured on the pages' own `gate()`,
  `docs/MODEL-NUMBERS-<date>.md` with the superseded banner on its predecessor, the dated names in the yield
  tests, a drift table. Idempotent at a block; `--force` redoes it. `RpcClient` gains `paceMs`
  (`RPC_BATCH_SIZE` / `RPC_PACE_MS` in the backfill) because `mainnet.base.org` refuses a batched burst.
  Yield 167 → **172** (+5 `sample-block.test.ts`). `docs/TESTING.md` "Slice M, the tool", `YIELD-SERVICE.md`.
- Bootstrapped at the 2026-09-12 ledger's block 51,226,072 (nothing re-sampled): the top ledger is now the
  generated shape with every figure unchanged; Pyth's `publishTime` reads 2026-09-04T19:29:54Z (the doc had
  typed 00:49:54Z) and the demo payloads carry the committed model's own stamp (they named one three
  regenerations older); the hour-after pool observation moved into Addendum 14, which the top now cites.
  Levers unchanged (×12.2 inside ×12.16–×12.25; ×8.67 inside ×7.06–×10.23).

## 2026-09-13 — The two audit packages, at a measured hash

`docs/RFP-EVM-2026-09-13.md` and `docs/RFP-SOLANA-2026-09-13.md` (BUILD-PLAN A9 and B7). Each follows the
shortlist's six-item shape: the scope measured from the tree rather than estimated (6,213 lines of Solidity in
30 files; 2,592 lines of Rust, 141 of them generated and seam-pinned), what to read and in what order, the
trust model in one page, the invariants already asserted **and the six we want attacked**, the launch
parameters, and the six questions asked identically of every firm so quotes compare.

Two things both packages do deliberately. They name `e1d57a4` as the hash the scope was measured at while
stating that the audit target is the freeze tag `beta-audit-1` expected 2026-12-11 — an inquiry can go out
before a freeze, and the calendar is the binding constraint. And they leave the launch parameters blank:
deposit cap, allowlist size and day-one funds at risk are the founder's numbers, they size both the audit and
any bounty, and neither package should be sent with them invented.

The Solana package also states what has not been proven — nothing has crossed a chain for real; the burn is
proven against Circle's cloned program and the delivery only up to its signature check, which is as far as a
localnet can go without Circle's attester keys.

## 2026-09-13 — Internal audit of the Solana module and the cross-chain code: two fixes, six observations

`docs/AUDIT-2026-09-13.md` — the first adversarial read of everything built today (A5.1, B3.1, A5.2, Stream C)
and the standing B6 pass over the Solana program and keeper.

- **S-1, medium:** the bridge stall window could never expire. A burn's age was measured from the dispatch
  record's `updatedAt`, which every tick rewrote, so it read about zero for ever — a rung stuck behind an
  outage at Circle would have waited indefinitely instead of falling back to the keeper-funded sale after
  thirty minutes. Measured from `createdAt` now, with a regression test that ages a record by two hours.
- **S-2, medium:** `closeLpAndBurn` required only that Circle's fee be below the amount burned, so a
  compromised keeper — still inside its USDC budget, still burning to the user's own account — could authorise
  a fee of the whole burn less one unit and almost nothing would arrive. Capped at 1 % (`MAX_CCTP_FEE_BPS`)
  against Circle's real 1.3 basis points, refused as `MaxFeeTooLarge`. The design's claim that a compromised
  key "can at worst churn within budgets" is true again.
- Six observations recorded rather than changed, each with why it is a judgement: the reserve unspent while a
  bridged rung crosses the full need, an entry HF unbounded above, the keeper paying the delivery's rent, a
  Solana recipient the router cannot verify, a mismatch re-logged every tick, and the reserve being a
  burn-time check the owner may withdraw past.
- Contracts 404 → **407 / 0 / 12** (37 suites); ABI 440 → **442**; keeper 310 → **311**; web **199**.

## 2026-09-13 — Stream C: the cross-chain glue — Circle's attestation, the Solana delivery, and the runbook

The five-step rung is now a **resumable stage machine** (`docs/CROSSCHAIN-RUNBOOK-2026-09-13.md`): each stage is
recorded before it is taken, the monitor re-enters a SENT record every tick, and a crash between any two stages
loses nothing. Anything that is not a disagreement is a wait — a pending attestation, an unindexed burn and a
service outage all leave the rung open; only a message that is not the burn we made, or a reverted transaction,
ends one.

- **`packages/shared`**: the receive-side accounts and seeds, Circle's attestation paths, and
  `parseAttestationResponse` — which decodes the raw message bytes with our own codec, because Circle
  **null-fills its decoded fields for a non-EVM destination** (observed live, recorded in
  `docs/research/`). Nonce, recipient, amount and domain must all agree or nothing is delivered.
- **`agent/src/solana/attestation.ts`**: transport only, with a request the deadline genuinely cancels.
  **`delivery.ts`**: `receive_message` built from Circle's own seeds, with the recipient read back out of the
  message bytes — the keeper is a relayer on that step and the USDC can only go where the burn already said.
- **The dispatcher** drives burn-sent → burn-confirmed → attested → delivered and then stops: step 5 is the
  ordinary Solana repay, reached because `bridgeDecision` now routes on whether the account's idle USDC covers
  the need. That one rule is what ends the sequence instead of burning a second time.
- **Found by the validator, now enforced:** a delivery is 1,264 bytes as a legacy transaction (limit 1,232), so
  it rides a v0 transaction with an address lookup table; without one the keeper refuses by name. The table
  joins the deploy runbook.
- **`VERIFIED-SOLANA-FACTS.md` Addendum 4**: every receive account derived and read, the token messenger
  decoded, the 2-of-2 attesters, and the fact that CCTP pays a delivery out of a **custody token account**
  rather than minting — so Solana's 2-of-4 USDC mint multisig is irrelevant to a receive.
- Shared 93 → **98**; keeper 299 → **310**; localnet 34 → **36**.

## 2026-09-13 — A5.2: the keeper's cross-chain pair — the Base burn as a keeper action, up to the attestation

- **Base keeper** (`agent/src/dispatch`): `planBurn` / `grossForFee` (one `closeLpAndBurn` per pool, the need
  grossed up for Circle's fee, the rung's fraction as a cap), `KeeperDispatcher.dispatchBurn` (the recipient the
  router records must be the Solana Account's USDC token account; the burn selector's own grant; ids priced by
  simulating the burn) and `confirmBurn` (our event, Circle's and the transmitter's message must agree; the
  message and nonce kept on the record for the delivery). The keeper's router ABI gains the burn surface;
  `cctpMessengerAbi` / `cctpTransmitterAbi` are pinned to shared's keccak of the verified signatures.
- **Solana keeper** (`agent/src/solana`): `pair.ts` — the mutual-link rule and the bridge decision; the
  dispatcher routes a linked pair's rungs 3–4 through an injected `BaseBurner`, waits while a burn is in flight
  and falls back to the sale past the stall window; the monitor records `crossChain` on the account and
  `bridge` on the dispatch. Config: `BASE_RPC_URL`, `BASE_ROUTER_ADDRESS`, `BRIDGE_STALL_S`.
- Seam: GRANT_SELECTORS carries the second root call; the guard is now "exactly these two". Keeper 271 → **286**,
  seam 113 → **123**. `CONTRACT-ABI.md`: the second grant a cross-chain account issues, and rule 8's sum.
- Not built (Stream C): the two-key process, the attestation poll, the Solana delivery and the repay after it.

## 2026-09-13 — B3.1: the Solana side of the loop — entry record, per-position ladder on chain, the reserve, `deposit_for_burn`

- **Program** (`SOLANA-ARCHITECTURE.md` §14 as built): `UserAccount.entry_hf_bps` written by `borrow` and
  `base_account` by the new `set_base_account` (from the reserved bytes; layout unchanged); `health::ladder_for`,
  the integer twin of shared `ladderBpsFor`, and `keeper_protect` judging THAT ladder — the D7 parity the program
  lacked (a 1.625 entry runs 1.57 / 1.40 / 1.23 / 1.06, and the floor's rungs refused the keeper there);
  `health::reserve_units_for`; `deposit_for_burn` — refresh, the reserve check (`ReserveShort`), one CPI into Circle's
  TokenMessengerMinterV2 with the Account PDA as the burn authority (`cctp.rs`: Circle's account order and Borsh
  params, the discriminator generated from shared's preimage). Generated constants: the derivation set in
  `ladder.rs`, Circle's programs / PDAs / seeds / domains / discriminator in `addresses.rs`.
- **Keeper** (`agent/src/solana`): the account layout decodes the two fields; the monitor derives each account's
  ladder from the record with the same integer rule (`resolveLadder`, the Base twin) and writes the disarm level on
  the dispatch record; the dispatcher sizes to it.
- **Localnet:** the two CCTP V2 programs and five state accounts cloned; `crosschain.spec.ts` (8) proves the record,
  the link, the refusals, a real burn and the message Circle would attest; 26 → **34**. Program unit 8 → **12**,
  seams 12 → **14**, IDL re-synced. `scripts/localnet.sh`: a second validator must name its own `FIXTURES=`
  directory (the specs read `OILSKIN_FIXTURES`) — the script had been replacing the running validator's mint keys.
- Settled by the run, for the web and the deploy: the burn rides a v0 transaction with an address lookup table
  (Kamino's market table plus an Oilskin table for the CCTP PDAs, created at deploy).

## 2026-09-13 — A5.1: the cross-chain receiving side on Base — `openLpOnly`, `setSolanaRecipient`, `closeLpAndBurn`

- **`StrategyRouter`** (BUILD-PLAN D6 / A5; design `SOLANA-ARCHITECTURE.md` §14): `openLpOnly` puts USDC the
  account already holds — minted into it by Circle's CCTP V2 from the user's Solana account, with no signature
  from the account — into one Aerodrome position with no supply, no borrow and no entry-HF record;
  `setSolanaRecipient` lets the owner record the account's USDC token account on Solana as the one place a
  burn may go; `closeLpAndBurn` runs `unwind`'s close-and-settle leg then approve-exact → `depositForBurn`
  → approve-zero on Circle's TokenMessengerV2, so a keeper grant's USDC budget bounds what leaves and no key
  can redirect it. Two immutables (`CCTP_MESSENGER`, `SOLANA_DOMAIN`; zero = the loop is off, as on Base
  Sepolia), three events, five errors; `_closeAndSettle` / `_toUsdc` take the leg's inputs instead of
  `UnwindParams` (semantics unchanged; the NI-HIGH-1 dust-leg rule stands).
- **`interfaces/ICctpV2.sol`** transcribed from the verified implementations (Addendum 3); `Deploy.s.sol`
  carries the messenger, transmitter and domains from the facts file, guards them last (`CctpDrift`,
  `CctpDomainDrift`), and `DeploySepolia` turns the loop off. **`test/mocks/MockCctpV2.sol`**: the transmitter
  and messenger doubles building and parsing the V2 message byte for byte (a real burn on the mock USDC).
- Suites: contracts 388 → **401** / 0 / 12 skipped (34 suites); fork **12 / 12** at block 51,222,568 (one real
  `depositForBurn` from an account, native USDC burned); ABI 426 → **440**; keeper seam 113 / 113.

## 2026-09-13 — Shared: the integer ladder twin, the cross-chain reserve rule, the CCTP V2 constants

- **`packages/shared/src/health.ts`**: `ladderBpsFor(entryHfBps)` / `hysteresisBpsFor` — `ladderFor` in
  basis points with no float, the rule the Solana program derives a position's rungs with (§14.2); the
  generated constants it needs (`LADDER_RUNG_FACTORS_PCT` 91/64/36/9, `EMERGENCY_HF_MIN_BPS`,
  `HF_HYSTERESIS_{MIN,SCALE,SPAN}_BPS`); `reserveFractionFor(entryHf)` and `reserveUnitsFor(debt, entryHfBps)`
  — the rung-2 requirement (disarm₂ − rung₂) ÷ disarm₂, rounded up in base units (4.11 % at 1.625). The test
  walks every entry from 1.10 to 5.00 asserting the two ladders agree rung for rung.
- **`packages/shared/src/cctp.ts`** (new): domains 5/6, the finality thresholds, the 10 M burn cap, the Base
  proxies + implementations + verified selectors, the Solana programs, seeds, PDAs and `deposit_for_burn`
  param order, the V2 message byte layout with `encodeCctpBurnMessageV2` / `decodeCctpBurnMessageV2`
  (what the Base mock and Stream C build and read), `evmAddressToBytes32` both ways, and a dated fee snapshot
  that no code reads as a live number. Every address is pinned to `VERIFIED-SOLANA-FACTS.md`. Shared 85 → **93**.

## 2026-09-13 — D6 design before code: the cross-chain loop's Solana side and the CCTP V2 call shapes

- **`docs/SOLANA-ARCHITECTURE.md` §14** (§13 no longer lists moving USDC between chains as another product):
  the Account records `entry_hf_bps` and `base_account` (carved from the reserved bytes, layout length unchanged);
  the program derives the ladder from the entry HF with the integer twin of shared `ladderFor` — D7 parity, since
  the floor's ladder refuses the keeper at the rungs a 1.625 entry actually needs; the reserve is the rung-2
  requirement `R = D × (disarm₂ − rung₂) / disarm₂`, enforced by `deposit_for_burn` and reported (not enforced)
  on `transfer_out`; `deposit_for_burn` as one CPI with the Account PDA as the burn authority, mint recipient =
  the recorded Base account; the mirror on Base (`setSolanaRecipient`, `closeLpAndBurn`); who signs each of the
  five steps in both directions; the keeper's pair rule (mutual links or no pair); what localnet can prove. One
  product question left to the founder: an automatic keeper-run `openLpOnly`.
- **`docs/VERIFIED-SOLANA-FACTS.md` Addendum 3** (read 2026-09-13 03:11–03:16 UTC, Base block 51,239,874 /
  51,239,965, Solana slots 446,596,935–446,597,739): the implementations behind both Base proxies and their
  verified ABIs — `depositForBurn(uint256,uint32,bytes32,address,bytes32,uint256,uint32)` `0x8e0250ee`,
  `receiveMessage(bytes,bytes)` `0x57ecfd28`, the `DepositForBurn` / `MessageSent` / `MessageReceived` events, a
  Circle denylist on the messenger, attesters 2-of-2; `TokenMinterV2.getLocalToken(5, Solana USDC)` = Base's native
  USDC; the V2 message and burn-body byte layout; Circle's `deposit_for_burn` account list and params on Solana
  (the burn authority is the token account's owner — the Account PDA), every PDA derived and read (token
  messenger, minter, local token with its 10 M burn cap, the domain-6 remote messenger naming Base's, the
  transmitter at domain 5); USDC's Solana mint authority is a 2-of-4 multisig whose signers are not CCTP's PDAs.
- `CROSSCHAIN-LOOP-2026-09-12.md` §6 rewritten as what is decided; BUILD-PLAN A5 → in progress, B3's burn →
  designed.

## 2026-09-13 — CI builds the Solana program with the real toolchain; the Squads hand-over is a read-only check

- **`solana-program` CI job**: Rust 1.98.1, Agave 4.2.2, anchor-cli 1.2.0 (crates.io); proves the generated
  ladder and address constants equal `packages/shared`, both programs compile, the 7 host unit tests pass, and
  the committed `solana/idl/*.json` (the keeper's 77-check seam is pinned to it) equals the build. Caches cargo
  and the anchor binary; the localnet specs remain a local run because they clone mainnet through a
  rate-limited public RPC.
- **`solana/scripts/authority.mjs`** (zero dependencies, read-only): decodes the BPF upgradeable loader's
  Program → ProgramData → authority chain, checks a Squads v4 vault exists and is system-owned (refuses an absent
  account so a typo cannot become the authority), prints the exact `solana program set-upgrade-authority …
  --skip-new-upgrade-authority-signer-check` command for the founder and exits 2 while pending, 0 once done.
  `docs/SOLANA-DEPLOY.md` (deploy → verify → hand over → upgrade through the multisig) and a Solana table in
  `DEPLOYMENTS.md`. +5 Solana seam tests (12). Squads v4's program read live: immutable.

## 2026-09-13 — Solana B5, part 1: the yield service reads Kamino's ZCASH market and shows the rate after the borrow

- **`/v1/solana/borrow`** (`services/yield/src/sources/kamino.ts`, `src/solanaBorrow.ts`; `SOLANA-ARCHITECTURE.md`
  §7 rewritten as built): one `getMultipleAccounts` reads the LendingMarket, both reserves and Scope, decoded
  strictly at byte offsets computed from klend-sdk 12.0.0's layouts and pinned to two mainnet captures
  (`VERIFIED-SOLANA-FACTS.md` Addendum 2). Shown, never gated (D4/D5): the borrow rate now and **after this
  borrow** on the reserve's own curve, utilisation, the pool's depth against its limit and its per-interval cap,
  the account's share, the identity at the chosen HF with `bindingCap` naming what decided (the chosen HF, the
  floor, Kamino's 40 % cap, the pool), the liquidation price and drawdown, the deposit room and the exit's
  per-interval withdrawal room, Scope's age. Refused only for safety: venue paused, borrowing disabled, an
  inactive reserve, a stale or out-of-band oracle, a borrow the pool cannot fund or its limits forbid, a deposit
  over the limit, an entry under the floor or over the cap, a stale read (then no number is served). `SOLANA_RPC_URL`
  turns the source on; `/healthz` carries its slot and staleness. +18 yield tests (167). Correction recorded: the
  3,000 ZEC / day cap bounds **withdrawals**, the 1 M USDC / day cap **borrows**; deposits meet the deposit limit
  alone. Also read live: Squads Protocol v4's program is immutable (Addendum 2).

## 2026-09-12 — `scripts/ledger-read.sh`: the Addendum 14 ledger re-read as a committed, parameterised script

- The read-only `cast call --block` script behind VERIFIED-BASE-FACTS Addendum 14 is in the repo:
  `scripts/ledger-read.sh [rpc] [block]`, so the next re-read (paired with the yield sample's block) is one
  command and not a session's scratch file. Nothing else changed.

## 2026-09-12 — Keeper valuation: CI's one red on `51273f5` was a property test's premise (HF poisons replace, they do not add); the evaluator was right

- The `agent` job on `51273f5` failed "UNKNOWN is sticky" once (fast-check seed `-1022574623`, path
  `52:2:3:2:2:2`) and passed on the next push with the same code — a real counterexample the random
  search had not drawn before. Replayed deterministically: a one-unit USDC residual with no collateral
  is NO_DEBT (slice C), `hfMax` makes it UNKNOWN (G4), and `hfZero` rewrites the same field back to the
  shape Aave reports for that account, which is NO_DEBT again — a replacement, not an added poison.
  Test-only fix in `agent/test/valuation.test.ts`: a HF poison after an earlier HF poison must only keep
  UNKNOWN from becoming OK; every other poison keeps UNKNOWN sticky; a poison that could not apply is not
  one. Fixed property 1 / 1 at the CI seed, five unseeded runs green, agent **269 / 269**, `verify-abi`
  113 / 113, IDL seam 77 / 77 (`AUDIT-2026-09-12.md`, "Keeper valuation").

## 2026-09-12 (night) — The floor is 1.25 and the product cap is gone (founder, BUILD-PLAN D7 / §2b)

- **Decision** (founder, 2026-09-12: "remove the cap to the Aave limit; floor can be 1.25"): `ENTRY_HF_FLOOR = 1.25`
  in `packages/shared`, the deploy default of `CollateralRegistry.entryHfFloorWad` and the Solana program's
  `ENTRY_HF_FLOOR_BPS`; `MAX_OFFERED_LTV_CAP_BPS` deleted from shared, the registry, the Solana program and both
  prototypes. The offered LTV is now min(LT ÷ 1.25, the venue's own max LTV): 62.40 % on cbBTC, 66.40 % on WETH,
  Kamino's 40 % on ZEC. The floor's own ladder (`HF_LADDER = ladderFor(1.25)`) is warn 1.23 / repay 1.16 /
  derisk 1.09 / emergency 1.05 with 0.02 of hysteresis; `HF_HYSTERESIS = 0.05` remains only the scale of
  `hysteresisFor`. Both marks are offered on both Base assets; the Expert mark's acknowledgment is reachable.
- **Every consumer re-derived, nothing typed:** shared 85; contracts (the registry loses the cap getter, the ABI
  bundle regenerated, every 1.55 / 50 % expectation moved); keeper 269 on the new floor ladder (a record's own
  disarm is now the stricter of the two, and the dispatcher test proves that direction); yield 149 with the
  model re-run on the same gauge sample — bit-identical apart from the presets' tops and the user-net rows at
  them, the report now printing exact LTVs (62.4 %); `/v1/forecast` serves a stale registry read as the STRICTER
  of the last read and the constant (`registry_stale`); web 180 + Playwright 14 / 0 / 6 with the default slider at
  the Sheltered mark and the Expert mark driving the acknowledgment; prototypes 130 · 116 · 62 · 6; Solana seam 7,
  program unit tests 8, localnet 26 / 26 twice, with every spec's price drop derived from the rungs at run time.
- Two fixes the reconciliation surfaced: the prototypes' percent → bps identity now rounds (`66.4 × 100` is not
  6640 in floating point), and the advanced prototype's post-flow wizard reset derives its default HF for the
  flow's asset instead of carrying the default asset's LTV.

## 2026-09-12 (later) — A4.3: the risk slider in both prototypes (BUILD-PLAN D7 §2b)

- Both builds' pinned block gains, byte-equal and diffed against the built package: the six new shared keys
  (`LADDER_RUNG_FACTORS`, `EMERGENCY_HF_MIN`, `HF_HYSTERESIS_MIN`, `HF_HYSTERESIS_SPAN`, `MIN_LADDER_ENTRY_HF`,
  `HF_MARKS`) and `ladderFor` / `hysteresisFor` / `ladOf` / `entryHfAtLtv` / `offeredBounds` / `bindingPlain` /
  `ltvForHf` / `hfForBorrow` / `clampHf` / `needsHfAck` / `hfAckText` mirroring `packages/shared`. `LAD` stays the
  floor's ladder; every position (simple) and account (advanced) carries the entry HF its open recorded — the HF after
  the open, four decimals, as `StrategyRouter.entryHfWad` — and the keeper sim, the band, the ladder card and the
  chips run `ladOf(entry)`. The de-risk rung now lifts HF to its own re-arm level, as the keeper sizes a repay, not
  to the entry floor the prototypes used to claim.
- The setting is the slider on both pages: linear in the borrow from 1 % LTV (the prototypes stop there so a saved
  state stays a JSON number; the site reaches "borrow nothing") to the offered maximum, the stop named with its cap,
  the two marks disabled with the reason when under it, a typed HF and a typed borrow driving each other, the
  sub-mark acknowledgment holding the CTA. An untouched default re-derives on a collateral switch; a chosen HF is
  kept and pulled into range. The docs pages describe the derivation and show the marks and each asset's stop.
- Suites: simple 126 → **130**, advanced 114 → **116**, toggle 57 → **62**, fuzz 6 (its invariants now check the
  derived ladder and the HF ↔ LTV identity). One thing the advanced suite surfaced: withdrawing collateral down to
  the exit floor leaves the account under the warn rung of the ladder derived from its recorded entry (the record
  moves only at an open), so the keeper would act and new borrows are blocked until HF recovers — flagged for the
  founder with the floor decision.

## 2026-09-12 (later) — A4.4: the forecast judges the floor the chain enforces (BUILD-PLAN D7 §2b)

- `services/yield/src/sources/registry.ts`: `RegistrySource.entryHfFloor()` reads `CollateralRegistry.entryHfFloorWad()`
  (one `eth_call`, selector `0xe2baeb4e`) and truncates it to four decimals like every other wad the product reads;
  a zero, short, sub-1 or failed read throws by name. The server samples it with the rates when
  `COLLATERAL_REGISTRY_ADDRESS` is set (new, optional — nothing is deployed yet) and `/v1/forecast` judges
  `entry_hf_below_floor` against it, defaults `entryHf` to it, and says where the number came from:
  `entryHfFloorSource: "registry" | "shared"` and `entryHfFloorReadAt`. A read that fails keeps the last good
  one; past `staleAfterMs` the shared constant is served and said, the last read time kept — fail closed on
  the higher floor, never on a floor the chain may have raised since. `/v1/gate` is unchanged. Yield 146 → **149**.
- Left: A4.3, both prototypes; the founder's floor number (and the 50 % cap that binds above any floor on Base).

## 2026-09-12 (later) — A4.2: the risk slider on the site (BUILD-PLAN D7 §2b, the web half)

- **The setting is a health factor.** `web/components/wizard/SettingStep.tsx` is a slider from the lowest
  entry HF offered on the asset up to "borrow nothing", labelled with the HF and linear in the borrow; the
  borrow follows from debt = collateral × LT ÷ HF and a typed borrow drives the HF back, to the cent
  (`entryHfForBorrow`, `planLoan` over `entryHf`). The slider's stop is the smallest of the registry floor,
  Aave's own max LTV and Oilskin's 50 % borrow cap, and the one that binds is named on screen (shared
  `offeredLtvBounds`, `LtvBindingCap`); "Sheltered" 1.55 and "Expert" 1.30 are marks, disabled with the
  reason when they sit under that stop — which, with the floor at 1.55 and the cap at 50 %, they do on
  both Base assets (1.56 on cbBTC, 1.66 on WETH). Below the Sheltered mark the user ticks a sentence naming
  the HF, the drawdown and the first and last rung (`hfAcknowledgmentText`); it is unreachable on Base
  until the floor AND the cap move. The wizard state carries `entryHf` (+∞ = borrow nothing, refused as a
  position) and `hfAcknowledged`; `ltvPreset` and `presetsFor` are gone.
- **The ladder shown is the position's.** Every rung list — Setting, Review, the dashboard's band, keeper
  panel and notification banner — runs `ladderFor` on the entry HF: the chosen one in the wizard, the one
  the router recorded on the dashboard (`AccountRead.entryHf` / `entryHfStatus` from `entryHfWad`; the
  floor's ladder when nothing is recorded, and the band's line says which). The registry floor is read
  from the deployment (`Deployment.entryHfFloor` from `entryHfFloorWad`; refused when unreadable) and is
  the slider's minimum; demo mode uses the shared constant. The forecast query carries the chosen HF.
- Web unit 177 → **180** (179 + 1 skipped), Playwright **14 / 0 / 6** against a private `next dev`.
- Left: A4.3 the prototypes' slider and derived ladder; A4.4 the yield service reading the registry floor
  (`/v1/forecast` still serves `ENTRY_HF_FLOOR`); and the founder's floor number — with the cap at 50 %
  a 1.25 floor is unreachable on Base, so the cap is part of that decision.

## 2026-09-12 (later) — A4.1: the ladder is the position's own (BUILD-PLAN D7 §2b, the keeper half)

- **Shared** (`packages/shared/src/health.ts`): `ladderFor(entryHf)` — rung = 1 + (entry − 1) × 0.91 / 0.64
  / 0.36 / 0.09, emergency never under 1.05, hysteresis max(0.02, 0.05 × (entry − 1) ÷ 0.55), rungs kept
  strictly decreasing — with `HF_LADDER = ladderFor(ENTRY_HF_FLOOR)` reproducing 1.50 / 1.35 / 1.20 / 1.05
  number for number (the Solana seam's generated `ladder.rs` is byte-identical); `hysteresisFor`,
  `ltvForEntryHfBps` (LTV at entry = LT ÷ HF), `drawdownToLiquidationPct`, `hfFromWad`, `HF_MARKS`
  (Sheltered 1.55 / Expert 1.30 — marks, not modes), `MIN_LADDER_ENTRY_HF` = 1.10; `maxOfferedLtvBps`,
  `maxOfferedLtvStopBps`, `ltvPresets` and `isOfferableLtv` take the floor as a parameter. Shared 75 → **82**.
- **Contracts**: `StrategyRouter.entryHfWad[account]` — the health factor the venue measured at every open
  (leveraged or borrow-only), emitted as `EntryHfRecorded`; 0 for an account that never opened. Proven in
  `audit-regressions/EntryHfRecorded.t.sol`: the record is the returned HF, a top-up moves it, and with the
  registry floor set to 1.25 an open at 60 % LTV records 1.30, at 62.4 % records 1.25, and 63 % reverts
  `EntryHfTooLow` with nothing recorded. Forge 384 → **388** / 11 skipped. ABI bundle regenerated (427 entries).
- **Keeper**: `HealthMonitor.resolveLadder` reads the record each tick (`services/entryHf.ts`, a bounded
  `readContract`) and runs `ladderFor(entryHf)` for the account; the floor's ladder runs — and the account
  record says `entryHf: null` — when there is no router, the router reads 0, or the record is under 1.10
  (logged at error, naming the registry floor); a failed read keeps the last value at warn. The rung's disarm
  is written on the dispatch record (`disarmHf`) and the dispatcher sizes a repay to it and judges a resumed
  record against it; a record from before this build is judged against the floor's ladder. Store validation
  covers both fields. Keeper `verify-abi` 111 → **113**, tests 264 → **269** / 52 suites; IDL seam 77/77.
- Left for A4.2: the slider itself (wizard, dashboard, both prototypes), the yield service's floor read, and
  the founder's floor number (1.25 proposed). The Solana keeper still reads the global table (B stream).

## 2026-09-12 (late) — A3: the yield gate becomes a forecast (BUILD-PLAN D4/D5/D7), in two commits

- **The forecast service** (`b849b17`): `GET /v1/forecast` (`services/yield/src/forecast.ts`) prices every
  pool × setting at the entry health factor the user chose — both LP-net forms and the gap between them, the
  impermanent-loss drag, the break-evens, user net at the chosen LTV, the drawdown to liquidation, and the
  borrow rate AFTER this borrow on Aave's live two-slope curve (read every sample with the rates: strategy
  `0x86AB…bDC5`, optimal usage 90 %, slopes 4.70 % / 10 %, VERIFIED-BASE-FACTS Addendum 13). Unlike the gate
  it prices cells the gate stops at before the borrow comparison, and it refuses only for safety (the registry
  floor, a borrow the pool cannot fund, stale rates, a paused or inactive reserve, a disabled asset, the
  venue's LTV). `/v1/gate` is unchanged. `samples/demo-forecast.json` is the evaluator's own output on the
  recorded inputs, pinned cell for cell. Yield 131 → **146**.
- **The site** (this commit): the wizard reads the forecast (`web/lib/forecast.ts`, `useForecast`) and blocks
  on nothing it says. Simple mode shows every pool at its best setting and names the least-bad one as a loss
  when it is one; Advanced shows every pool × setting with both numbers and the gap; a card is disabled only
  by a safety refusal, with the reason. Before any new position — LP, hold or spot — Review carries one
  sentence the user ticks that names the forecast, the borrow cost and the drawdown for that position; it
  resets on any change. The liquidity hard-refusal reads `totalAToken − totalVariableDebt` from the same
  `getReserveData` words the rate comes from (`web/lib/reads.ts`; the snapshot carries the 2026-09-12 figure,
  24,768,504 USDC). `web/lib/gate.ts` keeps its shape as information; `recommend()` is rebuilt over forecast
  cells; the "own-market" risk item now states D3 and a "forecast" risk item joins the review list.
- **The prototypes** (both builds, pinned block still byte-equal): `forecast()` beside the unchanged `gate()`
  in the shared block, every card open with its forecast sentence, the acknowledgment in both review flows
  (`#revAck` / `#wizAck`), the empty-menu and "verdict" strings gone, the docs tables re-headed, the
  generator's comments updated and the block regenerated. The suites assert the new contract: a loss is shown
  and allowed, safety still refuses by name, the acknowledgment gates signing, the two builds agree on every
  forecast cell.
- **Copy**: README "The honest yield forecast", RISKS §14 "Yield forecast and rate drift", YIELD-SERVICE.md.
  Left on purpose: `MODEL-NUMBERS-2026-09-12.md`'s "No pool × setting clears the gate" is the generated gate
  record three suites parse; it is re-worded at the next model run.

## 2026-09-12 (evening) — Cowork's decisions folded in: BUILD-PLAN D1–D7 is the plan of record; the tree reconciled

- **New docs** from the founder's Cowork session: `docs/BUILD-PLAN-2026-09-12.md` (plan of record — §4
  rewritten here to the tree's true state, commit hash per step, and the S3 finding's consequences for the
  Solana lane), `docs/CROSSCHAIN-LOOP-2026-09-12.md`, `docs/AUDIT-SHORTLIST-2026-09.md`,
  `docs/research/SOLANA-ZEC-KAMINO-2026-09.md` (the 2026-09-11 read the facts file's provenance note had
  reported missing; the note now says when it arrived).
- **`CLAUDE.md` "What this is"** carries D3–D7: no cbZEC market on Base; the yield model a forecast, never a
  refusal; Simple mode allows every curated pool after acknowledgment; the cross-chain loop in v1 in both
  modes; a continuous health-factor slider above one registry floor (proposed 1.25, not pinned). Hard rules,
  conventions and `.claude/settings.json` unchanged.
- **`docs/DIRECTION-2026-09-11.md`** already carried the "Decided 2026-09-12" block, §3b and the revised §5
  (byte-identical to the bundle); §5 now says its cbZEC-market track is superseded by D3.
- **`docs/VERIFIED-SOLANA-FACTS.md` Addendum 1**: the CCTP V2 programs on Solana, the three Base contracts
  (each answering a selector with the others' addresses), Circle's fees 1 bp / 1.3 bp, the $53.1 M shared Fast
  allowance and the domain ids — every row re-probed read-only at slot 446,516,913 / Base block 51,227,239 /
  20:10 UTC, fresher than the draft's.
- **Stale phrases inventoried** (BUILD-PLAN §6): README, RISKS §14, web, the prototypes and the yield service
  still speak the gate's language; they are rewritten with A3 (gate → forecast) and A4 (the slider), one
  commit each, with the grep repeated in those commits.

## 2026-09-12 — Solana slice S4: the keeper agent on Solana

- **The keeper's Solana path** (`agent/src/solana/`, `docs/SOLANA-ARCHITECTURE.md` §5): discovery by
  program-account scan; valuation from **one simulated refresh** (both reserves, then the obligation) so the
  keeper reads Kamino's own numbers at the current slot, gated by fail-closed rules S1–S6 (freshness at the
  simulation slot, klend's six price checks, Scope age and dollar sanity, an independent price within 200 bps
  when configured, the recomputed HF within 100 bps of Kamino's); a plan that repays from the Account's idle
  USDC when that reaches the disarm level and otherwise sizes a sale to whichever of the disarm level and
  Kamino's 40 % LTV cap needs more ZEC, paying fair Scope value less at most the configured discount inside
  the grant's allowance, every clamp named; a dispatcher that simulates, classifies program refusals by anchor
  error name, persists the signature before broadcast, confirms, and collects the delegated ZEC; the Base
  monitor's tick order and idempotency record; observe-only without `KEEPER_SOLANA_KEYPAIR` (the CLI's
  default key is refused). The store is generic over an id codec (EVM / base58) and refuses a file written
  under the other. Proven: `verify-solana-idl` **77/77** against the committed IDL, +21 agent tests (**263**),
  and `solana/tests/keeper.spec.ts` on localnet (+5, **26/26**): repay-only at HF 1.30 (294.19 USDC → HF
  1.407), the funded sale at HF 1.16 landing inside the cap with the released ZEC collected to the unit,
  observe-only refusing by name. Harness: the specs hold a standing websocket subscription so
  `@solana/web3.js`'s 500 ms idle-close cannot race a confirmation (two of four runs had every owner-path
  confirmation time out and the process hang; three clean runs since), and the runner exits when mocha ends.
  Not deployed; no keeper runs anywhere.

## 2026-09-12 — Halmos runs: the account's four grant properties hold (4 / 4); the harness had failed on Foundry's dynamic test linking, not on a property

- On `73598d9` the three contracts jobs, `contracts-build` and both seam jobs were green on the runner
  (unit 250 / 0 / 0, audit-regressions 136 / 0 / 0, invariant 2 / 0 / 0; `nproc` 2, 7.8 GiB — the diagnosis
  confirmed), Slither 298 results / no High, Aderyn 0 High, and halmos ran its first step: **failed in
  `setUp()`** with `Unsupported cheat code: deployCode(string,bytes)`. Foundry 1.8 defaults
  `dynamic_test_linking` to true, which compiles every `new X(...)` inside a test contract into
  `vm.deployCode` (the `VmContractHelper*` artifacts); halmos has no such cheat. Bisected locally with
  three throw-away harnesses and halmos's own call stack. `[profile.halmos] dynamic_test_linking = false`
  (`contracts/foundry.toml`); with it `AccountGrantHalmos` is **4 passed / 0 failed** locally (halmos
  0.3.3, `--loop 4`, 33 paths, 0.9 s) — the grant budget cannot be exceeded through any calldata shape the
  parser recognises, and what it cannot budget is refused — and `RouterBalanceHalmos` (bounded `--loop 3`)
  is **1 passed / 0 failed**, 293 paths, 33 s (`AUDIT-2026-09-12.md`, "Halmos"). On the runner (`ceb976b`):
  4 / 4 (151 paths, 3.8 s) and 1 / 1 (406 paths, 114 s); eleven of twelve jobs green, `fork` NOT VERIFIED
  until the `BASE_RPC_URL` secret exists (`TESTING.md` "CI").

## 2026-09-12 — CI: the contracts suite as three jobs, halmos on its own profile — the runner is 2 cores / 7 GB and a whole-tree via-IR compile never finishes on it

- The previous entry's theory (partial recompiles) was wrong: with the exact-key cache the cold compile of
  `5932d2a` died the same way at 13.5 min, and so did `b933864` — seven jobs in a row since `485b3ff`,
  every one at "Compiling 138 files" then "the runner has received a shutdown signal" (exit 143). The
  repository is private, so `ubuntu-latest` is the 2-core / 7 GB runner; the `fork` job compiles the 108
  files its test needs in ~96 s on that same runner, so the 30 remaining test contracts (the ten
  top-level suites, the 19 audit regressions, the invariant handler) are what the runner cannot hold.
  `ci.yml`: `contracts` is a matrix of `unit` / `audit-regressions` / `invariant`, each
  `forge test -vv --threads 1 --match-path <group>` with its own cache key and a summary line
  (`contracts (<group>): P passed / F failed / S skipped of T`); `contracts-build` compiles
  `--skip test` (the seam jobs read product artifacts); the cache fallbacks are back. Aderyn passed on
  `b933864` (**0 High**) and halmos ran for the first time — and met the same shutdown while compiling,
  so both halmos steps now run under `FOUNDRY_PROFILE=halmos` (`foundry.toml`: `test = "test/halmos"`).
  Workflows re-parsed; the run of this commit is the test of all three changes. `docs/TESTING.md`
  "CI" carries the reasoning.

## 2026-09-12 — Aderyn's first run triaged (four Highs, no code change), and the compiler-cache fallback dropped from CI

- Slither passes on the runner since `7b5f72a` (296 results, no High), so Aderyn 0.6.8 ran for the
  first time: **4 High / 15 Low**. Every High is a false positive or a pattern this codebase chose,
  suppressed at its site with `// aderyn-ignore-next-line(<detector>)` and the reason
  (`AUDIT-2026-09-12.md`, "Aderyn"): the factory forwards `msg.value` in full, the Pyth refund goes to
  the fee's payer, the constructor reads cannot be re-entered, `uint16(tol)` is bounded by a `uint16`
  cap. (Second pass, same evening: the CI run of the first pass counted 4 → 1 — `eth-send-unchecked-address`
  anchors on the `refresh` function line, not on the refund call, so its ignore moved above the function.)
  Aderyn could not be run on this Mac (crates.io has 0.1.9; v0.6.8 needs nightly Rust), so the
  CI run of this commit is the check of these suppressions; halmos has still not run and is the next
  step in that job.
- `ci.yml` / `nightly-invariants.yml`: the Foundry cache is **exact key or nothing**. Since `485b3ff`
  every partial via-IR recompile after a `restore-keys` fallback (39 files) ended at ~11 min with "the
  runner has received a shutdown signal" (exit 143) — five jobs in four runs, no compiler error in
  any log — while both cold compiles of the day passed in 13–15 min. The cause is not known; a
  changed `.sol` now costs a cold compile on the runner until it is.

## 2026-09-12 — Ledger re-read: the demo's market snapshot is the yield sample's block, so the demo is one read

- `docs/VERIFIED-BASE-FACTS.md`'s top ledger re-read read-only at block **51,226,072** (2026-09-12T19:31:31Z,
  the block slice K's gauge sample was taken at; `cast call --block` against mainnet.base.org, paced), the
  2026-09-05 figures kept as a drift column; Addendum 14 carries the raw words. A week's drift: USDC borrow
  4.828 → **4.5174 %**, cbBTC 79,630.89 → **77,140.83**, ETH 2,453.45 → 2,520.38, the cbZEC pool 1,020 →
  ≈ 1,125 USDC while Pyth's ZEC/USD is still the 2026-09-04 update (8.0 days old); the pool's active
  liquidity fell 155× within the hour after the read when the tick crossed a spacing boundary.
  `web/lib/demo.ts` (`DEMO_SNAPSHOT_AT`, `DEMO_SNAPSHOT_BLOCK`, `DEMO_CBZEC_PRICE_USDC`, `DEMO_MARKET` at
  the yield service's 4-dp digits), the demo banner, the spot page's cbZEC literal and both prototypes'
  `OIL_CHAIN_READ` (byte-equal) moved; every test that had typed the old digits derives them now
  (`reads.test.ts`'s fake account, W3-MED-1, the wizard carry, `verify-toggle`'s facts checks, the
  hold and spot checks in `verify-simple` / `verify-advanced`); the simple page's disagreement-band lever
  is ×12.2 at this borrow (×12.33 at 4.828 %). Measured in a clean worktree on HEAD (another session was
  mid-edit in the same files; nothing of theirs is here): web typecheck clean, unit **171** (170 + 1
  skipped), e2e **14 / 0 / 6**, prototypes **118 · 109 · 56 · 6**. Yield not re-run (untouched by this
  commit). `docs/TESTING.md` has the section.

## 2026-09-12 — Static analysis, second pass: the swap adapters' High is Slither's `reentrancy-balance`, not `reentrancy-eth`

- The triage commit (`485b3ff`) suppressed the five swap-adapter findings as `reentrancy-eth`; Slither
  reports them under `reentrancy-balance`, a High-severity detector of its own ("balance read before
  the call, used after it"), so the second CI run still failed `--fail-high` at 301 results. The two
  `slither-disable-next-line` comments now name both detectors, the NatSpec and the audit table say
  `reentrancy-balance`, and the CI command run locally (Slither in a scratch venv, same flags) exits 0 at
  **296 results, no High**; `forge build` clean (comments only). Also on record: the `contracts` job of
  `485b3ff` and the `contracts-build` job of `7041771` ended at ~11 min with "the runner has received a
  shutdown signal" (exit 143) while recompiling 39 via-IR files after the cache key changed — the log
  shows `Compiling 39 files with Solc 0.8.24` and then the signal, no compiler error; the two cold
  compiles earlier in the day took 13–15 min on the runner and passed. The push of this commit re-runs
  them.

## 2026-09-12 — NI-HIGH-1 follow-ups closed: the keeper reads `DustLegKept`, the Close plan says a dust leg is kept

- `agent/src/abi/oilskin.ts` gains the `DustLegKept` fragment (seam 110 → 111); `summarizeUnwinds`
  sums kept legs per token and a CONFIRMED repay's note names them ("left in the account, not
  swapped (below the quote's floor): …"); `dispatcher.test.ts` +1. `web/lib/plan.ts`: the Close
  plan's plain sentence and technical note now say a leftover too small for the floor to price stays
  in the account instead of failing the close (`plan.test.ts` asserts both). Keeper 263 → 264 / 51; web 171.

## 2026-09-12 — CI, first real runs: the fork job says NOT VERIFIED (no secret exists yet), Slither's Highs triaged, the nightly invariants green on the runner

- Eight of ten `ci.yml` jobs green on the first push. `fork`: `11 skipped = NOT VERIFIED` — the
  repository has no Actions secret; `BASE_RPC_URL` is the founder's to create. `static-analysis`:
  Slither's three High detectors (`arbitrary-send-eth` on the account's own raw call,
  `reentrancy-eth` on the batch executor and the two swap adapters' balance-delta floors,
  `uninitialized-state` on a pushed-to array mapping) are by design and proved by existing tests —
  suppressed at their sites with the proof named, the Mediums and Lows recorded with verdicts
  (`AUDIT-2026-09-12.md`, "Static analysis"); one Medium left open for the founder: the Pyth
  adapter ignores `conf`. `nightly-invariants.yml` run by hand: 10 / 10 at 1500 × 120 in 4 min 58 s,
  artifact uploaded. Contracts 384 / 0 / 11 unchanged.

## 2026-09-12 — Slice K: the yield gate on fresh chain reads

- **Slice K** — the first live gauge sample since 2026-08-31: block 51,226,072 at 19:31:30 UTC
  (`samples/gauge-emissions-2026-09-12.json`, `VERIFIED-BASE-FACTS.md` Addendum 12); the model
  regenerated from it at the live **4.5174 %** borrow (`docs/MODEL-NUMBERS-2026-09-12.md`):
  **nothing clears** — cbBTC/USDC sheltered nets **−10.92 %** (−5.29 % on the 2026-08-31 words;
  its gauge pays a marginal staker 6.15 % gross, down from 14.13 %) and needs **4.56×** today's
  emissions; WETH/USDC sheltered no longer beats the borrow before drag; the cbZEC/USDC gauge
  carries its first vote (≈ 617 AERO/day) and is refused below the borrow or for no σ; every priced
  cell's LP slice is negative, so no borrow rate opens the menu (`RISKS.md` §14). Machinery so the
  next run is one command: `scripts/run-model.mjs` lifts as-of / borrow / supply / LT from the
  sample (no typed numbers in `package.json`), the sample paces GeckoTerminal
  (`GECKO_MIN_INTERVAL_MS`), fetches only the nine pools it uses, and writes to the right directory
  under `tsx`; `prototype/scripts/gen-oil-model.mjs` re-pins both prototypes' `OIL_MODEL` block
  from the model file (hand-edited before); the yield, web and prototype suites derive their model
  expectations from the model / the pinned block instead of literals, pin the closed form's one
  tolerance breach by name (WETH/cbBTC working, +5.46 pt at today's emissions), and state the rule
  under which the demo's two dated reads (2026-09-05 market snapshot, 2026-09-12 gate) may differ.
  Also fixed on the way: the advanced wizard's "no pool clears … at today's X % borrow rate"
  quoted the market snapshot's rate instead of the gate's; the demo keeper grant lacked the WETH
  line the panel has required since 2026-09-08 (the e2e dashboard scenario had been red since);
  `verify-toggle`'s deep-equal died on a `bigint` (slice I). Counts: yield 131; web unit 171
  (170 + 1), web e2e 14 / 0 / 6; prototypes 118 · 109 · 56 · 6.

## 2026-09-12 — Slice J: the Base Sepolia rehearsal package, nothing signed

- **Slice J** — `docs/DEPLOYMENTS.md` is the template a testnet deployment fills in (chain id,
  block, date, deployer / treasury / registry owner and the hand-off state, the eight Oilskin
  addresses, the five substitutes `deploySubstitutes` prints, the logged tick, the pool id, the tx
  hashes) and the ONE file everything else reads an address from: `deploy/sepolia/
  keeper.observe-only.env.example` (no `KEEPER_PRIVATE_KEY` line by design; `CBZEC_ADDRESS` /
  `AERO_ADDRESS` are the MockB20 / MockERC20 doubles, required on 84532 by name and refused on
  8453) and `deploy/sepolia/web.env.example` (their `NEXT_PUBLIC_` twins); `scripts/
  sepolia-postdeploy-check.sh` runs `DEPLOY-SEPOLIA.md` §5.1–§5.4 read-only in one go (exit 2
  with the reason while the table is empty); `scripts/sepolia-feed-policy.mjs` prints the per-feed
  staleness bounds the keeper WILL derive, computed by the keeper's own `buildFeedPolicies`
  against the live Sepolia aggregators — **2,460 s** for BTC/USD and ETH/USD (1,230 s max gap × 2
  on a 1,200 s heartbeat), **172,848 s** for USDC/USD (daily), at block 46,734,590
  (`VERIFIED-BASE-FACTS.md` Addendum 11); `web/playwright.sepolia.config.ts` + `web/e2e/
  sepolia.spec.ts` run the web against the LIVE testnet deployment, no wallet, no yield service,
  and are **skipped by name** until `DEPLOYMENTS.md` has addresses (3 skipped today; the CI
  `prototypes` job runs the config); `web/test/sepolia-deployment.test.ts` (+4, web 167 → **171**)
  pins the parser; `docs/SEPOLIA-REHEARSAL.md` is the one-page proves / cannot-prove / checklist;
  `DEPLOY-SEPOLIA.md` §6 is now the founder's signed steps only.

## 2026-09-12 — Slice I: CI that proves what it claims (`c7d90f1`), and what its nightly found (NI-HIGH-1, the commit after it)

- **Slice I** — `.github/workflows/ci.yml` has ten jobs: `shared`, `web` (typecheck + unit with
  `VERIFY_ABI_STRICT=1` and the model doc published to `/tmp/build/` so both pins run), `prototypes`
  (Playwright's Chromium), `contracts-build` → `abi-seam` (the root bundle against the artifacts, the
  keeper's seam STRICT — it had printed `SKIP` on every CI run and stayed green) and `agent` (strict
  seam + yield), `fork` (the 11 fork tests at a pinned `FORK_BLOCK` = 51,222,568 with
  `secrets.BASE_RPC_URL`; **without the secret the job fails and its summary line reads
  `fork: 11 skipped = NOT VERIFIED`**), `static-analysis` and `solana-seam` unchanged.
  `nightly-invariants.yml` runs the invariant suite at 1500 × 120 with Foundry's call summary in
  the run summary and as an artifact. `scripts/check-cbzec-b20.sh` replaces
  `test_fork_cbzecIsAB20WithLiveMultiplier` (no fork EVM executes cbZEC's code `0xef`); the fork
  suite went **11 / 11** at block 51,222,568 once a harness defect was fixed (the direct-venue
  close's band was read after the prank). `verify-toggle` had died since 2026-09-07 on a `bigint`
  in `@zyo/shared`; bigint-safe now, and both prototypes' `MORPHO_BLUE` block synced (56 / 56).
  Counts: contracts 380 / 0 / 11 of 391; ABI seam 424; shared 75; Solana seam 4; keeper 110/110 +
  242; yield 131; web 167 (166 + 1 skipped); prototypes 118 · 109 · 56 · 6. Chain reads at
  51,222,568 in `VERIFIED-BASE-FACTS.md` Addendum 10 — the cbZEC/USDC gauge now has an emissions
  vote (≈ 617 AERO / day to 2026-09-17) and USDC borrows at 4.5205 %.
- **NI-HIGH-1** — found by the nightly invariant configuration (1500 × 120) on its first local run:
  `invariant_singleCloseClearsEveryBook` broke because the LP close paid the account 6,192 wei of
  WETH fee and `StrategyRouter._toUsdc` swapped it with the caller's honest quote, whose floor for a
  leg that small is zero — `AerodromeSwapAdapter.swap` refused `ZeroQuote()` and the whole unwind
  (the web's Close and the keeper's protective one alike) reverted for a fee worth less than one
  USDC unit. The router now asks the adapter for `minOutFor` on the actual leg first; a real quote
  whose floor is zero keeps the leg in the account and emits `DustLegKept(account, token, amount)`;
  an empty quote is still `ZeroQuote`. `audit-regressions/DustLegClose.t.sol` (4, three failing
  first on `c7d90f1`); the nightly configuration re-run green, 10 / 10 at 180,000 calls each.
  Contracts 380 → **384** passed; ABI 424 → **425**; keeper seam 110/110 unchanged; web ABI
  regenerated. `AUDIT-2026-09-12.md`, `RISKS.md` §13, `CONTRACT-ABI.md`, `ARCHITECTURE.md`,
  `DEPOSIT-FLOW.md`. Open: the keeper does not read the event; the Close plan's copy does not yet
  say a dust leg may be kept.

## 2026-09-11 — Wave-3 Lows, fixed in order (one commit each; `AUDIT-2026-09-11.md` carries each status)

- **W3-LOW-1** — `StrategyRouter._lpVenueForIds` asks both LP venues about the first owned id and
  refuses `AmbiguousPositionId(id)` when both claim it (the engine's and the position manager's id
  counters are independent) instead of routing the batch to the engine's; the owner closes such an id
  through the venue's own `close`. `audit-regressions/LpVenueRouting.t.sol` (3) collides engine id 1
  with Slipstream token 1 on a fresh fixture. ABI 420 → 421; keeper seam 109 → 110; contracts 363 →
  366 passed.
- **W3-LOW-2** — `SlipstreamLpVenue.toRatioToleranceBps(band)`: the to-ratio swap's tolerance is
  half the band's own price span, capped at the adapter's 500 bps, wherever inside the band the price
  sits — before, it was measured from the band's edge to the current price and a price that had
  drifted to the edge swapped with zero tolerance. `audit-regressions/DirectVenueBandEdge.t.sol` (4);
  the pre-fix refusal was reproduced first. ABI 421 → 422.
- **W3-LOW-3** — `web/lib/gate.ts` `gateForDeployment(gate, deployment)` drops DIRECT-pool verdicts
  when the deployment names no direct venue, so the wizard never offers a pool it cannot open there
  (before, the Permit2 signature was collected and only the band quote refused). `web/test/gate.test.ts`
  (+1); two web test fixtures updated for the slice-F types.
- **W3-LOW-4** — the Close plan's `swap quote` line says "within N% of the Chainlink price Aave uses"
  when a cross-check was possible and "no oracle cross-check was possible: Aave has no price for
  <token>, so the pool's own price is the only one this quote rests on" when it was not (cbZEC); the
  plan stays signable. `web/test/plan.test.ts` (+1). Web 163 → **165** (163 passed, 2 skipped).
- **W3-LOW-5** — the gauge factory's early-withdraw penalty read live: 10,000 bps for 10 seconds on
  the cbZEC/USDC pool (block 51,193,797, Addendum 9). `SlipstreamLpVenue.earlyWithdrawPenalty(id,
  account)` (fails closed by name), the position read and card carry it, the Close plan says what is
  forfeited and until when. `audit-regressions/DirectVenuePenalty.t.sol` (4), `plan` and `reads` (+1
  each). ABI 422 → 424.
- **W3-LOW-6** — `AerodromeSwapAdapter.swap` compares its floor to the account's `tokenOut` balance
  delta, not the SwapRouter's return value (its NatSpec had claimed the delta all along; a probe on
  the unfixed adapter showed a router paying 2 % short of its return value passing a 1 % floor).
  `audit-regressions/SwapAdapterFloor.t.sol` (3); `MockAerodromeSwapRouter.setShortPayBps`. On this
  run the fuzzer built W3-LOW-1's collision (engine id 1 and Slipstream token 1, both mocks minting
  from 1) inside `invariant_singleCloseClearsEveryBook`; the probe now follows LOW-1's documented
  resolution (direct twin closed through its own venue, router asked again) instead of counting the
  named refusal as a failed Close.
- **W3-LOW-7** — a re-grant inside a live period keeps EVERY token's spend, listed again or not:
  spends are stamped with a per-grant generation (`spendGen`) that a period roll or a non-carrying
  re-grant bumps, voiding them all at once (a probe on the unfixed account moved 150 in one period
  against a 100-per-period line through two owner re-grants). `audit-regressions/GrantCarry.t.sol` (3).
  No signature changed; `ARCHITECTURE.md`, `CONTRACT-ABI.md` §1 item 5 and the web's grant note say so.

## 2026-09-11 — Slice H: static analysis and symbolic execution wired into CI; nothing ran locally

None of Slither, Aderyn or halmos is installed on the founder's Mac and none was installed by the
session (the brief: name the command, continue). `AUDIT-2026-09-11.md` §Slice H carries the three
install commands. Added: a `static-analysis` CI job on every push and pull request — Slither
`--fail-high` over `src/`, Aderyn failing on a non-empty `high_issues` in its JSON report, halmos on
`contracts/test/halmos/` — with the reports uploaded; five halmos properties: four on the account's
grant budget and calldata parser (an ungranted root call always reverts `NotGranted`; a recognised
mover is charged exactly its calldata amount and never past the budget; the five unparsable movers
always revert; a non-mover is never charged) that fail the job when violated, and one bounded
router-balance property expected to time out (`continue-on-error`). No Slither / Aderyn finding was
triaged and no property was proved in this session — the honest count is zero of each until the
first run; the files compile under Forge and `forge test` does not run them.

## 2026-09-11 — Slice G: wave-3 adversarial audit with executed proofs of concept (`AUDIT-2026-09-11.md`)

**Scope.** What wave 2 did not cover — `SnuggleLpVenue` beyond `closeMany` / `_takeFee` /
`_tryWithdraw`, `AerodromeSwapAdapter` beyond `minOutFor` / `swap`, the account's parser beyond the
unwind tree, the Pyth adapter's TWAP arithmetic, `web/lib/quote.ts`, the yield gate's decision path,
the invariant Handler's blind spots — and everything slice F changed. **Count: 0 Critical, 0 High,
3 Medium, 7 Low, 10 Info.** Every Medium fixed in the same commit with a PoC that failed first.

**Fixed.** W3-MED-1: keeper protection could never be granted for a cbZEC/USDC position (no Aave
price for cbZEC) — the pool's own USDC price now sizes that budget line (`poolImpliedUsdPrices`,
wizard and dashboard). W3-MED-2: anyone could make the direct venue's `positionsOf` revert by
sending the account 512 Slipstream NFTs, switching the keeper off for it — the staked list is now
always whole, unstaked tokens are scanned through a window, `unstakedOverflow(account)` names the
rest, the keeper warns and the dashboard shows it. W3-MED-3: the invariant suite did not exercise
the direct venue or the pool-direct adapter — four Handler actions, the keeper's direct unwind with
its cbZEC budget, seven peripherals × five tokens under `donate`, both new contracts under the
peripheral, allowance, fee and grant properties (256 × 40, 10,240 calls, 0 reverts).

**Listed, not fixed (the founder chooses; costs in the doc).** W3-LOW-1 same numeric id on both LP
venues routes to the engine's; W3-LOW-2 the to-ratio swap's tolerance is zero at the band's edge;
W3-LOW-3 the wizard offers a direct pool on a deployment without the direct venue; W3-LOW-4 the
cbZEC leg's Close has no oracle cross-check and does not say so; W3-LOW-5 the gauge's early-withdraw
penalty is not read; W3-LOW-6 `AerodromeSwapAdapter` checks its floor on the router's return value
while its NatSpec claims the balance delta; W3-LOW-7 the grant's spend carry-forward is one hop deep.

**Counts.** Contracts 360 → **363 passed, 0 failed, 12 skipped** (26 suites; invariants 256 × 40,
10,240 calls, 0 reverts); root ABI 419 → **420**; keeper seam 108 → **109**, tests **242**; web 161 →
**163** (161 passed, 2 skipped); shared **69**; yield **131**.

**Not done.** No `acceptVenue`, `Deploy.s.sol` untouched, nothing broadcast; the fork tests were not
re-run against Base in this session.

## 2026-09-12 (night) — Solana slice S3: keeper_protect built and the ladder walked on localnet; release_obligation found impossible

`keeper_protect` is the keeper's one instruction, and the chain now checks what Base decides off-chain: a live
grant, a rung that is actually crossed and is the most severe the grant allows (warn is notify-only), budgets
charged from the arguments before any CPI, and an outcome — HF at the rung's disarm level or a budget
exhausted — without which the instruction fails. Because Kamino refuses to release collateral while LTV is
above its cap, the sale path is "repay first, then release what the repayment earned": the keeper pays USDC
into the Account in the same transaction, the program repays it, withdraws the ZEC that payment covers at the
Scope price less the grant's allowance, and delegates exactly that to the keeper; the program never swaps.
Localnet **21/21** (ladder 6: refusals by name at every step, the repay-only path at HF 1.30, the sale path at
HF 1.17 with the keeper's pull bounded to the unit, budgets, revocation), host unit **7**.

`release_obligation` (decision 3) cannot be built: klend's ownership transfer needs Kamino's global admin to
approve it and refuses the initiate step under CPI or beside any other instruction, so a PDA-owned obligation
is untransferable; the exit hatch is `close_position` + `transfer_out` (SOLANA-ARCHITECTURE §3, §12).

## 2026-09-12 (evening) — Solana slice S2: decisions taken, the owner path built and proven on localnet

The founder decided `SOLANA-ARCHITECTURE.md` §12 (keeper may sell collateral to stop a liquidation; Squads
multisig; `release_obligation` yes; the rate is shown, never a refusal; no fees; one audit for both modules)
and installed the toolchain. The Anchor program now carries every owner instruction of §3, with the entry and
exit floors enforced in the program, `kamino.rs` (klend builders, CPI helpers, byte-verified readers), and a
second seam (`generated/addresses.rs` from shared). Localnet **15/15**, host unit **5**, seams **7**. What the
run taught and the code now embodies: klend marks a reserve stale after every state change (refresh again
before the post-action view); klend closes an emptied obligation (deposit re-creates it); Kamino's own 40 %
cap binds before the 1.55 floor on this market. Harness: `--warp-slot` above mainnet (klend's `slots_elapsed`
overflows otherwise) and `programs/mock_scope` at Scope's program id (a future-dated Scope timestamp is refused,
verified) so tests stamp prices fresh and can move them. Reader SDKs isolated in `solana/readers`.

## 2026-09-12 — Step 7: the Solana module, design before code

**Direction.** `DIRECTION-2026-09-11.md` copied into the repo; `CLAUDE.md`, `README.md` and the
package descriptions now say what the founder decided: chain-agnostic, ZEC-holder-centric, a Base module and
a Solana module both built in full, never a notify-only "lite" variant. The product-describing "Base-first"
labels became "Base module"; dated audit and research records keep theirs.

**Facts (Step 7a).** `VERIFIED-SOLANA-FACTS.md`, read live 2026-09-12 (slots 446,294,693 → 446,298,641) with
the reader committed as `solana/scripts/read-facts.mjs` and its raw output as
`research/solana-facts-2026-09-12.json`: the ZCASH market and its two reserves decoded field by field (LTV 40,
LT 65, cap 13,000 ZEC, $2 M USDC limit, the five-point rate curve, 180 s / 240 s oracle ages, the $400–$2,000
band), the Scope chain (430 = MostRecentOf(Pyth Lazer 407, Chainlink 428), 15 % divergence, 7,200 s), the
bridged ZEC mint (authority = PDA `["authority"]` of the bridge program `dahP…CPxe`, proven; no freeze
authority; minting observed), every program's upgrade authority, all 45 obligations (one is 58.8 % of the
debt), the USDC projection against Base's live Aave rate (+$84 K crosses it, +$358 K empties the pool),
Jupiter depth (400 ZEC at 0.56 % impact) and Kamino's own disclosure wording, verbatim. The research file
the handoff cites does not exist anywhere; the drift table records where the direction memo's numbers moved.
`packages/shared/src/solana.ts` carries the addresses and a dated snapshot (+6 tests).

**Design (Step 7b).** `SOLANA-ARCHITECTURE.md`: Account and Grant PDAs, a program-owned Kamino obligation,
typed owner instructions with the entry and exit floors in the program, one keeper instruction the chain
gates on the refreshed health factor and on its own outcome, the ladder generated from shared, the
pool-size gate, the deposit-flow disclosures, the risks (`RISKS.md` §22, `PRIVACY.md` §6), the audit scope
(`AUDIT-SCOPE.md`), the localnet test plan, and seven decisions for the founder. `ARCHITECTURE.md` points at it.

**Scaffold (Step 7c).** `solana/` as a sibling npm workspace: Anchor 1.2.0 / Agave 4.2.2 pins, an empty
program (no handlers, by instruction), `generated/ladder.rs` from `gen-ladder.mjs` with a seam test
(`npm test -w @zyo/solana`, 4), the localnet harness with the two fixtures (Scope timestamps, ZEC mint
authority), `SETUP.md`, key-path deny rules in `.claude/settings.json`, a CI job for the seam. Not run here:
`anchor build` and the localnet smoke test (no toolchain on the founder's Mac).

## 2026-09-11 — Slice F: the two decisions implemented — one Close clears every book; cbZEC/USDC held directly on Slipstream

**Two-book Close (RISKS §8, option 1).** `StrategyRouter.unwind`'s withdraw leg now visits every
venue the registry names for the asset that holds the account's collateral, current pointer first,
each gated on its own global health factor, one `VenueWithdrawn(account, venue, withdrawn)` per venue;
`max` = everything everywhere, a fixed amount is a total taken in venue order and refused by name
(`CollateralShort`) when the venues cannot meet it. Selector, `UnwindParams` and the keeper grant
unchanged; the keeper still sets `withdrawAmount = 0`. `invariant_KNOWN_singleCloseStrandsCollateral`
flipped to `invariant_singleCloseClearsEveryBook` (stranded == 0, never a revert on a funded two-book
account); `VenueSwitch.t.sol` M1f rewritten and M1m–M1q added. The keeper's `summarizeUnwinds` reads
the new event (`withdrawnByVenue`); a CONFIRMED-with-shortfall repay now tells the owner ONCE through
a dedicated `shortfall` event, the rung is re-armed by the existing bounded rule, and the re-armed
retry's SUPERSEDED is bookkeeping (`healthMonitor.test.ts`, end to end). The web's Close says the
collateral sits in N places and comes back from all of them in the one transaction.

**cbZEC/USDC held directly (CBZEC-PATH memo, option 1).** `SlipstreamLpVenue` over the second
Slipstream deployment's position manager `0xe1f8…8b53` and the pool's gauge `0x8779…81FB`, and
`SlipstreamPoolSwapAdapter` over the pool's own `swap` with the callback (the verified SwapRouter
cannot reach this pool). Two-sided range centred on the price (a single-sided deposit is swapped to
ratio through the pool under a floor from the caller's band, capped at 5 %), staked in the gauge when
the Voter says it is alive, fee once per distinct token on what `claim` / `close` collect, principal
untaxed, no rebalancer. Every signature from the verified sources (VERIFIED-BASE-FACTS Addendum 9).
The router takes a second venue and adapter (`LP_VENUE_DIRECT`, `SWAP_DIRECT`; zero on Sepolia):
a pool id is resolved on the engine venue first, then the direct one; an unwind's ids by
`ILpVenue.ownedPool(id, account)` — new on both venues, because a staked NFT is the gauge's on the
NFT's books. `Deploy.s.sol` wires both (`DEPLOY_DIRECT_LP_VENUE`, default true; the guard checks the
pool names the recorded manager, gauge and factory). Keeper: both venues' `positionsOf`, the direct
venue's `PositionsUnreadable` named, the callback's cbZEC payment charged to the grant's budget
(`test_keeperUnwindOnTheDirectPoolIsBudgeted`). Web: `lpPoolId` (the padded pool address), claims
target the venue that holds the id, positions carry `venue` and `staked`, a `direct-venue`
disclosure. Shared: `lpMenu()` = engine menu + direct pools; `offerablePools()` unchanged (the
prototypes' eight). Fork: open → close on the deployment's WETH/USDC ts-10 pool with the live NPM and
gauge, and the cbZEC pool's live pointers; the cbZEC pool's own mint cannot run in a fork EVM.

**Counts.** Contracts 329 → **360 passed, 0 failed, 12 skipped** (25 suites; +24 `SlipstreamLpVenue.t.sol`,
+5 `VenueSwitch.t.sol`, +2 `DeployTest`, +2 fork; the invariant group still one test, 10 invariants,
10,240 calls, 0 reverts); root ABI 330 → **419** entries across 19 contracts; keeper seam 76 → **108**,
tests 237 → **242** (47 suites); shared **69**; web 156 → **161** (159 passed, 2 skipped); yield **131**.
Prototypes not run on this Mac (no Playwright Chromium at `/opt/pw-browsers`); `offerablePools()` and
every constant they deep-equal are unchanged.

**Not done.** No `acceptVenue` anywhere; `Deploy.s.sol` keeps cbBTC and WETH on `AaveV3Venue`;
nothing broadcast; the gauge factory's early-withdraw penalty for this pool was not read.

## 2026-09-10 — Slice E: the cbZEC path with numbers (memo), and the B20 claim made true

**Probes (read-only, blocks 51,146,494–51,146,674; Addendum 8).** The verified Slipstream SwapRouter
`0xBE6D…18a5` cannot route USDC → cbZEC: `exactInputSingle` at tick spacing 200 and 100 reverts with
no data under `eth_call` balance and allowance overrides (USDC slot 9 verified against `balanceOf`;
the WETH → USDC control through the same router returns 24.417813 USDC for 0.01 WETH). The cbZEC
pool sits on a second, FactoryRegistry-approved Slipstream CLFactory `0xf8f2…61Ef` (owner and fee
manager `0xE6A4…2075`, 1,414 pools, its own NPM `0xe1f8…8b53`, gauge factory `0x3852…6AbB`), which
names no router. **The cbZEC/USDC gauge has its first emissions vote**: `rewardRate()`
7,140,520,125,989,201 wei AERO/s (≈ 617 AERO/day ≈ $336/day at the Chainlink AERO/USD 0.5449),
`periodFinish` 2026-09-17, 0.083 % of the Voter, `isAlive`; 0.086 % of the pool's active liquidity
is staked; pool ≈ 666k USDC + 206 cbZEC, tick −23,756 (≈ 1,075.5 USDC/cbZEC). The engine still
lists no cbZEC pool.

**Memo.** `docs/CBZEC-PATH-2026-09.md`: (1) direct Slipstream integration bypassing the engine
(≈ 2,300 lines across ≈ 12 files, a second audit surface, binds to the second deployment's NPM and
gauge, ≈ 137 % emissions APR on a $89k centred position while this epoch's vote and the range hold);
(2) cbZEC LP out of v1, spot only (≈ 0 new lines, ≈ 60 removed, no cbZEC yield); (3) wait for an
engine listing (0 lines, no lever, the engine's single-sided placement problem again). No choice made.

**The must-fix.** `web/lib/copy.ts` claimed the app reads B20 policy state; nothing did. Now
`web/lib/b20.ts` reads `multiplier()` and simulates a zero-amount `transfer(from, 0)` FROM the user's
address (refused when blocked or paused, needs no balance), `@zyo/shared` `describeB20Probe` writes
the sentence with what was NOT seen, the spot page shows it whenever cbZEC is on either side with a
wallet connected (demo says it did not run), and the disclosure claims exactly that. `RISKS.md` §4,
`AUDIT-SCOPE.md`. The stale "no emissions" claims (facts §Aerodrome and "what this settles", RISKS §6,
the Sepolia substitute note, the onboarding note, the two dated plans) now point at the 2026-09-10 read.

**Tests.** Shared 65 → **69**; web 154 → **156** (154 passed, 2 skipped); copy test green with the
rewritten disclosure.

**Not done.** No `acceptVenue`, `Deploy.s.sol` untouched, `AerodromeSwapAdapter` not pointed at cbZEC,
nothing broadcast, `contracts/.env` not written.

## 2026-09-10 — Slice D: the two-book Close, measured and parked with a test waiting

**What.** After a venue switch an account can hold collateral on both venues; the web's Close is one
`unwind(ids, repay max, withdraw max)` and the router's withdraw leg stops at the first venue holding
anything, so the second venue's collateral stays behind, debt-free. Not fixed here — `RISKS.md` §8
now carries the two options with numbers: (1) the router's withdraw leg iterating every venue that
holds the account's collateral, each gated by its own exit floor (one new `VenueWithdrawn` event,
`unwind` selector and grant unchanged, ≈ 362k gas per extra Aave venue / ≈ 189k per extra Morpho
venue at the fork's figures — ≈ $0.005 / $0.003 of L2 execution at the base fee read the same day);
(2) the web planning one Close per venue (no ABI change, Simple-mode wording written, the keeper must
keep `withdrawAmount = 0`). The choice is the founder's.

**Proof waiting for the fix.** `Handler.singleCloseProbe` runs the web's exact call on every two-book
state the fuzz reaches, funded with every book's `debt()`, and counts the runs that stranded
collateral; `invariant_KNOWN_singleCloseStrandsCollateral` asserts the strand happens every time
(and that no such run reverted or stranded nothing), with the flip written into its message;
`test_handlerPathsAreLive` reaches the state. Invariants 9 → **10**; the group is still one test.

**Measured.** `test_fork_twoBookWithdrawLegGas` (fork 10 tests, 9 / 1 at block 51,127,409): a
`MorphoBlueVenue` over the two verified markets on the fork's own registry, cbBTC switched by
propose → timelock → accept, a book on each venue; the router's two views per venue cost 158,648
gas on Aave / 63,987 on Morpho, a `withdraw(max)` leg 203,462 / 125,152 (Addendum 7).

**Not done.** No `acceptVenue` (the fork test switches ITS OWN registry, deployed in the test),
`Deploy.s.sol` untouched, nothing broadcast.

## 2026-09-10 — Slice C: one dust threshold, applied wherever "fully repaid" or "holds nothing" is decided

**Why.** Measured at block 51,127,409 (Addendum 3): Aave reads a same-block supply of 1e8 cbBTC as
99,999,999 and a borrow of 10,000 USDC as 10,000,000,001. `AaveV3Venue.repay(max)` approved and Aave
pulled the full debt, so an account holding exactly what it borrowed died in `transferFrom`; and
every exact-equality reading of "no debt" — the router's exit routing, the keeper's `confirm` and
NO_DEBT verdict, the dashboard's tile — would have misread the residual.

**The threshold.** `LOAN_DUST_UNITS` = **100 units of the loan token** (`packages/shared/src/dust.ts`,
with the rationale; `contracts/src/libraries/LoanDust.sol` mirrors it and the agent's ABI seam pins
the two, 75 → **76** checks). Units, not a percentage, because rounding is additive per operation:
two orders above the largest error measured or derivable, five below the smallest amount anyone
spends a transaction on.

**Where it is applied.** `StrategyRouter._holdsPosition` (a residual is not a position, so a
two-book Close is not routed to a venue with nothing to withdraw; the repay leg still clears it);
`AaveV3Venue.repay` approves what Aave will pull and never more than the account holds — an
exact-balance `max` repays everything held and leaves the rounding, an account holding no USDC is
`InsufficientLoanToken(asset, held, owed)` by name (ABI 329 → **330**); the keeper's Aave G-guards and
venue valuation read a residual on the USDC row / a venue's `debt` as NO_DEBT (the pool's finite,
enormous HF is not a fault; literally nothing owed still demands `MAX_UINT256`); `confirm()` does not
count a venue owing at most the threshold as untouched and `judgeUntouched` treats such a
dispatch-time book as owing nothing; the web's pool leg and venue leg both read such a residual as
HF ∞ so they agree, `AccountRead.debtIsDust` drives the dashboard's "no debt" and `otherDebtUsdc`
excludes it. `MorphoBlueVenue.repay(max)` already clears by shares; unchanged.

**What it does not do.** The venues do not forgive dust: on the fork an exact-balance `repay(max)`
left 2 units (Aave's read plus the repay's own rounding) and `withdraw(max)` reverted
`HealthFactorLowerThanLiquidationThreshold()` (`0x6679996d`) until they were repaid; the aToken hands
back 99,999,999 of 100,000,000 cbBTC. The app must ask for the full `debt()`, never the borrow
(Addendum 6, `RISKS.md` §8).

**Tests.** `test_fork_supplyBorrowRepayWithdrawUnderTheAccount` green at the pinned block, funded by
the borrow alone and then by `debt()` (fork 7 / 2 → **8 / 1** of 9); `LoanDust.t.sol` +5 (contracts
324 → **329** / 0 / 9, `MockAave.bumpDebt` models the +1); keeper 234 → **237** (the never-NO_DEBT and
poison properties scoped to debts above the threshold, USDC row only); web 153 → **154**; shared
62 → **65**.

**Not done.** No `acceptVenue`, `Deploy.s.sol` untouched, nothing broadcast, `contracts/.env` not
written.

## 2026-09-10 — Slice B: open → close on the engine's real Aerodrome entry; the mocks carry the measured revert shapes

**Fork test.** `test_fork_lpOpenCloseOnLiveEngine` selects the engine's entry by PROPERTY (active,
WETH/USDC, a position adapter that answers `getTWAPTick(pool, 300)`, the pool's `factory()` = the
Slipstream CLFactory, a reward adapter set) instead of "first active WETH/USDC", which was the
Uniswap stub at index 0. It lands on the Aerodrome CL100 WETH/USDC entry (index 24 logged, pool
`0xb2cc…DC59`, gauge `0xF33a…e0c8`) and proves, at block 51,127,409: minted to the account and
auto-staked; `positionsOf` sees the id (slice A); a close inside the 60 s hold is
`MinimumHoldTimeNotMet()`; `closeMany` inside the hold reports every id; the close at +2 min pays
the account 999.999999 USDC and 0 WETH (9,999 bps of 1,000 back; the test bounds it at 98 %); the
venue holds nothing. `BaseAddresses.AERODROME_CL_FACTORY` added (chain-read). A new
`test_fork_engineRefusalShapesOnUnstakedEntry` opens on an un-gauged Uniswap entry (index 17
logged) and measures, raw from the account: `NotPositionOwner()` for a foreign AND a never-minted id
on `withdraw` / `harvest` / `claimStakingRewards`, `NoFeesToHarvest()`, `NoRewardAdapter()`; the
venue's `claim` on a foreign id reports it. Fork at the pinned block: 5 / 3 of 8 → **7 / 2 of 9**.

**The finding.** The engine does NOT swap a single-sided deposit to ratio. Its verified mint library
(`SnuggleRebalanceLib.executeMint`, Sourcify) builds a one-sided "snuggle" range on the deposited
token's side of the price — below it for USDC, from the lower of TWAP and spot — so every position
the product opens (borrowed USDC in single-sided) holds only USDC until the price falls into the
range and earns no fees or emissions while it waits. `ISnuggleVault` FACT 4 and the router's header
said the opposite and are corrected (FACT 5 added with the measured shapes); `CONTRACT-ABI.md` too.
`RISKS.md` §12 carries it; whether to open dual-sided, accept the limit-order shape, or price it is
for the founder (slice E memo).

**Mocks.** `MockSnuggleVault` declares the engine's errors by name and arity (`NotPositionOwner()`,
`PoolNotApproved()`, `TokenNotInPool()`, `DeadlineExpired()`, `NoFeesToHarvest()`,
`NoRewardAdapter()`; `NotOwner` / `Expired` / `PoolNotApproved(bytes32)` gone), reverts them under the
engine's conditions (a never-minted id is `NotPositionOwner()`, a zero harvest reverts, an un-gauged
pool refuses `claimStakingRewards`), pauses deposits only with OZ's string, and separates
`setUnreachable` (a proxy / node failure → `EngineUnreachable`) from `setPaused`. Test switches
(`WithdrawRefused`, `ClaimRefused`) are labelled as switches. Header says what was measured and what
is source-derived.

**Tests.** Contracts 323 → **324** / 0 / 9 (`SnuggleLpVenue.t.sol` +1: the pause refuses opens, not
closes or views; the unreachable test renamed to what it tests). Keeper unchanged at 234 (re-run).

**Not done.** No `acceptVenue`, `Deploy.s.sol` addresses only (one factory constant), nothing
broadcast, `contracts/.env` not written.

## 2026-09-10 — Slice A: `positionsOf` works on the engine as it is

**Why.** The first fork run (Addendum 3) measured the live engine's end-of-list revert as EMPTY —
the shape of a bare `revert()`, an out-of-gas and a proxy miss alike — and the venue pinned
`Panic(0x32)`, so `positionsOf` reverted `EnumerationFailed(0x)` for every account on mainnet: no
dashboard position list, no keeper id discovery. Accepting `0x` on shape alone would have made a
transient failure read as a shorter list.

**Venue.** `SnuggleLpVenue.positionsOf` accepts a terminating revert of either measured shape only
when four checks agree (`RISKS.md` §12 "Design"): every engine probe runs under `PROBE_GAS` =
200,000 (sized ≥ 8× the dearest probe metered on the fork — Addendum 4) and a probe that exhausts it
is an out-of-gas, not an end (EIP-150; the venue refuses to probe below the 64/63 floor); the canary
at 2^256 − 1 must fail with the same bytes as the end; index k + 1 must fail like k and
`poolIdsCount()` must still answer, unchanged, afterwards; every id must read back as a full
`positions(id)` owned by the account (a mismatch fails closed instead of being filtered). Every
refusal is `EnumerationAmbiguous(fault, index, data)` with an 8-member `EnumerationFault` enum;
`EnumerationFailed` (a mid-list revert of another shape) and `EngineUnreachable` stay. ABI bundle
327 → **329** (the error and the `PROBE_GAS` view); no signature the web or the grant encodes moved.

**Keeper and web.** `@zyo/shared` `describeLpEnumerationFault` names each fault in plain words with
the caveat that a refusal is not an empty list. The keeper's `readLpState` carries it into the
REFUSED reason (never plans as "no positions"; idle USDC is not spent on a refused read). The web
reads `positionsOf` outside the multicall so the revert data survives, sets `AccountRead.lpUnreadable`
with the sentence, and the dashboard shows "Positions could not be read" with it — never "No LP
positions". The agent's ABI seam pins the enum's members against the Solidity source (72 → **75**
checks).

**Measured (Addendum 4).** Fork at block 51,127,409: end-of-list 12,660 gas, canary 12,660, a selector
the engine lacks 11,127 (so a proxy miss is not told apart by gas — residual (b)), a successful
index read 15,275, `positions(id)` 24,463; a live 42-id holder enumerates to 42, owner-corroborated.
`cast` at block 51,143,322: implementation slot `0x359f…2d28`, admin `0x7885…86cb`,
`maxPositionsPerUser()` = 500, `paused()` = false. The implementation's verified source (solc
0.8.33 via-IR) shows the compiler-generated getter and swap-and-pop bookkeeping.

**Tests.** Contracts 304 → **323** / 0 / 8 (23 suites): `EnumerationAmbiguity.t.sol` +18 (every
fault, both shapes, the last-index residual asserted as such), `SnuggleLpVenue.t.sol` +1 (the mock's
default end-of-list is now the measured empty shape, `setEndShape(Panic32)` kept), `LpVenueCliffs`
B11 re-flipped. Fork at the pinned block 4 / 4 → **5 / 3** (`test_fork_engineIndexGetterShape`
green, metering the probes). Keeper 233 → **234**, seam 75/75. Web 152 → **153** (151 / 2 skipped).
Shared 59 → **62**.

**Residuals, stated, not fixed.** An isolated failure at the LAST index is a list one shorter. A
getter-less implementation upgrade is an empty list for every account; only the EIP-1967 slot,
read off chain, can tell — comparing it would park id discovery on every engine upgrade until
re-measured, a product decision left to the founder (`RISKS.md` §12).

**Not done.** No `acceptVenue`, `Deploy.s.sol` untouched, nothing broadcast, `contracts/.env` not
written.

## 2026-09-09 — `RISKS.md` §8 residual (a) closed: the repay reaches every book, the receipt says which

**Router.** `StrategyRouter.unwind`'s repay leg no longer stops at the first venue holding anything
of the account's: it repays EVERY venue the registry names for the asset (`venueOf`, then
`previousVenues`) that the account still owes USDC on, lowest health factor first, until the amount
(max = all the USDC held) is spent, and emits one `VenueRepaid(account, venue, repaid)` per venue
reached. Dust collateral, or a small healthy debt, on the registry's new pointer used to absorb the
keeper's repay while the Aave debt that fired the rung rode on. The withdraw leg and its floor gate
stay on the venue holding the position; `LeveragedLpUnwound.healthFactor` is the worst across the
venues. ABI bundle 326 → **327** (the event); the `unwind` selector and the grant shape are
unchanged. Shape A of the brief (router iterates) over B (explicit venue in the calldata):
`docs/RISKS.md` §8 says why.

**Keeper.** `confirm()` reads the receipt's `VenueRepaid` events and, with the venue reader on,
re-reads every venue: a successful receipt that leaves a venue the account still owes without a
`VenueRepaid` is FAILED (naming the venue, and saying whether the account ran dry on the worse book
or the router skipped it); unreadable venues at confirm time are FAILED too. `repaid == 0` and "no
event" stay FAILED. `policy.ts` is unchanged. ABI seam 71 → **72** checks.

**Tests.** `VenueSwitch.t.sol` 6 → 12 (M1g–M1l, three of them failing on `400c03f`; M1f now expects
one Close to clear both books), `dispatcher.test.ts` +6. Contracts 304 / 0 / 8; keeper 221 / 45;
web 144 / 142 / 2 unchanged with the regenerated ABI.

**Not done.** No `acceptVenue`, `Deploy.s.sol` untouched, nothing broadcast.

## 2026-09-09 — M-HIGH-2's real fix: the keeper and the dashboard read every venue the registry names

**Keeper.** `agent/src/services/venues.ts` `VenueReader` replaces the Aave-only startup guard: on
every tick it reads, per collateral asset, `venueOf`, `previousVenues` and `isEnabled` from the
registry, classifies each venue (`PROVIDER()` = the Aave provider in `@zyo/shared` → the pool the
G1–G4 valuation reads; anything else → read through `ICollateralVenue` alone) and asks every venue
`healthFactor`, `debt` and `collateral` for the account. `agent/src/engine/venueValuation.ts` adds
guards V1–V4: the Aave venue must reproduce the pool snapshot, any other venue's health factor must lie
inside the band the keeper's own Chainlink feeds imply from the venue's collateral, debt and threshold
within `ORACLE_DEVIATION_BPS`, and the combined verdict is the worst venue — UNKNOWN (no rung, an
escalation after the streak) whenever any venue, pointer, threshold or feed is unreadable or the venue
and the feeds disagree. `agent/src/services/accountValuer.ts` is the one path the monitor and the
dispatcher's world check value through. Startup is fatal only for a venue that does not answer the
interface (`UnsupportedVenueError`); a non-Aave venue that answers is a warning. The ABI seam pins the
`ICollateralVenue` fragments against the interface and `MorphoBlueVenue` (61 → **71** checks). Without
a router the keeper still values the Aave pool alone and says so.

**Web.** `readVenueHealth` / `AccountRead.venues`: the dashboard's health factor is the worst venue's,
`null` ("unreadable", N-MED-2 kept) when the registry or any venue cannot be read or the Aave venue
disagrees with the pool read; holdings and debt on a non-Aave venue appear with that venue's live
threshold; `readUnsupportedVenues` now means "does not answer `ICollateralVenue`", so the Morpho venue
is supported and the banner / `venue-unsupported` / wizard opt-out remain for an unreadable venue
only. `COLLATERAL_VENUE_ABI` generated from the bundle (hash unchanged: no contract changed).

**Not done, by design.** `acceptVenue` is not introduced anywhere; `Deploy.s.sol` is untouched; cbBTC
and WETH stay on `AaveV3Venue`. Moving an asset to Morpho is still the registry owner's explicit
propose → timelock → accept. Residuals in `RISKS.md` §8.

**Counts.** Keeper 215 tests / 44 suites, `verify-abi` 71/71; web 144 tests, 142 passed, 2 skipped;
contracts unchanged 298 / 0 / 8.

## 2026-09-08 — Audit wave 2 fix round: every High, Medium and Low in `AUDIT-2026-09-07.md`

Fifteen ids (3 High, 7 Medium, 4 Low, plus the Info wording), each with a test that failed on the
tree before the fix (`docs/AUDIT-2026-09-07.md` §"Fix round" lists id → commit → test path).

**Contracts.** `StrategyRouter.unwind` resolves the venue that HOLDS the calling account's position
(`venueOf`, then the registry's new `previousVenues`), so a venue switch no longer strands what was
opened on the old venue (M-HIGH-1; `test/audit-regressions/VenueSwitch.t.sol`). `ICollateralVenue`
gained `borrowAgainst(collateral, loanToken, amount)`; the router uses it after it has just supplied
a collateral, so on Morpho the debt lands in that collateral's market (M-MED-1). `MorphoBlueVenue`
reads no oracle for `debt`, never for a market with no debt, and reads an unreadable debt market as
health factor 0 rather than reverting, so a repay is never gated by another market's feed (M-MED-2);
its headroom fallback skips markets without enough idle liquidity and reverts `NoMarketCanFill` by
name (M-LOW-1). The router refuses a swap quote that implies a pool price outside the close's own
band (`QuoteOutsideBand`, G-MED-1). `PythOracleAdapter` lost its same-transaction gate: the max-age
and peg rules carry the safety, and every venue view and third-party liquidation now works without a
bundle (P-MED-1; `foundry.toml` pins `isolate = true` and CI runs plain `forge test`, P-LOW-1). The
mainnet deploy guard refuses a treasury equal to the broadcaster and a registry owner without code,
and its two opt-ins travel in `Config` so tests stop racing on process env (S-LOW-1). The invariant
handler gained `switchVenue` and a router-exit probe behind `invariant_userCanAlwaysExitViaRouter`
(M-INFO-1). ABI bundle 321 → **326** entries.

**Keeper.** `confirm()` reads `LeveragedLpUnwound` from the receipt and refuses to call a repay that
repaid nothing CONFIRMED (M-HIGH-1). A startup venue guard refuses to run when the registry points any
enabled asset at a venue that is not the `AaveV3Venue` over the pool it reads (M-HIGH-2). Channels
declare whether they reach a person; a warning only the keeper's own log and store accepted is
`LOGGED_ONLY` (retried, never terminal), startup is fatal without a person-facing channel unless
`NOTIFY_ALLOW_LOG_ONLY=1`, and an event for an account not yet discovered is deferred and attached on
registration instead of dropped (N-MED-1). The owner-history cap is per kind (N-LOW-1). `CHAIN_ID`
other than 8453 is a named `ConfigError` (S-MED-1).

**Web.** Every keeper-budget line is sized in its own token's decimals and price, an unknown or
unpriced pool token refuses the grant with the reason, the dashboard re-grant includes the pool tokens
of live positions, and `describeGrant` reports `no-budget` per token (G-HIGH-1). `readDeployment`
marks assets the registry points at an unreadable venue; the dashboard says so, offers no keeper
permission for them, and the wizard never plans one (M-HIGH-2). An unreadable health factor is
`null` — "Unreadable" on the tile, an alert in the banner — never `+∞` / "No debt" (N-MED-2). Two
absolute claims about what the keeper cannot do are now banned words (G-MED-1).

**Docs.** `RISKS.md` §8/§10, `CONTRACT-ABI.md`, `DEPOSIT-FLOW.md` (box K0, borrowAgainst, the exit
venue rule, the quote band), `DEPLOY-SEPOLIA.md` (§6.2: keeper and web are mainnet-only; §7: unset
the Sepolia env before a mainnet run), `VERIFIED-BASE-FACTS.md` ("would be covered when FORK_URL is
set"), `ARCHITECTURE.md` (Pyth), `AUDIT-2026-09-06.md` (the B-MED-3 wording), `TESTING.md` and
`README.md` counts.

## 2026-09-07 — Step 2: `MorphoBlueVenue` built over the two verified Base Morpho Blue markets

**Facts first.** The cbBTC/USDC and WETH/USDC Morpho Blue markets on Base were
re-discovered through the Morpho GraphQL API (`marketId`, `lltv`, `oracleAddress`,
`irmAddress`, `state`, filtered by `chainId_in` / `collateralAssetAddress_in` /
`loanAssetAddress_in`; 50 markets, two `listed`) and every governing field
re-read from Morpho Blue `0xBBBB…FFCb` with `cast call` at block 51,003,524:
`idToMarketParams` (USDC loan, 86 % LLTV, AdaptiveCurve IRM, Chainlink-fed
oracles), `market()` totals, oracle `price()`, IRM `borrowRateView`, both ids
recomputed with `cast keccak`. Recorded with dates in
`docs/VERIFIED-BASE-FACTS.md` (Morpho addendum, second read). The oracle split is
unchanged: cbBTC and WETH price through the Chainlink feeds already on the
markets; cbZEC would be Pyth-only and has no market, so `PythOracleAdapter`
stays unused.

**Contracts.** `MorphoBlueVenue` is no longer a skeleton. It implements
`ICollateralVenue` over a fixed list of market ids given at construction (each
re-read from `idToMarketParams`, re-hashed, checked to lend the one loan token,
one market per collateral; no admin, no add-market function). Same entry-side
policy as `AaveV3Venue`: `supply` checks the registry's offer at THIS venue,
`borrow` reverts `EntryHfTooLow` against the account's WORST market health
factor (Morpho positions are isolated per market). `liquidationThresholdBps` =
`maxLtvBps` = the live LLTV (one threshold on Morpho). Debt is computed as
Morpho will accrue it (`libraries/MorphoMath.sol`, virtual shares + Taylor
compounding), so `repay(max)` closes every market by shares with no dust. A
venue over no markets reports `enabled() == false`. Constructor signature
changed: `(morpho, registry, loanToken, bytes32[] marketIds)`; ABI bundle and
web ABI regenerated — **303 → 321 entries** (200 functions, 30 events, 91
errors; the venue went from 3 live entries to 19 functions + 13 errors).

**Deploy.** `Deploy.s.sol` builds the venue over the two ids
(`MORPHO_MARKET_IDS`, default = the verified constants) AFTER the registry and
leaves the registry pointing cbBTC and WETH at Aave: moving an asset is
`proposeVenue` → 2-day timelock → `acceptVenue`, never at deploy. Base Sepolia
passes an empty id list (no market exists there).

**Tests.** `CollateralVenues.t.sol` `MorphoBlueVenueTest` (22) mirrors the Aave
suite: construction guards, live LLTV, supply/borrow/repay/withdraw under the
account, exact-to-the-wei repay after a year of interest, two isolated markets
(headroom borrow, worst-first repay, worst-market HF), keeper budgets.
`audit-regressions/MorphoEntryFloor.t.sol` (11) replays `EntryFloor.t.sol`
against Morpho: the hold batch cannot open at Morpho's 86 % LLTV, first-time user
atomic, oracle drift caught, a fuzz that every accepted borrow is at or above
the floor, the venue takes nothing until the timelocked switch has landed, the
router's `openBorrowOnly` and the shipped keeper grant work through the Morpho
venue, thresholds are the market's not a constant, and the owner exits straight
at Morpho in every broken state. Nothing was broadcast.

## 2026-09-06 — wave-1 audit, the fix round, and this docs pass (commits `9b23864`, `52f4a70`)

**Audit.** An internal adversarial audit ran as four independent lenses, with
every Medium-or-worse finding carried by an executed proof of concept: **1
Critical, 10 High, 23 Medium, 24 Low, 8 Info**. The Critical and all ten Highs
are fixed. The findings, the seven binding lead decisions, what was deferred and
the residual-risk list are in the new **`docs/AUDIT-2026-09-06.md`**.

The two that mattered most were silent: a **$0.000001 permanent denial of
service** (the router asserted an absolute zero balance on a public address, on
an immutable contract with no rescue — one base unit from anybody bricked every
open and every unwind for everybody), and the fact that the **keeper had never
protected anybody** — its plan's first call sat outside the only grant users
sign, and its staleness constant was shorter than the live USDC feed's
heartbeat, so every account read UNKNOWN on every tick.

**Contracts (breaking ABI change; nothing was ever deployed).** `Call` gained
`callback` — peripheral rights are now opt-in per call, `exec` is a plain call
and `execWithCallback` is the opt-in, and on the keeper path the flag comes
from `Permission.allowCallback` so the owner, never the keeper, decides.
`StrategyRouter.openBorrowOnly` is new and the "hold" flow uses it;
`AaveV3Venue.borrow` enforces the entry health-factor floor itself and
`supply` enforces the registry's offer. `ISwapAdapter.swap` takes a quote with
an on-chain 500 bps cap (`minOut = 1` is unrepresentable). Venue replacement is
propose → immutable delay → accept, announced and cancellable, with a
`pendingVenue` view. `closeMany` / `claim` / `unwind` no longer revert on a
stale first id; `claim` gained a band, a deadline and a `failed` array; the
band's width, the fee-per-distinct-token, the global exit-HF gate,
`maxOfferedLtvBps` reading both venue parameters, and an idempotent
`createAccountAndExec` all landed. `RouterHoldsBalance` → `RouterBalanceChanged`;
`AccountExists`, `MixedPools`, `ZeroMinOut` deleted. **ABI seam 266 → 303.**

**Code (all suites green, counted by running them on this tree).** contracts
**244** / 8 fork skipped (was 181) · agent **171** (139) · yield **131** (105) ·
web **125** unit (89) + Playwright **12** · shared **53** (52) · prototypes
**118 + 109 + 56** checks + **6** fuzz (85 + 80 + 45 + 6) · root ABI seam
**303/303** (266) · agent ABI seam **54/54** (was failing on four signatures).

**Custody language is now honest everywhere.** A timelocked registry owner is
still an owner: it can disable any asset instantly, move the entry floor
instantly, and replace a venue after the delay — and the delay is a warning, not
a prohibition. Every surface that claimed otherwise was rewritten:
`web/lib/copy.ts` and `web/lib/plan.ts` (plus a new `operator-powers`
disclosure and a live pending-venue banner), both prototypes,
`docs/BUILD-SPEC-2026-09.md:16` and
`:50` (with a dated correction note), `README.md`, `docs/ARCHITECTURE.md`,
`docs/AUDIT-SCOPE.md`. The two phrases are in the web's `BANNED_WORDS` and are
grep-tested in `web/test/copy.test.ts` and `prototype/test/verify-toggle.mjs`.

**Yield.** The gate prices every cell twice — the published closed form and a
Monte-Carlo-calibrated form — and offers only when both clear the borrow; at the
boundary the closed form was 0.2–32 points optimistic, and seven of the eight
cells it would have offered at their own published break-even are now refused as
`within_model_uncertainty`. Emissions anchors need three corroborating readings;
the performance fee is never applied to a loss; a paused Aave reserve is read
and refused; `demo-gate.json` is generated by calling the real gate.

**Docs.** Rewritten to the shipped code: `ARCHITECTURE.md`, `FLOWS.md`,
`CONTRACT-ABI.md`, `RISKS.md` (now 21 sections — the audit findings are recorded
as risk classes, each with what mitigates it and what does not), `AUDIT.md`,
`AUDIT-SCOPE.md`, `TESTING.md`, `README.md`, `SETUP.md`. New:
`AUDIT-2026-09-06.md`. Corrected in place: `BUILD-SPEC-2026-09.md` (the custody
claim, with a dated retraction rather than a silent edit).
`MODEL-NUMBERS-2026-09-05.md` and `YIELD-SERVICE.md` were regenerated by the
yield area in the same round. `VERIFIED-BASE-FACTS.md` gained a 2026-09-06
addendum: the Aerodrome Slipstream SwapRouter
`0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5` and Multicall3 are code-verified,
and the circulating "UniversalRouter" `0x6Cb442acF35158D5eDa88fe602Ef9Cf89694fFEa`
has **no code on Base**.

**Retired vocabulary.** The prototype harness reports which files still mention
the dead NEAR / Rhea / 1-Click / shielded design. All 16 are historical ledgers
or removal records and are correct as they stand — each carries a "History"
banner or names the vocabulary only to say it was deleted. Verdicts file by
file: `/tmp/fix2/done-DOCS.md`.

**Still open after this round** (each with a code pointer in `RISKS.md`):

1. `web/lib/copy.ts:43` still says Oilskin performs an on-chain cbZEC B20 policy
   read before touching cbZEC. **No shipped code does** (`RISKS.md` §4). Ship
   the read or delete the sentence.
2. The keeper's notification chain ends at a webhook — no mailer, no pager, no
   per-user routing — so "→ keeper notify" in the pre-sign copy is still a
   promise it cannot keep alone (`RISKS.md` §10).
3. `REGISTRY_OWNER` is not required to be a multisig, and no watcher on
   `VenueChangeProposed` exists (`RISKS.md` §16).
4. The 8 fork tests have still never run: the engine's live end-of-list revert
   shape is unrecorded, and the venue now requires exactly `Panic(0x32)`
   (`AUDIT-SCOPE.md`).
5. Cross-grant budget aggregation, the trusted-code boundary inside a grant, and
   six Lens-D lows are deferred with reasons (`AUDIT-2026-09-06.md` §4).

## 2026-09-05 — Base-first v1 (commit `b4333d7` + this docs pass)

**Product.** The NEAR / Rhea / 1-Click design is gone. A wallet on Base
deposits cbBTC or WETH on Aave v3, borrows USDC, and holds it or deploys it
through the Snuggle engine into an Aerodrome pool that clears the yield gate;
spot via CoW. Positions live in a per-wallet `OilskinAccount`; the router is
stateless; the keeper acts only inside a revocable grant. cbZEC is spot-only
(registered as collateral, disabled with reason; no market, no emissions).

**Code (all suites green on this tree).** contracts 181 / 8 fork skipped ·
agent 139 · yield 105 · web 89 + Playwright 12 · shared 52 · prototypes 216
checks · ABI seams 266/266 and 36/36. Details and deviations from the spec:
`/tmp/build/done-*.md` at build time; the durable record is `AUDIT.md`,
`AUDIT-SCOPE.md`, `TESTING.md`.

**Verdict.** At the 2026-09-05 borrow read (4.828 %) no pool × setting clears
the gate (`MODEL-NUMBERS-2026-09-05.md`); the product recommends holding USDC.

**Docs.** Rewritten to the shipped code: `README.md`, `SETUP.md`,
`ARCHITECTURE.md`, `FLOWS.md`, `RISKS.md`, `AUDIT.md`, `AUDIT-SCOPE.md` (new),
`TESTING.md`, `PRIVACY.md`. Deleted (dead design, nothing linked to them):
`RHEA-SDK.md`, `INTEGRATIONS.md`, `RUN-DEMO.md` (folded into `SETUP.md`). Kept
as history with a one-line header: `AUDIT-LEDGER-2026-08.md` (the old
`AUDIT.md`), `SECURITY-REVIEW-2026-08.md`, `FEEDBACK-ANSWERS.md`,
`FEEDBACK-ANSWERS-2.md`, `V1-SIMPLE.md`, `UX-TEARDOWN.md`, `POOLS.md`. Restored
from the recovered copies, with headers: `AUDIT-FINDINGS-2026-09-03.md`,
`CBZEC-2026-09.md` (both cited by code and by `BASE-PIVOT-2026-09.md`;
`research/VENUES-2026-09.md` and `INFRA-2026-09.md`, also cited there, were not
recoverable). `VERIFIED-BASE-FACTS.md`: PoolDataProvider casing corrected to
EIP-55 (same hex) and an explicit "not verified" list appended.
`YIELD-SERVICE.md`: two stale references fixed.

**Must-fix found while documenting (not changed — outside the docs area).**
*Superseded: items 1 and 3 were fixed in the 2026-09-06 round above; item 2 is
still open; item 4's root `package.json` description is unchanged.*

1. Web ↔ keeper grant seam: the web grants `StrategyRouter.unwind` only; the
   keeper's plan needs `SnuggleLpVenue.closeMany` too and is refused for LP
   positions (`RISKS.md` §10).
2. The web's B20 disclosure says Oilskin reads cbZEC policy state on chain
   before touching cbZEC; no shipped code does (`RISKS.md` §4).
3. The borrow-and-hold path bypasses the router's entry-HF floor
   (`FLOWS.md` §2).
4. `services/yield/src/abi.ts` comment names the deleted
   `agent/src/vendor/keccak.ts`; root `package.json` description still says
   Rhea / NEAR Intents.
