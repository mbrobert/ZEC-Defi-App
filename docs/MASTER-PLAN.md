# Master plan — ZEC at the centre

**Approved by the founder, 2026-11-22.** This is the first document every
session reads, before `BUILD-PLAN-2026-09-12.md` and `README.md`. Where this file and an older one disagree, this file wins and the
older one is corrected in the same commit (`CLAUDE.md` rule 6).

Abbreviations on first use: ZEC = Zcash's native coin; cbZEC = Coinbase's
wrapped ZEC on Base; USDC = the US-dollar token users borrow; LP = liquidity
provision; HF = health factor; LTV = loan-to-value; CCTP = Circle's Cross-Chain
Transfer Protocol; MVP = minimum viable product; ZSA = Zcash Shielded Assets.

## 1 · The thesis (the founder's words, 2026-11-22)

ZEC holders have equity they cannot use. It has never been possible at scale
for a holder of native ZEC to borrow against it, lend it, provide liquidity
with it, earn yield on it, or go long or short — without selling it.

Oilskin connects the lending markets, perpetual venues and exchanges that
already exist, so a ZEC holder has one place to do all of that. Oilskin handles
the routing between ZEC's forms and chains. The user gets a plain front end
with as few wallet signatures and decisions as possible.

**ZEC is the product. Everything else is plumbing or a side door.**

## 2 · The ZEC test (apply before starting any task)

Ask one question: **which of the six holder actions in §4 does this task make
possible, or bring closer to a real ZEC holder?**

- If it names one, do it, at the smallest size that works.
- If it names none, it goes to `docs/BACKLOG.md` with one line. Do not start it.
- Safety is the one exception: a bug that can lose or lock funds, or let the
  keeper exceed its grant, is always in scope.

## 3 · Decisions taken 2026-11-22

| # | Decision | Consequence |
|---|---|---|
| D14 | **ZEC leads every surface.** cbBTC and WETH stay as a side door: reachable, never the headline. | The landing page, onboarding and navigation open on ZEC. The cbBTC/WETH code and tests stay as they are. |
| D15 | **Launch carries all four ZEC capabilities** — borrow, earn, the cross-chain loop, long/short — each in its minimal form (§4). | Built in the order of §5 so each stage works alone; launched together. |
| D16 | **Bridging happens inside the app, and the user signs every move.** Oilskin never holds the coin in transit. | The app fetches the quote, shows the full deposit address and tracks arrival. Nothing is offered until the route's facts are read (§5 stage 1). `CLAUDE.md` rule 1 is unchanged. |
| D17 | **The ZEC scope wins over the 2026-12-11 freeze.** That date no longer binds. | The founder sets a new freeze date once stage 1's facts passes are in. Both audit firms get a scope note. |
| D18 | **cbZEC becomes collateral on Base through the existing Morpho Blue market**, once its oracle is read and recorded. Oilskin still creates no market of its own. | Replaces D3's "stays disabled" (its condition, an outside market listing cbZEC, is met). `MorphoBlueVenue` returns to the audited scope, reversing that part of D12. The facts pass is done (`VERIFIED-BASE-FACTS.md` Addenda 20 and 21): the market's oracle is immutable, prices ZEC rather than cbZEC and does not check its price's age. Oilskin cannot change it, so entry goes through `GuardedMorphoBlueVenue`, which refuses a supply or borrow while a fresh-price-and-peg guard (`ChainlinkOracleAdapter`) is tripped or the market's oracle has moved away from it; exits are never gated. Built and tested 2026-11-22, not wired into the deploy script. The switch is flipped only after the founder sets the guard's four numbers (§6). |
| D19 | **The launch pool is USDC/cbZEC on Aero, integrated directly**, one pool; the user chooses the range (D24). | Option B of `AERO-MIGRATION-2026-11-22.md`, cut down. Settles the open LP decision; the engine route is not used at launch. Aero's contracts were one month old on this date, and the venue code is new: both are stated in `RISKS.md` when it is built. |
| D20 | **The cbZEC entry guard reads Chainlink's free ZEC/USD feed** (founder, 2026-11-23, after first choosing Pyth and then reading its cost). | The guard is `ChainlinkOracleAdapter`: a maximum price age, Base's sequencer check, and a cbZEC/USDC pool average compared with the ZEC price on every entry. Pyth was ruled out because its signed prices have needed a paid API key since 2026-08-26, from $500 a month (`VERIFIED-BASE-FACTS.md` Addendum 23). The feed publishes on a 0.5 % move or every 24 hours, so while it runs its price stays within about 0.5 % of the market whatever its age; the age limit catches a stalled feed, not drift. The market's own Chainlink oracle is unchanged and still decides liquidations. |
| D21 | **The cbZEC guard's numbers** (founder, 2026-11-23): oldest price 90,000 s, peg bound 300 bps, average over 1,800 s, gap to Morpho's oracle 50 bps, 3,600 s after a sequencer restart; and the cbZEC pool's price history raised to 9,000 records. | The table in §6 gives the reasons. `Deploy.s.sol` takes them as its defaults. Raising the history is about ten transactions at Base's 40 million gas per block (about 23,000 gas per record, simulated 2026-11-23). |
| D22 | **The Base keeper reads the cbZEC entry guard as a second price check and only alerts** (founder, 2026-11-26). | When the guard would refuse an entry, the keeper tells the owner. It gains no new action and never blocks a protective step. Unblocks Next up item 2. |
| D23 | **Oilskin writes its own Aero interface from the public ABI** (ABI = application binary interface, the contract's published function list) rather than copying Aero's source, whose licence is `LicenseRef-Dromos-Restricted-Use-1.0` (founder, 2026-11-26). | Whether that is within the licence goes on the lawyer's list beside `AUDIT-SHORTLIST-2026-09.md` §5. |
| D24 | **The user chooses the LP range** (founder, 2026-11-26), replacing D19's fixed wide range. | The screen offers preset boxes at set widths; each shows the forecast APY (annual percentage yield, a forecast, D4) and the share of time the price stayed inside that width over a stated history, plus a manual width. The preset widths and the history window are read from the pool and dated, not chosen by hand (rule 3). |
| D25 | **No automatic re-ranging at launch; the three Aerodrome pools leave; Aero (aero.xyz) is the venue** (founder, 2026-11-26). | Out of range, a position stops earning until its owner moves it; the keeper gets no re-range power (§7 keeps it for later). |
| D26 | **The registry owner gets a switch that closes new LP entries** (founder, 2026-11-26). | Entry only: closing, unwinding and exits are never gated. It is an owner power and is disclosed in `RISKS.md` and the copy. Next up item 24. |
| D27 | **Bridge-in keeps its 30-minute minimum deposit window and 1 % allowance; an issued quote is not stored in the browser; no NEAR Intents partner key for now** (founder, 2026-11-26). | The window and allowance are revisited once the founder's real transfer measures the delay. A partner key is a later fee question. |
| D28 | **Perps: one position per account, cross margin** (founder, 2026-11-26; §10 item 2 of `PERPS-DESIGN-2026-09-25.md`). | As built. |
| D29 | **The cross-chain reserve stays at 1× the repay rung's need, plus a keeper top-up threshold** (founder, 2026-11-26; `MODEL-RESERVE-2026-09-19.md` §7). | Revisited after the devnet run measures the bridge time. Next up item 25. |
| D30 | **Perps leverage goes up to the venue's own maximum, and Oilskin takes a small fee on it** (founder's direction, 2026-11-26). | Hyperliquid's ZEC maximum read 2026-11-26 from its `meta` endpoint: 10× up to 20,000,000 USD of position, 5× above. This replaces `PERPS-DESIGN-2026-09-25.md` §0 ("not leverage") and §10 item 1's 2× floor, and it reverses "no fees yet" (2026-09-12) for perps. Not settled yet: how a fee is charged from a contract-owned account (Hyperliquid's builder fee is a facts pass), the counsel's read on charging it, and how the keeper's ladder behaves near 10×. The design is redrafted before any perps code changes. |
| D31 | **The keeper may close a whole perp short at the emergency rung** (founder, 2026-11-26; `PERPS-DESIGN-2026-09-25.md` §10 item 3). | Default on; Advanced may set the reduce budget to zero. The twin of the 2026-09-12 rule that the Solana keeper may sell collateral. |
| D32 | **One keeper process holds the Base, Solana and HyperEVM keys, each under its own grant budget; a perp order's budget is charged when the order is sent, filled or not** (founder, 2026-11-26; §10 item 6, `AUDIT-2026-09-26.md`). | The grant copy says an unfilled order still spends budget. |
| D33 | **A perp's margin USDC comes first from the user's Base account by CCTP, and a user may instead fund it from a ZEC loan** (founder, 2026-11-26), replacing §10 item 5's "Kamino-funded in v1.1". | Both are launch scope; the Base-account route is built first. The loan route is a new design section in the perps redraft (D30), since HyperEVM is CCTP domain 19, Standard transfer only. |
| D34 | **The ZEC exit reuses the entry's 1 % allowance and two-hour request deadline** (founder, 2026-11-26). | Next up item 20 has no founder question left. |
| D35 | **The Solana half of the loop is first run on mainnet-beta ↔ Base with a few dollars, after the audit; devnet is used now only for the deploy and Squads rehearsal** (the founder chose "faster to ship and safer", 2026-11-26; §6's second and third ways together). | No devnet build of the program: no second address set and no build switch that could ever reach mainnet, and the first crossing exercises the audited program with Kamino included. Until then the loop is proven by the localnet and Foundry suites only. Next up item 23 is not built. |
| D36 | **The user signs every move of borrowed USDC into the pool; the keeper never deploys it** (founder, 2026-11-26). | A grant names tokens and actions, not a pool or a range, so an automatic deploy would let the keeper choose where a user's money goes. The keeper protects; it does not invest. Settles `SOLANA-ARCHITECTURE.md` §14's open question on an automatic `openLpOnly`. |
| D37 | **The Aero venue keeps the 5,000-tick width cap (presets up to about ±28 %), all eight Aerodrome engine pools and the old direct cbZEC entry leave the menu, and 7b lands in three stages with the new pool off the menu until they and Next up item 9 are done** (founder, 2026-11-26, answering the 7b plan). | The plan is `SlipstreamLpVenue` changed in place to Aero's gauge shape (no second venue, no router change). Widths are chosen from `VERIFIED-BASE-FACTS.md` Addendum 26 §6. |

Decisions D1–D13 (`BUILD-PLAN-2026-09-12.md` §1) stand except where D18–D36
replace them. The risk slider, the ladder, the forecast-not-a-gate rule, the hard
refusals and the launch limits (D8) are untouched.

## 4 · What a ZEC holder can do at launch (the MVP, D15)

Each row is the minimal form. "State" is read from the tree on 2026-11-22;
counts and deployments are in `docs/STATUS.md`. Nothing is deployed anywhere.

| # | Holder action | Minimal form at launch | State today |
|---|---|---|---|
| 1 | **Get ZEC in** | "Where is your ZEC?" → an in-app route from a Zcash address, an exchange, Solana or Base to a form a venue accepts (NEAR Intents for native ZEC). | Route is described (`zecRoutes.ts`). The in-app step for the Solana lane is built and switched off (`ZecBridgeIn.tsx`, not on a page yet), behind its own facts line. Fees and a minimum are read (`ZEC-ROUTES-PARTIAL-2026-11-22.md` §6); the delay, the signer set and a refund are not. |
| 2 | **Borrow USDC against ZEC** | Two lanes: bridged ZEC on Kamino (Solana), and cbZEC on a Morpho Blue market (Base). Slider, ladder and keeper as built. | Solana lane built, proven on localnet. cbZEC is disabled; the Morpho market exists and is not wired or reviewed. |
| 3 | **Earn on it** | Put borrowed USDC into one ZEC liquidity pool: USDC/cbZEC on Aero. The user chooses the range, with preset widths (D24). | The LP code targets Aerodrome, whose rewards ended 2026-10-22. Aero migration is not started (`AERO-MIGRATION-2026-11-22.md`). |
| 4 | **Loop across chains** | USDC borrowed on Kamino crosses by CCTP to the user's Base account and enters the pool in row 3. | Built on both chains. Nothing has crossed a chain for real. |
| 5 | **Go long or short** | One ZEC perpetual position on Hyperliquid, owned by the user's account, watched by the keeper. | Account and keeper path built; the wizard, the testnet crossing and the audit pass are not (`PERPS-DESIGN-2026-09-25.md` §12). |
| 6 | **Get ZEC out** | Withdrawn USDC leaves as native ZEC to the user's own Zcash address. | Built and switched off (`NEXT_PUBLIC_ZEC_EXIT_ENABLED`), waiting on the same facts as row 1 and on counsel. Scoped 2026-11-26: built for USDC after a Base unwind through the superseded proxy; the rebuild (Solana ZEC out, and USDC on Base kept by the founder, both sent from the wallet, browser → 1Click) is Next up item 20. |

One constraint shapes all six: Zcash cannot run contracts
(`ZEC-FORMS-AND-DOORS-2026-09-15.md` §1). Native ZEC is the way in and the way
out. The loan, the pool and the perpetual always live on Solana, Base or
Hyperliquid.

## 5 · Order of work

Each stage ends with something a ZEC holder could use on a test network. A
later stage does not start until the one before it is green.

**Stage 0 — Reframe the surface (web only, no contracts).**
Landing headline, onboarding and navigation lead with ZEC (D14). cbBTC/WETH
moves to a secondary entry. `README.md` and `CLAUDE.md` "What this is" are
rewritten to match. Done when the e2e suite passes on the ZEC-first pages. **Done 2026-11-23**
(5af4ad0, bc659a8; browser suite 24/24 on the ZEC-first pages).

**Stage 1 — Get in, borrow, get out (rows 1, 2, 6).**
1. Facts pass on the NEAR Intents route. Two passes done in
   `docs/ZEC-ROUTES-PARTIAL-2026-11-22.md`: listed assets and documentation (2026-11-22); fifteen
   keyless dry quotes (2026-11-23, §6). Still owed: a real transfer (the delay, the deposit-address
   fields, a refund, an unfilled or late deposit) and a source naming the signers.
2. Facts pass on the cbZEC Morpho market: done, `VERIFIED-BASE-FACTS.md`
   Addenda 20 and 21.
3. In-app bridge-in and bridge-out built on item 1 (D16). Bridge-in built 2026-11-23 and switched
   off behind its own facts line (`ZecBridgeIn.tsx`; the browser asks NEAR Intents directly, the
   founder's choice), and mounted on the bring-in page (`7872727`). Bridge-out (Door 1) is built
   and switched off, but on the old proxy and for USDC after a Base unwind; scoped 2026-11-26, the
   rebuild (Solana ZEC out, plus USDC on Base, both from the wallet) is Next up item 20.
4. cbZEC enabled on Base through `GuardedMorphoBlueVenue` (D18), guarded by Chainlink (D20) with the
   approved numbers (D21). Built, tested, and wired into `Deploy.s.sol` (2026-11-23): the default deploy
   includes the cbZEC market, builds the guard over the Aero USDC/cbZEC pool, registers cbZEC there
   switched off, raises the pool's history to 9,000 records, and stops if the guard would refuse an
   entry at that moment. The web asks `checkEntry` before a user signs and the review shows a
   refusal (`d36f792`, `4d136bf`). The keeper's read landed with Next up 2 (2026-11-26): it values cbZEC
   by Chainlink ZEC/USD and warns a cbZEC owner when the guard would refuse an entry (D22). Left: a Base
   cbZEC wizard that reads the Morpho market (no user can reach a cbZEC-on-Base open without it), and the founder's deploy and
   `setEnabled` switch.
5. Solana lane: the founder's devnet deploy (`SOLANA-DEPLOY.md`). Pre-flight read 2026-11-26
   (§0b there, `VERIFIED-SOLANA-FACTS.md` Addendum 8): on devnet this build rehearses the deploy, the public
   reads and the Squads hand-over only — the ZCASH market, its reserves, the ZEC mint and Scope are
   mainnet-only, so no Account can be opened there. What the loop's test run needs is a question in §6.

**Stage 2 — Earn (row 3).**
Aero facts pass (`AERO-MIGRATION-2026-11-22.md` §4 step 1) — done 2026-11-26,
`VERIFIED-BASE-FACTS.md` Addendum 26 — then the direct venue for the USDC/cbZEC pool (D19; Next up 7b). The three dead Aerodrome
pools come off the menu in the same commit.

**Stage 3 — Loop (row 4).**
The first real crossing is a few dollars on mainnet-beta ↔ Base after the audit (D35), following
`CROSSCHAIN-RUNBOOK-2026-09-13.md`; this build cannot run its Solana half on devnet (`SOLANA-DEPLOY.md`
§0b), and no devnet variant is built. Destination pool becomes the ZEC pool from stage 2.

**Stage 4 — Long/short (row 5).**
Finish the perps steps left in `PERPS-DESIGN-2026-09-25.md` §12.

**Then:** close every open finding in the latest `docs/AUDIT-*.md`, freeze,
two external audits, launch inside D8's limits.

### Next up — the builder's queue

Read by the `builder` skill ("get to building"). Rules: open Critical/High red-team findings
(`RT-…` rows in `docs/AUDIT-*-redteam.md`) come before this list; otherwise take the first `[ ]`
item that is not `blocked:`. Claim it by changing `[ ]` to `[~ date builder]` in its own pushed
commit before any code; finish with `[x] <sha>`. `touches:` names the folders it changes. Money-path
items get plan mode, `/effort high` and a fresh-eyes review before they are pushed. A founder's
unblock note on an item counts as the §8 rule 2 go-ahead for it. **Deploy gate:** the founder
deploys only a commit the red team has reviewed through, with no Open or Reopened Critical/High.

0. [x] 2cefccf **RT-20261124-8** (High): the build pins the router's `REGISTRY`, `LP_VENUE`, `SWAP` and
   `LP_VENUE_DIRECT` (`NEXT_PUBLIC_OILSKIN_*`, env not `packages/shared` by the founder's choice
   2026-11-26) and `readDeployment` refuses a router answer that differs. Awaiting the red team's verify.
0. [x] c5e44f5 **RT-20261124-21** (High): the Solana open's grant is sized from the whole position after
   the open plus a live grant's carried spend, re-read at Sign, refused before any prompt when unread or
   moved (FS-4 ported from Base). No program change.
0. [x] 7a702e5 **RT-20261126-12** (High): the keeper path refuses any collateral withdraw
   (`KeeperCannotWithdraw`). The floor's lower bound was taken back out: see item 21.
0. [x] 6ae2a76 **RT-20261124-27** (High): the program checks and forwards both reserves' farm accounts on every
   klend V2 call; deposit creates the collateral farm's user state itself (a reopen has no obligation for a client
   init); web and keeper send klend's init first in its own transaction. The keeper pays the rent for up to two
   user states per obligation it protects (not recovered). Awaiting the red team's verify.
0. [~ 2026-11-26 builder] **RT-20261124-19** (High, proven 2026-11-26): on Solana the ZEC a keeper buys is left in the owner's
   account under an SPL delegation and collected in a second transaction, so the owner's `transfer_out` takes
   it first. Red team's smallest fix: `keeper_protect` transfers `sold_zec` to a keeper-owned ZEC token account
   checked in the instruction; delete the `approve` and the agent's `collect` (closes RT-20261126-4 too).
   Exploit test: `redteam/RT-20261124-19` @ `426b9d54`, `solana/tests/redteam-collect.spec.ts`. **Take it after
   RT-20261124-27**: same files, and that item is claimed. Money path, plan mode. touches:
   `solana/programs/oilskin`, `solana/tests`, `agent/src/solana`, `solana/idl`.
1. [ ] blocked: founder questions (a)–(e) below. **Base cbZEC wizard** that reads the Morpho market (its LLTV = liquidation loan-to-value, the
   oracle price, available liquidity) and opens through `GuardedMorphoBlueVenue`; the cbZEC form row
   stays off until the founder's `setEnabled`. Money path. touches: `web/lib`, `web/app/new`,
   `web/components/wizard`, `packages/shared` (`zecForms.ts`, `base.ts` marketIds, `chains.ts`),
   `prototype` (parity), one line of `agent/src/services/chain.ts`.
   Parked 2026-11-24 for RT-20261124-6 with no code written; a plan was approved in that session.
   Founder answers (2026-11-24): (a) the registry is the one switch — the lane opens when
   `registry.isEnabled(cbZEC)` reads true, the shared `enabled: false` stays and a `switch: "registry"`
   field marks the row; (b) the open is refused, with a sentence, while the keeper cannot value cbZEC
   (it prices only `collateralFeeds`, `agent/src/services/chain.ts:50` — **no longer true since Next up 2:
   the keeper prices cbZEC by ZEC/USD as a feed-only price, so only the dashboard half of this refusal
   remains**) or the dashboard cannot (its cross-check has no cbZEC price, `web/lib/reads.ts:143`). Confirmed defect to design around: a borrow
   sized at exactly HF 1.25 reverts `EntryHfTooLow` — the venue reads debt rounded up (`_marketDebt`)
   and max borrow rounded down twice, while `web/lib/plan.ts:254` sizes with `toFixed` — so size in
   bigint with the venue's own arithmetic minus 2 wei. Also: read `venueOf` once and require
   `checkEntry` = `clear` on that same venue (null/unguarded refuse); pin the venue's `MORPHO`, market
   id, `REGISTRY`, `LOAN_TOKEN`, `entryGuardOf`, gap 50 bps and a zero `pendingVenue`; pin the market
   params and recompute their keccak (re-read 2026-11-24, block 61,874,329: params unchanged, 736.58
   USDC per cbZEC, 542,910 USDC free, cbZEC `multiplier()` 1e18); read `borrowRateRay(cbZEC)` never
   `(USDC)`; `SettingStep.tsx:49` and grant sizing (`page.tsx:181-198`) crash or block on a cbZEC row
   with no Aave reserve; hide LP cards for cbZEC (hold and spot only in stage 1).
   **Mapped 2026-11-26** (read-only, four readers and a critic, at 8571f62; unclaimed for RT-20261124-19).
   What the code says:
   - Venue maths: `MorphoBlueVenue.sol:188-195, 354-398`. maxBorrow = floor(floor(coll·price/1e36)·lltv/1e18) on
     the market oracle (ZEC, not cbZEC). Debt = toAssetsUp. HF = floor(maxBorrow·1e18/owed), the worst across
     all three markets on the venue. `hf == floor` passes. The 2 wei covers the two roundings only, and only
     with no prior debt in the market.
   - `checkEntry` returns nothing; it reverts. `entryRefusal` lets "unguarded" through (`entryGuard.ts:158`),
     and `readEntryCheck` reads `venueOf` itself (`:120`).
   - No Morpho read in `web/lib`. `IMorphoBlue` is missing from `scripts/verify-abi.mjs`, so ABI regeneration
     is in scope. `MORPHO_BLUE` (`base.ts:214-229`) has no cbZEC id, and its single 0.86 LLTV is wrong for
     the 0.625 market.
   - The 2026-11-24 re-read is only in this item. It goes into `VERIFIED-BASE-FACTS.md` before code (rule 3).
   - Aave-only assumptions:
     - sizing: `plan.ts:254, 471`;
     - the rate and liquidity shown: `wizard.ts:234-254, 302`, `reads.ts:310`;
     - the grant's collateral price, `NaN` → blocks Next: `page.tsx:194`;
     - the collateral fallback to `['cbBTC','WETH']`: `page.tsx:68`;
     - the enabled gates: `page.tsx:57`, `CollateralStep.tsx:55`;
     - copy: `plan.ts:318, 350-364, 402`; `wizard.ts:119, 253`; `ReviewStep.tsx:102`.
   - LP cards are hidden in the web only; the router does not restrict cbZEC LP opens.
   - Item 3 touches the same shared lines and prototype pins (`verify-simple.mjs:99`, `zecForms.test.ts:116-119`,
     `collateral.test.ts:113-128`). Fold it in.
   Founder questions:
   - (a) Answer (b)'s dashboard half keeps the lane shut after `setEnabled`: the dashboard prices only from
     Aave (`reads.ts:1024, 316-323`). Should this item add a direct ZEC/USD read for the dashboard, the
     keeper's feed since `2316a68`, or ship the lane shut until a later item?
   - (b) A price margin. A borrow at the slider's floor reverts on any downward oracle tick before inclusion;
     the feed moves on 0.5 % deviation. Accept the revert (it fails safe), or size under the floor by a stated
     margin, and what margin?
   - (c) Pinning the guarded venue and its guard: new `NEXT_PUBLIC_OILSKIN_*` env pins (the RT-8 precedent),
     or structural checks only (`MORPHO`, `REGISTRY`, `LOAN_TOKEN`, market params against `packages/shared`,
     D21's numbers)?
   - (d) Should a B20 "blocked" verdict or `multiplier() != 1e18` refuse the open? Today both are shown and
     gate nothing (`page.tsx:300, 387-406`).
   - (e) The grant's cbZEC price line: the lower of the Morpho oracle and the Aero pool-implied price?
2. [x] 2316a68 **The Base keeper reads the cbZEC guard as a second price check** (D22, unblocked 2026-11-26): when
   valuing a cbZEC Morpho position it reads `checkEntry`, and when the guard would refuse it tells the owner.
   No new action; never blocks a protective step. touches: `agent/src`, `agent/test`.
3. [x] 60b5fd2 **Stale cbZEC wording** (`base.ts` ~146–156, `collateral.ts` 79–101, `zecForms.ts` ~165,
   `chains.ts`) and the prototype mirror, which pins some of it verbatim; do not flip `enabled`.
   touches: `packages/shared`, `prototype`.
4. [x] 13f7d90 **Scope bridge-out** (reading only, 2026-11-26). What Door 1 is today, and why it cannot
   simply be switched on once Step Z1 is read:
   - **It moves the wrong coin from the wrong place.** It offers only USDC → ZEC and is mounted only
     after the Base dashboard's unwind (`web/app/dashboard/page.tsx:476-482`). But a Base unwind repays
     the loan and returns the *collateral* to the `OilskinAccount`, not USDC to the wallet (that page's
     `ACTION_DONE_BODY.unwind`), and 1Click lists no cbZEC (`ZEC-ROUTES-PARTIAL-2026-11-22.md` §1), so
     from Base the only route out is buying ZEC with USDC. A ZEC holder's exit without a sale is on
     Solana: the close moves Solana ZEC and USDC to the owner's own wallet (`runSolanaClose`,
     `web/lib/solana/execute.ts:171-201`, `transfer_out`), and 1Click quoted 1 Solana ZEC → 0.99968
     native ZEC (§6.2). Nothing is mounted after the Solana close.
   - **Its quote path is the superseded proxy.** The web asks the yield service (`web/lib/exit.ts:72`),
     whose `/v1/exit-quote` is a 501 stub behind the lock (`services/yield/src/server.ts:676-684`). The
     founder's 2026-11-23 choice for bridge-in is browser → 1Click direct, so Oilskin's server never sees
     a holder's addresses together; nothing in Door 1 uses `nearIntents.ts`'s builder or readers.
   - **No send is built.** Nothing reads a deposit address, builds the transfer, or follows the status. On
     the way out the deposit address is a Solana (or Base) address, not a t1/t3, and no real quote in
     that direction has been observed, so its fields (memo, whether the address is a wallet whose token
     account must be created) are unread.
   - **The sender must be the wallet.** 1Click's terms §4.1(h) (§2 of the facts file) require the
     originating end user's own wallet; a Base exit would have to `sweep` to the wallet first and send
     from there, never from the `OilskinAccount`. The Solana close already lands in the wallet.
   The build is item 20.
5. [x] 589c962 **Solana devnet pre-flight**: read `SOLANA-DEPLOY.md` against `solana/` and `agent/src/solana/`,
   fix stale steps, list the public reads to run after the deploy. touches: `docs/SOLANA-DEPLOY.md`.
6. [ ] blocked: the founder's real NEAR Intents transfer and signer source — then a
   `VERIFIED-ZEC-ROUTES-<date>.md` facts file and Door 1's first lock.
7. [x] 9194f1b **Stage 2, step 1: the Aero facts pass** (D23–D25) — `VERIFIED-BASE-FACTS.md` Addendum 26:
   who holds each Aero power (one 3-of-7 Safe, no timelock), the token a claim pays (Aero's AERO
   `0x3f5b…a4Ee`), when a claim reverts, the swap-fee hook, the cbZEC gauge's pace, and 36.56 days of the
   USDC/cbZEC pool's price with time in range at ±2 % to ±50 % (`docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json`).
7b. **Stage 2: the Aero USDC/cbZEC venue** (D19, D23–D25, D36, D37), plan approved 2026-11-26: `SlipstreamLpVenue`
   changed in place to Aero's gauge shape. The close withdraws first and never depends on the claim; a claim
   that reverts is skipped; `claimDeferred` collects what `withdraw` deferred; it stakes only into an activated
   gauge with a non-zero cap; the penalty is read in blocks; the deploy script checks the reward token through
   the LeafVoter → orchestrator → root Voter `TOKEN()` chain. Money path. Three stages:
   - 7b-1. [~ 2026-11-26 builder] contracts, deploy script and ABI seams, with Addendum 27's facts first.
     touches: `contracts/src/venues/SlipstreamLpVenue.sol`, `contracts/src/interfaces/ISlipstream.sol`,
     `contracts/script/Deploy.s.sol`, `contracts/test` (mocks/MockSlipstream, SlipstreamLpVenue, Deploy,
     fork/AeroFork, audit-regressions/DirectVenuePenalty), `docs/VERIFIED-BASE-FACTS.md`; and, shared with item
     9, the generated ABI files (`contracts/abi/oilskin-abi.json`, `web/lib/abi/oilskin.generated.ts`,
     `web/scripts/sync-abi.mjs`, `agent/src/abi/oilskin.ts`): whichever lands second regenerates them.
   - 7b-2. [ ] shared pool entry on Aero (off the menu), the eight Aerodrome engine pools and the old cbZEC entry
     removed, Aero's AERO, presets inside the cap; the yield service's Aero emissions source, σ and calibration
     at the new widths, time in range per preset; prototype parity. touches: `packages/shared`,
     `services/yield`, `prototype`.
   - 7b-3. [ ] web presets with forecast and time in range, the penalty window and claim-may-fail on the review,
     a "collect deferred rewards" action, copy; `RISKS.md` discloses Aero's powers (Addendum 26 §2); the pool
     is switched on only after item 9. touches: `web`, `docs/RISKS.md`.
8. [x] e2b2931 **RT-20261124-22, web half** (Medium): pin each curated engine pool's tick spacing in
   `packages/shared` (read on chain, dated) and have `web/lib/quote.ts` refuse a pool whose RPC answer
   differs. The router half landed in `4bd05dd` (the route is bound to the LP pool for every caller).
   touches: `packages/shared`, `web/lib`, `web/test`.
9. [x] 33c1281 **Keeper unwind can lock on a large leg in a thin pool** (fresh-eyes review of `4bd05dd`,
   Medium): the router now caps a keeper's slippage at 200 bps and the agent quotes at exactly spot,
   so a leg that is a big share of a thin pool (the D19 USDC/cbZEC pool is the likely case) reverts
   `InsufficientOutput` and the whole protective unwind fails. Options: keep a leg that cannot meet its
   floor in the account (as `DustLegKept` does) and repay with the rest; or let the router compute the
   keeper floor from `slot0`. Money path, plan mode. touches: `contracts/src/router`, `agent/src/dispatch`.
10. [~ 2026-11-26 builder] **A health gate on Base keeper unwinds**: `StrategyRouter.unwind` has no health check on the
   keeper path, so a keeper key can close a HEALTHY account's LP (RISKS §10; the residual RT-20261124-6
   leaves is ~8 % of a leg in one block, and ~5 % more per 300 s window a keeper holds the pool off its
   price, RT-20261124-30: 88.7 % of fair after one). Gate the keeper path on the account's recorded
   entry-HF ladder, or bound the sale against a price outside the pool. Money path, plan mode.
   touches: `contracts/src/router`, `agent/src`.
11. [~ 2026-11-26 builder] **Engine pool on another factory** (Low, review of `4bd05dd`): the route binding assumes every
   USDC engine pool is on the SwapRouter's factory (read 2026-11-24); add a deploy-script check and a
   keeper start check that `pool.factory() == SwapRouter.factory()` for every served USDC pool.
   touches: `contracts/script`, `agent/src`.
12. [ ] **Keeper quote for a very cheap token** (Low, review of `4bd05dd`): `agent/src/dispatch/quote.ts`
   stops scaling at the first non-zero `quotedOut`, so rounding can exceed the router's 1 % keeper skew
   and the rung waits forever on `KeeperQuoteOffSpot`; scale until `quotedOut` ≥ 1e6, and cap how long a
   rung may wait on that refusal. touches: `agent/src/dispatch`.
13. [ ] **Keeper re-grant carries token lines the read RPC chose** (found by the RT-20261124-8 sweep):
   `mergeGrantLines` (`web/lib/keeper.ts:279-293`) carries forward `grantTokens` / `tokenBudgetOf`
   answers, any address and any amount, into the grant the owner signs. Keep only `BASE_TOKENS` lines and
   refuse a carried amount above what the fresh sizing would give. Money path. touches: `web/lib`, `web/test`.
14. [ ] **Signed numbers still taken from the read RPC** (RT-20261124-8 sweep; item 8 covers the tick
   spacing only): the open/unwind/claim price band (`poolSqrtPriceX96`, `web/lib/execute.ts:133-137`)
   and the unwind quote's `token0` / `token1` / `decimals` (`web/lib/quote.ts:84-111`) are RPC answers.
   Take the tokens and decimals from `CURATED_POOLS` / `BASE_TOKENS`, and bound the band's centre
   against the Aave oracle the way the quote's cross-check does. Money path. touches: `web/lib`, `web/test`.
15. [ ] **Say why signing is off** (Low): `useDeployment`'s `error` (a pin mismatch, a wrong Permit2) is
   never shown; `SignStep` gives one sentence for both "not configured" and "refused". Show the refusal
   in plain words on `/new` and the dashboard. touches: `web/app`, `web/components/wizard`, `web/lib/hooks.ts`.
16. [ ] **When stage 4 wires the perps wizard**: `encodePerpArrival` (`web/lib/crosschain.ts:153-187`) takes
   its `callback: true` venue and its factory from the caller; both must come from env or `packages/shared`
   pins, never a read, or RT-20261124-8 repeats on HyperEVM. touches: `web/lib`.
17. [x] 182ddc6 approved 2026-11-26 — the builder skill's step-1 grep used `\s`, which
   `git grep -E` does not match, so on 2026-11-24 it listed no open Critical/High while RT-6 and RT-8 were
   open; `[[:space:]]` works. touches: `.claude/skills/builder/SKILL.md`.
18. [ ] **A failed Solana open's retry replays steps that landed** (fresh-eyes review of `c5e44f5`,
   Medium, older than it): `SolanaSignStep` re-enables Sign after a failure and `runSolanaOpen` sends every
   step again, so a grant rejected after the deposit and borrow re-borrows on "try again", and a fresh
   account's retry fails at init with the loan and no grant. Re-read the position after any run, skip steps
   already on chain, and add a grant-only "resize protection" action. Money path. touches: `web/lib/solana`,
   `web/components/solana`, `web/app/solana`.
19. [ ] **Solana review shows the new slice's health, not the account's** (review of `c5e44f5`, Medium):
   on a returning account the borrow step's "at a health factor of …" and `liquidationRisk`'s drop describe
   only this open, while Kamino and `borrow.rs` (`entry_hf_bps`) use the combined obligation. touches:
   `web/lib/solana/plan.ts`, `web/components/solana/wizard`.
20. [ ] **Build bridge-out on the browser-to-1Click route** (scoped by item 4). Money path, plan mode;
   both locks (the facts line and `NEXT_PUBLIC_ZEC_EXIT_ENABLED`) stay shut. Done when:
   (a) `nearIntents.ts` builds and reads an exit quote from Solana ZEC (`ONECLICK_ASSET.zecSolana`) and
   Solana USDC (`nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near`, read 2026-11-23) to
   `zecNative`: recipient a mainnet t1/t3 (`checkZecExitDestination`), `refundTo` the connected wallet
   (never typed, never the program's account), with `readEntryQuote`'s echo and strictness (RT-5); a real
   quote's deposit address must be a 32-byte base58 key that is neither a mint nor the holder's own
   wallet, or it is never shown. Also from USDC on Base
   (`nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near`, read 2026-11-23; the founder kept
   this route 2026-11-26): `refundTo` the connected Base wallet, never the `OilskinAccount`; a real quote's
   deposit address must be a 20-byte hex address that is not the USDC token, the holder's wallet or their
   account, or it is never shown;
   (b) Door 1 asks the yield service for readiness only (`/v1/exit-readiness`, as `/v1/entry-readiness`),
   and `/v1/exit-quote`, `ZecExitQuote` and `fetchExitQuote`'s proxy go, with every reference
   (`ZEC-FORMS-AND-DOORS-2026-09-15.md` §3.1, `SETUP.md:148-163`, `services/yield/test/server.test.ts`,
   `web/test/exit.test.ts`, `web/test/redteam-exit.test.ts`) in the same commit (rule 6);
   (c) the send is one transfer from the wallet for exactly the quote's `amountIn` (an SPL — Solana
   Program Library, Solana's token standard — transfer on Solana; an ERC-20 `transfer` on Base, after the
   account's `sweep` has moved the USDC to the wallet, since 1Click's terms §4.1(h) need the wallet as
   sender), built only after
   a worse real quote is acknowledged again and the address is shown in full, then followed through
   `/v0/status` (a 404 means do not send);
   (d) it is mounted after the Solana close and stays after the Base unwind; on Base the copy says it
   buys ZEC with the USDC (a sale of USDC, not the holder's own coin leaving), before the button;
   (e) tests for each refusal above, and that the closed states send no request; no test or harness ever
   sends `dry: false`;
   (f) `ZEC_EXIT_OPEN_QUESTIONS` gains the out-direction questions: the smallest amount out (only the
   0.00132 ZEC minimum in was measured), a real Solana-origin quote's deposit fields, and how many Solana
   confirmations the bridge waits for, and the same three for a Base-origin quote (Base confirmations).
   The exit reuses the entry's 100 bps allowance and 2 h deadline (D34). touches: `packages/shared`,
   `services/yield`, `web/lib`, `web/components`, `web/app/solana`, `web/app/dashboard`, `web/test`,
   `docs/ZEC-FORMS-AND-DOORS-2026-09-15.md`, `SETUP.md`.
23. [x] not built (D35, 2026-11-26): no devnet variant of the Solana program; the loop's first crossing is
   a few dollars on mainnet-beta after the audit, and devnet is used for the deploy and Squads rehearsal only.

21. [ ] **RT-20261126-13: a lower bound on the registry's entry-HF floor** (1.10 = `MIN_LADDER_ENTRY_HF`).
   Built and taken back out of `7a702e5`: with the bound, the red team's RT-12 test
   (`contracts/test/audit-regressions/RedTeamKeeperWithdrawFloor.t.sol`) fails in its setup, because its first
   step `setEntryHfFloor(1e18 + 1)` reverts `InvalidHfFloor`, and a red-team test may not be edited. Unblocked
   2026-11-26 (red team, record `e65e494`): RT-13 is proven (Low) by `redteam/RT-20261126-13` @ `82bd0867`
   (`contracts/test/redteam/RedTeamFloorLowerBound.t.sol`, which carries the RT-12 regression to the 1.10 floor);
   import it by that sha, and the RT-12 import (`RedTeamKeeperWithdrawFloor.t.sol`) may then be retired, since its
   setup reverting is the attack failing. Then: `CollateralRegistry._setEntryHfFloor`
   `wad < MIN_ENTRY_HF_FLOOR_WAD`, the `testFuzz_maxOfferedLtv…` bound and `test_floorBounds` edge, a pin
   test against shared. Money path. touches: `contracts/src/registry`, `contracts/test`.
22. [ ] **Collateral venues have no keeper-path guard** (Info, review of `7a702e5`): the keeper-withdraw
   refusal lives only in the router. A grant aimed straight at a venue's `withdraw` (which the product never
   issues; `CollateralVenues.t.sol` shows it working) would still land the collateral in the account with no
   floor. Consider refusing `withdraw` from a keeper in `AaveV3Venue` and `MorphoBlueVenue` too. Money path.
   touches: `contracts/src/venues`.
24. [ ] **A registry switch that closes new LP entries** (D26): the registry owner can stop `openLeveragedLp`,
   `openLpOnly` and any other LP entry; closes, unwinds and exits stay open. Disclosed in `RISKS.md` and the
   copy. Money path, plan mode. touches: `contracts/src/router`, `contracts/src/registry`, `contracts/test`,
   `docs/RISKS.md`.
25. [ ] **The keeper's reserve top-up threshold** (D29): the Solana-side reserve is topped up when it falls
   below 1× the repay rung's need. Read `MODEL-RESERVE-2026-09-19.md` §5 item 4 for the threshold before
   choosing one. Money path, plan mode. touches: `agent/src`, `agent/test`.
26. [ ] **Beta scope redraft** (unblocked 2026-11-26 by D36): redraft
   `BETA-SCOPE-2026-09-13.md` against §4 of this file for the founder to sign (answer 19, 2026-11-26).
   touches: `docs/BETA-SCOPE-2026-09-13.md`.
27. [ ] **D35 sweep** (rule 6): the code comments and docs that still name a "devnet ↔ Sepolia run" as the
   loop's gate — `agent/src/solana/{attestation,circleFees,config}.ts`, `web/lib/solana/env.ts:24`,
   `docs/ROADMAP.md` §1 item 4 and §3, `docs/CROSSCHAIN-RUNBOOK-2026-09-13.md` — say the first mainnet
   crossing after the audit instead. Dated records (`BUILD-PLAN`, `PERPS-FEASIBILITY`, `MODEL-RESERVE`, the
   changelog) stay as written. touches: those files.
27. [ ] **The web still quotes an unwind for the four Uniswap v3 entries** (Low, fresh-eyes review of
   `e2b2931`, pre-existing): `curatedPoolByAddress` returns them (pinned 10 / 60), the router's route check
   passes for a Uniswap LP pool, and the Slipstream swap adapter then resolves a *different* pool from
   (tokens, spacing); the minimum output and price band cap the loss at the slippage. No product path opens a
   Uniswap position (`offerablePools` is Aerodrome only). Refuse a non-Slipstream entry in `quoteUnwindSwap`
   (or quote only `dex === "AERODROME"`). Money path. touches: `web/lib/quote.ts`, `web/test`.
29. [ ] **The Solana open and close report a farm init under the next step's number** (Low, review of `6ae2a76`):
   `createFarmStatesFirst` calls `sendStep` with the borrow's or close's index, so the step can show "done" with the
   init's signature, or "declined" when the init lost a race the re-read then forgave. Give the init its own
   status line. touches: `web/lib/solana/execute.ts`, the Solana wizard's step list.
30. [ ] **Kamino farm rewards on a program-owned obligation may be unclaimable** (Low, not verified; review of
   `6ae2a76`): if Kamino Farms makes the obligation's owner (the Account PDA) the reward owner and requires it to sign
   `harvest_reward`, Oilskin has no instruction that does. Lost yield, not principal; no farm is on today. Read the
   Farms harvest rules into VERIFIED-SOLANA-FACTS first (rule 3), then decide. touches: `docs/VERIFIED-SOLANA-FACTS.md`,
   maybe `solana/programs/oilskin`.
28. [x] faa0019 **Detect the connected wallets' ZEC and suggest the route** (founder, 2026-11-26; §4 row 1):
   on `/onboard`, read the connected Solana wallet's balance of the pinned ZEC mint and the connected Base wallet's
   balance of the pinned cbZEC address, in the browser, no signature, nothing sent to Oilskin's servers. A form
   found moves to the top and is preselected (an enabled form before a disabled one); a wallet read as empty
   says so and is listed last, not hidden; native ZEC and exchanges cannot be read and stay a question. Only the
   pinned addresses count, so a look-alike token never suggests a route. Not a money path (reads only).
   touches: `web/lib`, `web/app/onboard`, `web/components`, `web/test`, `web/e2e`.

### Signatures and friction

"Minimal signing" is measured, not asserted. For each of the six actions,
`docs/FLOWS.md` is to record how many wallet signatures the flow takes, counted
from the code, before anyone tries to reduce it. A
change that lowers a count without widening what the keeper or Oilskin can do
is in scope. A change that lowers it by taking custody is not (D16).

## 6 · Still open for the founder

**Asked 2026-11-26, still open.** How the fee in D30 is charged: a facts pass on Hyperliquid's builder
fee from a contract-owned account, and the counsel's read.

**The cbZEC guard's numbers (D18, D20) — approved by the founder 2026-11-23 (D21).** Each is
fixed when the guard is deployed; changing one means a new guard and the registry's timelock. The
readings behind them are `VERIFIED-BASE-FACTS.md` Addenda 17, 21, 22 and 24.

| Number | Proposed | Why | What a different value costs |
|---|---|---|---|
| Oldest ZEC price an entry may use (`maxAge`) | **90,000 s (25 h)** | The feed's published heartbeat is 86,400 s; an hour's margin. A running feed also publishes on every 0.5 % move, so within this age the price is within about 0.5 % of the market; past it, the feed has missed a publication it promised | Shorter (say 6 h) refuses deposits on quiet days: a 4.98 h gap was measured in September. Longer trusts a feed that has stopped |
| How far the cbZEC pool average may sit from ZEC (`maxDeviationBps`) | **300 bps (3 %)** | Over a month in which ZEC ranged from 723 to 1,336 USD, the 30-minute average was at most 118 bps from the feed, and that was lag, not a lost peg. 3 % is about 2.5× the worst reading and still refuses a real depeg beyond 3 % | Tighter refuses deposits whenever ZEC moves fast. Looser lets cbZEC be valued at ZEC's price while it trades up to that far below it |
| Window the pool average is taken over (`twapWindow`) | **1,800 s (30 min)** | Moving a 30-minute average means holding the pool's price for 30 minutes. The pool held 97 minutes of history when read | Shorter is cheaper to manipulate; longer lags more and needs more history. **Pair it with one transaction of yours:** raise the pool's history to 9,000 records so 30 minutes is always available; at 900, heavy trading can shrink the history below 30 minutes and every deposit is refused until it grows back |
| Gap allowed between Morpho's oracle and the guard (`MAX_ORACLE_GAP_BPS`) | **50 bps** | Both read the same Chainlink aggregator, so they agree exactly today. A gap means one feed was repointed | Larger tolerates a repointed feed; zero gives no room for a moment when both proxies are mid-change |
| Wait after Base's sequencer restarts (grace period) | **3,600 s (1 h)** | The figure Chainlink gives in its own documentation for this check (Addendum 22); prices posted just after an outage may be stale | Shorter accepts prices before they catch up; longer keeps deposits shut longer after each outage |

Repaying and withdrawing are never gated by any of these. Also open: whether to ask a Morpho vault
curator to fund a second cbZEC market that uses the guard as its oracle — the only way a liquidation,
not just an entry, would run on the stricter price.

**The rest of the NEAR Intents facts pass.** Dry quotes need no key: fifteen were read on
2026-11-23 (`ZEC-ROUTES-PARTIAL-2026-11-22.md` §6), which give fees and the shapes both ways and the
minimum into Solana. What is left needs the founder. A small real transfer, sent from his own Zcash
wallet, would measure the delay and the deposit-address fields; a deliberately short deposit would
show a refund. What happens to a deposit nobody fills, or one sent late, is also unread. The signer
set needs a source that names it. No partner key for now (D27). Answered 2026-11-26 (D27): the bridge-in keeps its 30-minute minimum
deposit window and 1 % allowance (`nearIntents.ts`) until the real transfer is read, and an issued quote
is not kept in the browser's storage (it holds the holder's Zcash and Solana addresses side by side).

**Bridge-out's shape (Next up item 20, scoped 2026-11-26).** Answered 2026-11-26: Door 1 keeps the
route from USDC on Base as well as Solana ZEC out (on Base it is a purchase of ZEC; 1Click lists no
cbZEC, and its terms need the send to come from the wallet, so the account sweeps first). The exit
reuses the entry's 1 % allowance and two-hour request deadline (D34).

**Where the Solana half of the loop is first run for real (found 2026-11-26, devnet pre-flight; answered the same day, D35: the second and third ways together).** The
program names mainnet-beta's Kamino market, mints and Circle accounts, and devnet has none of the Kamino or
mainnet-USDC ones (`VERIFIED-SOLANA-FACTS.md` Addendum 8), so the devnet ↔ Sepolia run cannot happen on this
build. Three ways, with what each costs:

| Way | What it proves | What it costs |
|---|---|---|
| A devnet build: a second address set (Circle's devnet USDC and the CCTP accounts keyed to it, read first) and an Account that opens without Kamino on devnet | the burn, Circle's attestation and the delivery, on test money | the devnet program differs from the audited one in its constants and in `init_account`; Kamino is never exercised there; a build switch must never reach mainnet |
| No devnet for the loop: the first crossing is a few dollars on mainnet-beta ↔ Base, after the audit | the real path end to end, Kamino included | real money at risk on the first crossing; it waits for the audit |
| Devnet for the deploy and Squads rehearsal only now; decide the loop later | the deploy, the reads, the hand-over and an upgrade through Squads | stage 3 stays undecided |

Next up item 23 waits on this answer.

**The new freeze date.** Set after stage 1 items 1 and 2 are read, because
those two facts passes decide the size of the work. Until then there is no
freeze date, and `ROADMAP.md`'s 2026-12-11 does not apply (D17).

## 7 · Later — outlined now, built after launch

Not started before launch unless the founder moves a row into §4.

- More ZEC forms: wrapped ZEC on Ethereum mainnet, and any other wrapper. Each
  needs a facts pass first (is there a token, who issues it, does a venue lend
  against it); then it is one row in `zecForms.ts`.
- Lending ZEC out to earn the supply rate, without borrowing.
- More pools, more lending venues, a second perpetual venue.
- Automatic re-ranging of LP positions by the keeper (a new grant scope).
- One-signature flows: batched or session-scoped approvals.
- Shielded-asset (ZSA) work, when the Zcash upgrade that carries it has a date.
- Widening the cbBTC/WETH side door; other collateral.
- Tokenized stocks.

## 8 · Rules that keep sessions out of the weeds

1. **Read this file first. Apply §2 before any task.**
2. **One stage at a time**, in §5's order. Work on a later stage needs the
   founder to say so.
3. **Facts before code** (`CLAUDE.md` rule 3). A route, market or pool nobody
   has read is a reading task, not a building task.
4. **No new documents** except a dated facts file, a dated audit record, or a
   design the founder asked for. Update the document that already covers the
   subject. `docs/` held 66 files on 2026-11-22; that is the problem this rule
   addresses.
5. **Time box.** If a task has taken two attempts or one full session without
   reaching green, stop, write five lines on what was tried, and ask.
6. **Non-safety bugs and polish go to `docs/BACKLOG.md`**, not into today.
7. **End every session with five lines**: shipped, counts, blocked on the
   founder, next, and which row of §4 moved.
8. **Model policy** is `CLAUDE.md` rule 10, unchanged.

## 9 · Copy rules that follow from the thesis

- The product's reason for existing is "use your ZEC without selling it". Copy
  may say exactly that. It may **not** say what that means for anyone's taxes:
  whether borrowing, bridging or wrapping is a taxable event depends on the
  person and the country (`CLAUDE.md` rule 4). The founder and counsel decide
  any wording beyond the mechanism.
- Bridging is described by its mechanism: who controls the coin in transit,
  and what is public. `web/lib/copy.ts` `BANNED_WORDS` applies everywhere.

## 10 · How this file relates to the others

| Document | Standing |
|---|---|
| `BUILD-PLAN-2026-09-12.md` | Decisions D1–D13 and the slider rules stay in force, except D3 and the Morpho half of D12 (see D18). Its workstream order is replaced by §5. |
| `ROADMAP.md` | Its dates are replaced by D17 and §6. Its standing rules §4 and model policy §6 stay. |
| `BETA-SCOPE-2026-09-13.md` | Replaced by §4 and §7. |
| `ZEC-FORMS-AND-DOORS-2026-09-15.md` | Still the design for the form registry and the two doors; D16 moves the doors from "described" to "performed in-app". |
| `AERO-MIGRATION-2026-11-22.md`, `PERPS-DESIGN-2026-09-25.md`, `CROSSCHAIN-*` | The designs for stages 2, 4 and 3. |
| `VERIFIED-*-FACTS.md`, `STATUS.md`, `TESTING.md`, `RISKS.md` | Unchanged in role. |

## 11 · Approaches considered for this reorientation

1. **One master plan above the existing documents (chosen).** Short, stable
   name, states the thesis, the test, the MVP and the order; older documents
   keep their detail and are corrected where they disagree. Cheapest to keep
   true, and gives every session one thing to read.
2. **Rewrite `BUILD-PLAN` and `ROADMAP` in place.** Keeps the file count flat,
   but buries the thesis inside two long documents whose history notes already
   make them expensive to read.
3. **Remove cbBTC/WETH and rebuild around ZEC only.** Smallest product, but it
   discards tested code the founder chose to keep as a side door (D14).
