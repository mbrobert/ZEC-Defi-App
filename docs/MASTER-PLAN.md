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
| D26 | **The registry owner gets a switch that closes new LP entries** (founder, 2026-11-26). | Entry only: closing, unwinding and exits are never gated. It is an owner power and is disclosed in `RISKS.md` and the copy. Built 2026-11-29 (Next up 24): one switch for every LP entry, enforced in the router, with a note the site shows (the founder's answers that day). |
| D27 | **Bridge-in keeps its 30-minute minimum deposit window and 1 % allowance; an issued quote is not stored in the browser; no NEAR Intents partner key for now** (founder, 2026-11-26). | The window and allowance are revisited once the founder's real transfer measures the delay. A partner key is a later fee question. |
| D28 | **Perps: one position per account, cross margin** (founder, 2026-11-26; §10 item 2 of `PERPS-DESIGN-2026-09-25.md`). | As built. |
| D29 | **The cross-chain reserve stays at 1× the repay rung's need, plus a keeper top-up threshold** (founder, 2026-11-26; `MODEL-RESERVE-2026-09-19.md` §7). The threshold (founder, 2026-11-29): when the Account's own USDC covers at least 95 % of a rung's need and reaches the bare disarm level, it is all repaid on Solana without the keeper's margin — no crossing, and on rung 2 no ZEC sale — on the record's first attempt; otherwise, and on any retry, today's route (`TOPUP_SKIP_COVER_BPS`, `agent/src/solana/pair.ts`). | Revisited after the first mainnet crossing measures the bridge time. Next up item 25. |
| D30 | **Perps leverage goes up to the venue's own maximum, and Oilskin takes a small fee on it** (founder's direction, 2026-11-26). | Hyperliquid's ZEC maximum read 2026-11-26 from its `meta` endpoint: 10× up to 20,000,000 USD of position, 5× above. This replaces `PERPS-DESIGN-2026-09-25.md` §0 ("not leverage") and §10 item 1's 2× floor, and it reverses "no fees yet" (2026-09-12) for perps. Not settled yet: how a fee is charged from a contract-owned account (Hyperliquid's builder fee is a facts pass), the counsel's read on charging it, and how the keeper's ladder behaves near 10×. The design is redrafted before any perps code changes. |
| D31 | **The keeper may close a whole perp short at the emergency rung** (founder, 2026-11-26; `PERPS-DESIGN-2026-09-25.md` §10 item 3). | Default on; Advanced may set the reduce budget to zero. The twin of the 2026-09-12 rule that the Solana keeper may sell collateral. |
| D32 | **One keeper process holds the Base, Solana and HyperEVM keys, each under its own grant budget; a perp order's budget is charged when the order is sent, filled or not** (founder, 2026-11-26; §10 item 6, `AUDIT-2026-09-26.md`). | The grant copy says an unfilled order still spends budget. |
| D33 | **A perp's margin USDC comes first from the user's Base account by CCTP, and a user may instead fund it from a ZEC loan** (founder, 2026-11-26), replacing §10 item 5's "Kamino-funded in v1.1". | Both are launch scope; the Base-account route is built first. The loan route is a new design section in the perps redraft (D30), since HyperEVM is CCTP domain 19, Standard transfer only. |
| D34 | **The ZEC exit reuses the entry's 1 % allowance and two-hour request deadline** (founder, 2026-11-26). | Next up item 20 has no founder question left. |
| D35 | **The Solana half of the loop is first run on mainnet-beta ↔ Base with a few dollars, after the audit; devnet is used now only for the deploy and Squads rehearsal** (the founder chose "faster to ship and safer", 2026-11-26; §6's second and third ways together). | No devnet build of the program: no second address set and no build switch that could ever reach mainnet, and the first crossing exercises the audited program with Kamino included. Until then the loop is proven by the localnet and Foundry suites only. Next up item 23 is not built. |
| D36 | **The user signs every move of borrowed USDC into the pool; the keeper never deploys it** (founder, 2026-11-26). | A grant names tokens and actions, not a pool or a range, so an automatic deploy would let the keeper choose where a user's money goes. The keeper protects; it does not invest. Settles `SOLANA-ARCHITECTURE.md` §14's open question on an automatic `openLpOnly`. |
| D37 | **The Aero venue keeps the 5,000-tick width cap (presets up to about ±28 %), all eight Aerodrome engine pools and the old direct cbZEC entry leave the menu, and 7b lands in three stages with the new pool off the menu until they and Next up item 9 are done** (founder, 2026-11-26, answering the 7b plan). | The plan is `SlipstreamLpVenue` changed in place to Aero's gauge shape (no second venue, no router change). Widths are chosen from `VERIFIED-BASE-FACTS.md` Addendum 26 §6. |
| D38 | **The Aero preset boxes show the forecast over both one year and 30 days** (founder, 2026-11-27, answering §6). | One year is what a holder who never touches the range faces; 30 days is nearer how long a range lasted in the pool's history. The 30-day figure is a 30-day return, not annualised. `services/yield` serves both per preset (`scripts/aero-mc.py`, `VERIFIED-BASE-FACTS.md` Addendum 29); 7b-3 shows both, each with its horizon named. |
| D39 | **The bridges: an unreadable status never sends, on the bridge-out and the bridge-in; a Solana ZEC → ZEC withdrawal fee above 1 % of the amount is allowed only with the holder's explicit acceptance** (founder, 2026-11-28 and 2026-11-29, answering Next up 87(c) and (d)). | In his words (2026-11-29): "keep 87(c) on the bridge-in; set 87(d) at 1%, but a user should have the ability to withdraw regardless of the fee size, as long as they are willing to pay. ex. its an emergency and they really need to withdraw, theyd be willing to pay more". A fee at or under 1 % of `amountIn` proceeds as before; above it the fee is shown in plain words (amount and %) before the button and Send needs a separate acknowledgement, reset by any new quote. Built under item 87(d). On 2026-11-29 he also answered (a) and (b): the price check uses Kamino's Scope ZEC price with a band measured from honest quotes, as near 0.1 % as they allow; the bridge-out's least deposit window is 10 minutes (the bridge-in keeps 30). |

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
   by Chainlink ZEC/USD and warns a cbZEC owner when the guard would refuse an entry (D22). The Base cbZEC wizard
   landed 2026-11-27 (Next up 1, `b0a2993`): it reads the Morpho market through the pinned venue and sizes in base
   units. Left: closing a cbZEC position on Base (Next up 1b), and the founder's deploy and `setEnabled` switch.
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

**2026-12-07 orchestrator (non-Opus model).** The step-1 red-team grep found no Open or Reopened
Critical/High row. Every remaining unblocked item is a money path — 7b-3, 156, 157, 158, 76, 78,
85, 117 and 97 (159 already says "use a stronger model") — so none was built on this non-Opus
session. 7b-3, 156, 157 and 158 are marked below; the plans are in the 2026-12-07 session report.
The rest need an Opus 5.5 `/effort high` session before any code.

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
0. [x] 3120924 **RT-20261124-19** (High, proven 2026-11-26; closes RT-20261126-4 too; awaiting the red team's verify): on Solana the ZEC a keeper buys is left in the owner's
   account under an SPL delegation and collected in a second transaction, so the owner's `transfer_out` takes
   it first. Red team's smallest fix: `keeper_protect` transfers `sold_zec` to a keeper-owned ZEC token account
   checked in the instruction; delete the `approve` and the agent's `collect` (closes RT-20261126-4 too).
   Exploit test: `redteam/RT-20261124-19` @ `426b9d54`, `solana/tests/redteam-collect.spec.ts`. **Take it after
   RT-20261124-27**: same files, and that item is claimed. Money path, plan mode. touches:
   `solana/programs/oilskin`, `solana/tests`, `agent/src/solana`, `solana/idl`.
0. [x] 125d82b **RT-20261126-32** (High) with **RT-20261127-10** (Low, the same crash on the perps
   keeper): a SENT burn with no bridge must not write a Base hash into a Solana record, and one record's
   `recordResult` failure must not stop a keeper's tick. Money path. touches: `agent/src/solana`,
   `agent/src/perps`, `agent/test`.
0. [x] 46dae23 **A permanent "no Base account" confirm refusal abandons an open crossing** (found beside RT-20261126-32):
   `KeeperBaseBurner.confirm` refuses permanently, and the Solana resume path's `permanent:` branch then ABANDONS the
   record with the burned USDC undelivered and one escalation. Keep the crossing open, or route it to the by-hand
   delivery runbook loudly. Money path. touches: `agent/src/solana`, `agent/test`.
0. [x] 8a55ba1 **Raw fs errors from the store's persist (rename / readFile) are not marked fatal** (found beside
   RT-20261126-32): `isFatalStoreError` covers only the store's own error classes. touches: `agent/src/store`, `agent/test`.
0. [x] 3d92da8 **Perps keeper: two send-tracking races left after the cap fixes** (fresh-eyes review of 31d5473, both older
   than it, and the resume-path cap has them as well). (1) A broadcast from an EARLIER attempt that timed out and is
   not yet visible at the node reads as "never reached the node" to the replay guard, so a later attempt that fails
   before sending can let the record be abandoned before that nonce lands. (2) A dispatch abandoned on its deadline
   keeps running on the tick's signal and can still persist a nonce and broadcast after a later attempt ABANDONED the
   record (`persistBeforeSend` does not check the record's status). Money path. touches: `agent/src/perps`, `agent/test`.
1. [x] b0a2993 **Base cbZEC wizard** that reads the Morpho market (its LLTV = liquidation loan-to-value, the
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
   **Founder answers (2026-11-27), which unblock the item:**
   - (a) This item adds the dashboard's own Chainlink ZEC/USD read (the feed the keeper uses since `2316a68`), so
     the lane opens after the founder's `setEnabled`.
   - (b) Size the borrow 0.5 % under the floor, one feed-deviation step (`VERIFIED-BASE-FACTS`), on top of the
     venue's own bigint arithmetic, so a normal tick does not revert `EntryHfTooLow`.
   - (c) Pin the guarded venue and its Chainlink guard as new `NEXT_PUBLIC_OILSKIN_*` env pins (the RT-20261124-8
     precedent); refuse any read that differs.
   - (d) A B20 "blocked" verdict, or `multiplier() != 1e18`, refuses the open with a plain sentence before anything
     is signed.
   - (e) The grant's cbZEC price line is the lower of the Morpho market oracle and the Aero USDC/cbZEC pool-implied
     price.
   **Founder answers (2026-11-27, second set):**
   - (e') The pool-implied price is the pool's LIVE (spot) price. The founder chose it knowing that a one-block
     push can widen the cbZEC allowance a user signs; the 30-minute average was offered and declined.
   - (f) A mismatch in the cbZEC venue or guard pin closes only the cbZEC lane. A mismatch in an immutable view
     (`MORPHO`, `REGISTRY`, `LOAN_TOKEN`) still refuses every write, as the RT-20261124-8 pins do.
   - (g) A B20 probe with no verdict for this wallet (no wallet yet, or no answer) refuses the cbZEC open (fail closed).
   - (h) Closing a cbZEC position (the dashboard's unwind plan and its price cross-check still assume Aave) is the
     NEXT item, and it must land before the founder runs `setEnabled(cbZEC)`.
   - Facts for this item: `VERIFIED-BASE-FACTS` Addendum 30 (block 63,099,130). The guard's 50 bps gap is D21's.
   **Done 2026-11-27** in five commits:
   - `a7f8bf4`: the shared market pins, LLTV per market, the registry-switch row.
   - `d59ecfa`, `a7f84df`: the Morpho and guard ABIs and the two cbZEC env pins.
   - `1cabcc9`: the pinned lane read and the dashboard's ZEC/USD price.
   - `b0a2993`: the base-unit sizing and every gate above, re-checked in `runOpen` before any prompt.

   The review's findings and fixes are in `b0a2993`'s message. One is a question for the founder (§6, the 0.5 %
   margin). Not covered here: the router still lets a crafted call open an LP with cbZEC (the web refuses it), and
   the dashboard's unwind of a cbZEC position is 1b.
1b. [x] 3b2b89c **Close a cbZEC position on Base** — the dashboard's unwind plan (`plan.ts`
   `buildUnwindPlan`, "repays your Aave loan") and its price cross-check ("Aave has no price for cbZEC") assume Aave.
   This item MUST land before the founder runs `setEnabled(cbZEC)` (founder, 2026-11-27). Money path. touches:
   `web/lib`, `web/app/dashboard`, `web/test`.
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
   - 7b-1. [x] 7b302e7 + 141244c contracts, deploy script and ABI seams, with Addendum 27's facts first (7f6484f).
     Live on Aero's fork 3/3. The fresh-eyes review's F1 (Aero's `depositFor` lets a stranger stake FOR an
     account, which would have padded `positionsOf` past its cap) is fixed in the venue's own staked record;
     F5 (the pool's token pair) is in the deploy guard. `AeroFork.t.sol` runs in the CI `fork` job since
     2026-11-27 (the founder's approval).
     touches: `contracts/src/venues/SlipstreamLpVenue.sol`, `contracts/src/interfaces/ISlipstream.sol`,
     `contracts/script/Deploy.s.sol`, `contracts/test` (mocks/MockSlipstream, SlipstreamLpVenue, Deploy,
     fork/AeroFork, audit-regressions/DirectVenuePenalty), `docs/VERIFIED-BASE-FACTS.md`; and, shared with item
     9, the generated ABI files (`contracts/abi/oilskin-abi.json`, `web/lib/abi/oilskin.generated.ts`,
     `web/scripts/sync-abi.mjs`, `agent/src/abi/oilskin.ts`): whichever lands second regenerates them.
   - 7b-2. [x] c3b400d + 79fcb8d + f91a845 shared pool entry on Aero (off the menu), Aero's AERO, presets inside the cap; the yield
     service's Aero emissions source, σ and calibration at the new widths, time in range per preset; prototype
     parity. **Founder, 2026-11-27: the eight Aerodrome engine pools and the old cbZEC entry leave in 7b-3**, in the
     commit that switches the Aero pool on, so the LP menu goes from eight pools to one in one step and is never
     empty (removing them here would have emptied it and pulled web, agent and prototype rewrites into 7b-2).
     First slice landed: the `aero-xyz-usdc-cbzec` entry (`offMenu`), `AERO_DEX`, `AERO_RANGE_PRESETS`, each
     preset's time in range (`VERIFIED-BASE-FACTS.md` Addendum 29, `services/yield/samples/aero-time-in-range.json`).
     Second slice landed: `services/yield/src/sources/aeroGauge.ts` (the pace between two of its own
     `projectedCumulativeRewardShare` readings, min'd with `emissionCap`, less the referral share; AERO and cbZEC from
     30-minute means of Aero's AERO/USDC pool and the pool itself), and `/v1/pools` serving the reading and, per
     preset, the gross in-range APR and the time in range, still ungated (Addendum 29's second table).
     Third slice landed: σ = 1.29 from the pool's hourly series and the static-range Monte-Carlo calibration at the
     four widths (`scripts/aero-mc.py` on the engine simulator's core, moved to `lpsim_core.py` unchanged);
     `/v1/pools` serves each preset's one-year LP forecast on both forms (Addendum 29's third table). The horizon
     is a founder question (§6, 2026-11-27). Moved to 7b-3, where the wizard needs them: the pool's `/v1/forecast`
     cells (borrow cost, collateral, entry HF) and prototype parity for the Aero pool. touches: `packages/shared`,
     `services/yield`, `prototype`.
   - 7b-3. [ ] blocked: needs an Opus 5.5 `/effort high` session (model; the plan itself was approved 2026-11-26) — 2026-12-07 orchestrator ran non-Opus, so no code was written. web presets with the forecast over one year and over 30 days (D38) and the time in range, the penalty window and claim-may-fail on the review,
     a "collect deferred rewards" action, copy; `RISKS.md` discloses Aero's powers (Addendum 26 §2); the pool
     is switched on (drop `offMenu`) only after item 9, and in the same commit the eight Aerodrome engine pools,
     the old `aero-cbzec-usdc` entry and the `AERODROME` constant leave, `BASE_TOKENS.AERO` becomes Aero's AERO
     (`AERO_DEX.rewardToken`), and the web tests, e2e flow, demo snapshots, the agent's swap-factory check
     (`agent/src/services/swapFactory.ts`) and both prototypes' pool lists move with them (rule 6). touches:
     `web`, `docs/RISKS.md`, `packages/shared`, `agent/src/services`, `prototype`, `services/yield/samples`. Also from
     7b-2: the Aero pool's `/v1/forecast` cells (borrow cost, collateral, entry HF) and its prototype parity, at the
     two horizons of D38 (one year and 30 days, each named beside its number): `services/yield/src`.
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
10. [x] 33a8711 **A health gate on Base keeper unwinds**: `StrategyRouter.unwind` has no health check on the
   keeper path, so a keeper key can close a HEALTHY account's LP (RISKS §10; the residual RT-20261124-6
   leaves is ~8 % of a leg in one block, and ~5 % more per 300 s window a keeper holds the pool off its
   price, RT-20261124-30: 88.7 % of fair after one). Gate the keeper path on the account's recorded
   entry-HF ladder, or bound the sale against a price outside the pool. Money path, plan mode.
   touches: `contracts/src/router`, `agent/src`.
   **Done 2026-11-27 (`33a8711`, founder's decisions that day):** the keeper's LP close is refused under the repay
   rung's DISARM of the recorded ladder (the fixed 1.25 ladder with no record; a venue HF of 0 or a dust venue is
   unreadable); a keeper `closeLpAndBurn` is refused while the account owes on Base (`KeeperBurnWithBaseDebt`);
   a venue-optimistic oracle hold is told to the owner at once. The residual (below the disarm a stolen key may close
   the WHOLE LP at about 88.7 % of fair) is in RISKS §10; the cap is item 78. RT-20261124-30 to be Accepted with it.
11. [x] 6fa248c **Engine pool on another factory** (Low, review of `4bd05dd`): the route binding assumes every
   USDC engine pool is on the SwapRouter's factory (read 2026-11-24); add a deploy-script check and a
   keeper start check that `pool.factory() == SwapRouter.factory()` for every served USDC pool.
   touches: `contracts/script`, `agent/src`.
12. [x] a0516f4 (cap 120 s, founder 2026-11-27) **Keeper quote for a very cheap token** (Low, review of `4bd05dd`): `agent/src/dispatch/quote.ts`
   stops scaling at the first non-zero `quotedOut`, so rounding can exceed the router's 1 % keeper skew
   and the rung waits forever on `KeeperQuoteOffSpot`; scale until `quotedOut` ≥ 1e6, and cap how long a
   rung may wait on that refusal. touches: `agent/src/dispatch`.
13. [x] 7b1ff61 **Keeper re-grant carries token lines the read RPC chose** (found by the RT-20261124-8 sweep):
   `mergeGrantLines` (`web/lib/keeper.ts:279-293`) carries forward `grantTokens` / `tokenBudgetOf`
   answers, any address and any amount, into the grant the owner signs. Keep only `BASE_TOKENS` lines and
   refuse a carried amount above what the fresh sizing would give. Money path. touches: `web/lib`, `web/test`.
14. [x] 7cd979a **Signed numbers still taken from the read RPC** (RT-20261124-8 sweep; item 8 covers the tick
   spacing only): the open/unwind/claim price band (`poolSqrtPriceX96`, `web/lib/execute.ts:133-137`)
   and the unwind quote's `token0` / `token1` / `decimals` (`web/lib/quote.ts:84-111`) are RPC answers.
   Take the tokens and decimals from `CURATED_POOLS` / `BASE_TOKENS`, and bound the band's centre
   against the Aave oracle the way the quote's cross-check does. Money path. touches: `web/lib`, `web/test`.
15. [x] 6424b86 **Say why signing is off** (Low): `useDeployment`'s `error` (a pin mismatch, a wrong Permit2) is
   never shown; `SignStep` gives one sentence for both "not configured" and "refused". Show the refusal
   in plain words on `/new` and the dashboard. touches: `web/app`, `web/components/wizard`, `web/lib/hooks.ts`.
16. [ ] blocked: until stage 4 wires the perps wizard (no HyperEVM venue is deployed or pinned to source; builder, 2026-11-29) — **When stage 4 wires the perps wizard**: `encodePerpArrival` (`web/lib/crosschain.ts:153-187`) takes
   its `callback: true` venue and its factory from the caller; both must come from env or `packages/shared`
   pins, never a read, or RT-20261124-8 repeats on HyperEVM. touches: `web/lib`.
17. [x] 182ddc6 approved 2026-11-26 — the builder skill's step-1 grep used `\s`, which
   `git grep -E` does not match, so on 2026-11-24 it listed no open Critical/High while RT-6 and RT-8 were
   open; `[[:space:]]` works. touches: `.claude/skills/builder/SKILL.md`.
18. [x] 425efe3 **A failed Solana open's retry replays steps that landed** (fresh-eyes review of `c5e44f5`,
   Medium, older than it): `SolanaSignStep` re-enables Sign after a failure and `runSolanaOpen` sends every
   step again, so a grant rejected after the deposit and borrow re-borrows on "try again", and a fresh
   account's retry fails at init with the loan and no grant. Re-read the position after any run, skip steps
   already on chain, and add a grant-only "resize protection" action. Money path. touches: `web/lib/solana`,
   `web/components/solana`, `web/app/solana`.
18b. [x] 9d827bb **Resize protection: let the owner choose "no selling"** (second fresh-eyes review of `425efe3`, Low): the
   dashboard's grant-only action keeps an earlier no-selling grant's choice, but an owner whose Advanced-mode "no sell"
   open never landed its grant (no record) is offered a grant that lets the keeper sell — stated in the sentence, with
   no way to choose. Add the Advanced-mode sell choice beside the button. touches: `web/app/solana/page.tsx`,
   `web/components/solana`.
19. [x] afca338 **Solana review shows the new slice's health, not the account's** (review of `c5e44f5`, Medium):
   on a returning account the borrow step's "at a health factor of …" and `liquidationRisk`'s drop describe
   only this open, while Kamino and `borrow.rs` (`entry_hf_bps`) use the combined obligation. touches:
   `web/lib/solana/plan.ts`, `web/components/solana/wizard`.
20. [x] 6ce746c **Build bridge-out on the browser-to-1Click route** (scoped by item 4). Money path, plan mode;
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

21. [x] 87bb1b2 **RT-20261126-13: a lower bound on the registry's entry-HF floor** (1.10 = `MIN_LADDER_ENTRY_HF`).
   Built and taken back out of `7a702e5`: with the bound, the red team's RT-12 test
   (`contracts/test/audit-regressions/RedTeamKeeperWithdrawFloor.t.sol`) fails in its setup, because its first
   step `setEntryHfFloor(1e18 + 1)` reverts `InvalidHfFloor`, and a red-team test may not be edited. Unblocked
   2026-11-26 (red team, record `e65e494`): RT-13 is proven (Low) by `redteam/RT-20261126-13` @ `82bd0867`
   (`contracts/test/redteam/RedTeamFloorLowerBound.t.sol`, which carries the RT-12 regression to the 1.10 floor);
   import it by that sha, and the RT-12 import (`RedTeamKeeperWithdrawFloor.t.sol`) may then be retired, since its
   setup reverting is the attack failing. Then: `CollateralRegistry._setEntryHfFloor`
   `wad < MIN_ENTRY_HF_FLOOR_WAD`, the `testFuzz_maxOfferedLtv…` bound and `test_floorBounds` edge, a pin
   test against shared. Money path. touches: `contracts/src/registry`, `contracts/test`.
22. [x] afbc3bb **Collateral venues have no keeper-path guard** (Info, review of `7a702e5`): the keeper-withdraw
   refusal lives only in the router. A grant aimed straight at a venue's `withdraw` (which the product never
   issues; `CollateralVenues.t.sol` shows it working) would still land the collateral in the account with no
   floor. Consider refusing `withdraw` from a keeper in `AaveV3Venue` and `MorphoBlueVenue` too. Money path.
   touches: `contracts/src/venues`.
98. [x] dcff6dc **A test of the router's keeper-withdraw backstop** (fresh-eyes review of `afbc3bb`, Low): since item 22 the
   venues refuse a keeper withdraw first, so `StrategyRouter.unwind`'s own `KeeperCannotWithdraw` (`:512`) is no longer
   reached by any test; deleting it would leave every suite green. Keep it (a venue the registry later points at may
   lack the check) and prove it with a mock `ICollateralVenue` that has no keeper check, registered through the
   registry's timelock. Also from that review (Info): an owner-signed PLAIN grant on Aave `Pool.withdraw` or Morpho
   `withdrawCollateral` is neither decoded nor budgeted (`OilskinAccount._decodeTokenOp`) and may name any recipient;
   the web never issues one — say so in the grant copy or an audit record. Money path. touches: `contracts/test`.
99. [x] 7bb2ff1 **Two facts errors under item 89** (Low, red team 2026-11-29): Addendum 31's
   block date (63,191,981 is 2026-11-28 01:19:31 UTC) and Addendum 32's 149 s sentence (name the entry it takes, and
   that it is the minimum over every entry). Docs only. touches: `docs/VERIFIED-BASE-FACTS.md`.
100. [x] 7a31e63, 2f609e9, 4d767b4 **RT-20261129-1: a keeper may still borrow, and re-record its own ladder** (Low, red team 2026-11-29; proof
   `redteam/RT-20261129-1` @ 659e37e): refuse `borrow` / `borrowAgainst` / `supply` on the keeper path in the venues,
   refuse the router's opens on the keeper path, and record `entryHfWad` in `_supplyAndBorrow` only off it. Money
   path (contracts, ABI): plan first. touches: `contracts/src/venues`, `contracts/src/router`, `contracts/test`, ABI.
101. [x] 8669139 **RT-20261128-61 and -62: the bridge-out's Base maybe-sent latch, and the bridge-in prompt's round-two rules** (Suspected ×2, red team 2026-11-28, filed by the other second session in `4085bc9`):
   -61, a Base exit transfer whose wallet call threw after broadcasting releases Send; -62, the bridge-in's "send exactly…"
   prompt shows before any readable status, forgets a seen transfer, and stays until the deadline itself. The red
   team fixes them (logic lifted into `web/lib`, proved there); money path, plan first. touches: `web/lib/exit.ts`,
   `web/lib/entry.ts`, `web/components/ZecExitStep.tsx`, `web/components/ZecBridgeIn.tsx`, `web/test`.
24. [x] 3874d14 **A registry switch that closes new LP entries** (D26): the registry owner can stop `openLeveragedLp`,
   `openLpOnly` and any other LP entry; closes, unwinds and exits stay open. Disclosed in `RISKS.md` and the
   copy. Money path, plan mode. touches: `contracts/src/router`, `contracts/src/registry`, `contracts/test`,
   `docs/RISKS.md`.
25. [x] 25458aa **The keeper's reserve top-up threshold** (D29): the Solana-side reserve is topped up when it falls
   below 1× the repay rung's need. Read `MODEL-RESERVE-2026-09-19.md` §5 item 4 for the threshold before
   choosing one. Money path, plan mode. touches: `agent/src`, `agent/test`.
26. [x] 8ca6c72 (drafted; the founder's signature is his) **Beta scope redraft** (unblocked 2026-11-26 by D36): redraft
   `BETA-SCOPE-2026-09-13.md` against §4 of this file for the founder to sign (answer 19, 2026-11-26).
   touches: `docs/BETA-SCOPE-2026-09-13.md`.
27. [x] adc9c6c **D35 sweep** (rule 6): the code comments and docs that still name a "devnet ↔ Sepolia run" as the
   loop's gate — `agent/src/solana/{attestation,circleFees,config}.ts`, `web/lib/solana/env.ts:24`,
   `docs/ROADMAP.md` §1 item 4 and §3, `docs/CROSSCHAIN-RUNBOOK-2026-09-13.md` — say the first mainnet
   crossing after the audit instead. Dated records (`BUILD-PLAN`, `PERPS-FEASIBILITY`, `MODEL-RESERVE`, the
   changelog) stay as written. touches: those files.
27. [x] b21aaf9 **The web still quotes an unwind for the four Uniswap v3 entries** (Low, fresh-eyes review of
   `e2b2931`, pre-existing): `curatedPoolByAddress` returns them (pinned 10 / 60), the router's route check
   passes for a Uniswap LP pool, and the Slipstream swap adapter then resolves a *different* pool from
   (tokens, spacing); the minimum output and price band cap the loss at the slippage. No product path opens a
   Uniswap position (`offerablePools` is Aerodrome only). Refuse a non-Slipstream entry in `quoteUnwindSwap`
   (or quote only `dex === "AERODROME"`). Money path. touches: `web/lib/quote.ts`, `web/test`.
102. [x] a3f94ad **The router accepts a Uniswap engine pool at open** (fresh-eyes review of `b21aaf9`, Low, latent): `enginePools()`
   still lists the four Uniswap v3 entries and the router does not refuse their `poolId` at open, while since `b21aaf9`
   the web builds no unwind swap for them — such a position (none can be opened from the web today) would have no
   swap close, and the dashboard offers a "Quote again" that cannot work. Refuse non-Aerodrome engine pools at open
   (router or registry), and hide the retry for this refusal. Money path, plan first. touches: `contracts/src/router`,
   `web/app/dashboard`.
116. [x] ebc0736 **The engine venue's gate: the exact pool, not only its factory** (review of `a3f94ad`, Low): `open` trusts the
   pool's own `factory()`; an engine entry whose contract claims the Slipstream CLFactory without being the pool that
   factory maps to (tokens, spacing) passes, and its legs would have no swap close. Require
   `ICLFactory(SWAP_FACTORY).getPool(t0, t1, pool.tickSpacing()) == pool` (`getPool` is verified, VERIFIED-BASE-FACTS),
   failing closed. Needs a mock factory behind every mock pool and a factory contract on the Sepolia deploy (today a
   code-less constant). The engine admin listing a fake pool is the residual RISKS §12 states. Money path, plan first.
   touches: `contracts/src/venues/SnuggleLpVenue.sol`, `contracts/test`, `contracts/script/DeploySepolia.s.sol`.
29. [x] 924dfc0 **The Solana open and close report a farm init under the next step's number** (Low, review of `6ae2a76`):
   `createFarmStatesFirst` calls `sendStep` with the borrow's or close's index, so the step can show "done" with the
   init's signature, or "declined" when the init lost a race the re-read then forgave. Give the init its own
   status line. touches: `web/lib/solana/execute.ts`, the Solana wizard's step list.
30. [x] 3a69dfa (read: unclaimable on a non-permissionless farm; queued as 103) **Kamino farm rewards on a program-owned obligation may be unclaimable** (Low, not verified; review of
   `6ae2a76`): if Kamino Farms makes the obligation's owner (the Account PDA) the reward owner and requires it to sign
   `harvest_reward`, Oilskin has no instruction that does. Lost yield, not principal; no farm is on today. Read the
   Farms harvest rules into VERIFIED-SOLANA-FACTS first (rule 3), then decide. touches: `docs/VERIFIED-SOLANA-FACTS.md`,
   maybe `solana/programs/oilskin`.
   **Queued 2026-11-27 from the red-team records** (builder SKILL §4.1; the red team found 21 open Mediums and 16
   open Lows with no item). Order is the red team's, by prize: P1, an outsider switching protection off; P2, the ZEC
   launch paths; P3, keeper reliability; P4, the cross-chain loop; P5, web; then the Lows. Each item names its proof
   branch by the sha the row records; import it only by that sha (builder SKILL §3). RT-20261126-4 is closed by the
   RT-20261124-19 fix (item 0) and RT-20261126-13 is item 21, so neither is repeated here.
103. [ ] blocked: until a farm is switched on for a ZCASH reserve (the keeper says so), or the founder chooses to build
   ahead. **An owner-signed harvest for Kamino farm rewards** (`VERIFIED-SOLANA-FACTS.md` Addendum 11): on a farm
   whose harvesting is not permissionless only the Account PDA may pay `harvest_reward`, so add a
   `harvest_farm_reward` instruction that CPIs it with the Account's seeds, paying into the Account's reward-mint
   ATA for `transfer_out` (and Token-2022 support in `transfer_out` if the reward mint is one). Founder question:
   build it before the audit (more audited scope for yield that does not exist yet) or only when a farm appears.
   Money path, plan mode. touches: `solana/programs/oilskin`, `solana/tests`, `web/lib/solana`.
104. [x] ec7af65 + c049e78 **RT-20261128-2 reopened: the Solana `borrow` takes the most debt the owner expects after it** (Medium; bypass `redteam/RT-20261128-2-bypass` @ e9231b6 — the page's RPC chooses the block height the hold ends at). `borrow(amount_usdc, max_debt_after_usdc)` refuses `DebtAboveExpected` when the refreshed debt exceeds it; the web passes the debt read at signing + the borrow + 0.1 % (floor 1 USDC), the founder's slack (2026-11-29). A duplicate borrow then fails on chain whatever the RPC says. Money path (program, IDL, web); plan approved 2026-11-29. touches: `solana/programs/oilskin`, `solana/idl`, `solana/tests`, `web/lib/solana`, `web/test`.
105. [x] 4bf10ac (the pins; the screen half is item 109) **The LP-entry switch's exit pins, the rest** (item 24 review, 2026-11-29): `LpEntrySwitch.t.sol` pins a
   borrow-only open, the owner's `unwind`, `closeLpAndBurn`, `sweep` and a keeper `unwind` while closed; add `burnToPerp`
   and a keeper `closeLpAndBurn` (both ungated by construction: `_requireLpEntryOpen` has two call sites). And when
   stage 3 wires the loop's Base arrival to a screen, it re-reads `readLpEntries` at sign time and offers
   `encodeLoopDeliveryOnly` while closed. Low. touches: `contracts/test`, (later) the loop screen.
109. [ ] blocked: until stage 3 wires the loop's Base arrival to a screen. **The loop screen re-reads the LP-entry switch at
   sign time** (item 24 review, the half of item 105 the pins could not do): re-read `readLpEntries` when the owner signs
   and, while new LP entries are closed, offer `encodeLoopDeliveryOnly` (the USDC lands, no pool entry) instead of an
   open the router will refuse. touches: the loop screen (`web/app`, `web/components`), `web/test`.
31. [x] 4756149 **A cent of donated Aave collateral switches an account's protection off** (RT-20261124-9, Medium, red team
   2026-11-24; proof: local `redteam/RT-20261124-9` @ `8a5ea75e`): anyone can supply dust of an Aave reserve the
   keeper does not track (loan-to-value above 0, not isolated, under its supply cap) on the victim's behalf.
   `agent/src/engine/valuation.ts:337-346` then fails closed with `G3 UNTRACKED_COLLATERAL`, and the combine in
   `agent/src/engine/venueValuation.ts:309-313` (the audit's `:300-304`, moved by `2316a68`) makes the whole
   account UNKNOWN, Morpho-only accounts included (a cent is enough there; an Aave account needs more than the
   1 % tolerance). No rung fires until liquidation, and the owner is told "untracked collateral" in words that
   blame them. Smallest fix: when the pool sees MORE collateral than the keeper values, count the untracked part
   as worth zero, since the HF (health factor) from tracked collateral alone is a safe lower bound (accept
   `hfLocal <= poolHF × (1 + tolerance)`), and flag it instead of switching protection off; the other direction
   stays a fault. This reverses audit C-MED-5's fail-closed rule (`valuation.ts:115-121`,
   `agent/src/monitors/healthMonitor.ts:680-684`). Checker's note, not the red team's: make sure the weighted-LT
   (liquidation threshold) check just below (`valuation.ts:348-353`) does not trip on the same donation. Not
   proven by the test: that Base's Aave v3 turns a third party's first supply on as collateral; read the
   candidate reserves' configuration into `VERIFIED-BASE-FACTS.md` first (rule 3). Money path, plan mode.
   touches: `agent/src/engine`, `agent/src/monitors`, `agent/src/notify`, `agent/test`, `docs/VERIFIED-BASE-FACTS.md`.
106. [x] 3250c8b **Name the untracked reserve before counting it as zero** (fresh-eyes review of `4756149`, two Medium residuals of
   RT-20261124-9's fix): since `4756149` any gap where the pool sees more collateral than the keeper values is counted as
   worth zero, so a real keeper fault — a lagging node's 0 read of a tracked reserve, a reserve missing from the tracked
   list, a low LT read — passes as "untracked" instead of failing closed (it errs toward acting early; the router's
   `KeeperAccountHealthy` gate holds LP closes), and any donation switches the weighted-LT check off. Fix: read
   `Pool.getUserConfiguration` and `getReservesList`, accept the gap only when a collateral-enabled reserve OUTSIDE
   the tracked list is set, and compare LT against the pool's blend including it; pin every read to the snapshot's
   `blockNumber` (`services/chain.ts` takes it and never passes it). Also: when a gate hold's account carries
   untracked collateral, say so in the hold's escalation. The mock chain needs the user configuration (the red team's
   donation test must keep passing). Money path, plan mode. touches: `agent/src/services`, `agent/src/engine`,
   `agent/src/monitors`, `agent/test`.
32. [x] 8124add **Dust LP positions minted to an account block the emergency unwind** (RT-20261124-23, Medium, red team
   2026-11-24; proof: local `redteam/RT-20261124-23` @ `52fc3ff1`): anyone can mint up to 512 dust Slipstream LP
   (liquidity provision) positions in the victim's pool to the victim's account (the position manager's `mint`
   takes any recipient). `positionsOf` lists them (`contracts/src/venues/SlipstreamLpVenue.sol:354-382`), the
   last resort takes every id (`agent/src/dispatch/policy.ts:221-228`), and every id of one pool goes into ONE
   call (`:404-460`; `planBurn` `:326-366`; both files unchanged since the proof): 513 ids in one emergency
   transaction, past any per-transaction gas cap, so the last-resort rung can never be sent and the position is
   liquidated. Smallest fix, in the keeper planner: leave out ids whose value probe returned 0 when any id has a
   positive value; split each pool's ids into calls of at most K ids (the red team's example is 32), most
   valuable first, so the real position closes in the first transaction; probe the ids the account minted
   itself (its `LpMinted` events) before the unstaked window (the probe budget `maxValueProbes` is 24 by
   default, `keeperDispatcher.ts:1257`). The refuters' limits stand: a single-position account that is not
   short closes the real id alone on repay and derisk, so the loss needs a jump to the emergency rung, several
   positions or the short branch. Which gas cap binds on Base (EIP-7825, the RPC (remote procedure call) node's
   `eth_call` cap, the block) is not pinned in this repo: read it into `VERIFIED-BASE-FACTS.md` before choosing
   K (rule 3). Money path, plan mode. touches: `agent/src/dispatch`, `agent/test`, `docs/VERIFIED-BASE-FACTS.md`.
   Built as K = 18, tightened to 15 on 2026-11-30 when CI measured the close at 542,478 gas (Addendum 33: Base's 2^24
   per transaction since Azul, 442,988 gas per staked Aero close measured locally
   on a fork), the account's own staked ids first, ids probed at 0 ranked last and never dropped. Not built: reading
   the account's `LpMinted` events to probe its UNSTAKED ids first (an unbounded log scan; an unstaked own position
   is item 73's gap) — items 107 and 108 carry what the review left.
107. [x] 96fe191 **A capped close must not spend a refire** (review of `8124add`, F2's second half, Medium while padding is
   possible): a rung whose plan left ids for a later tick (`plan.leftOver > 0`) reports CONFIRMED, and
   `reArmIneffective` (`agent/src/monitors/healthMonitor.ts`) gives an episode only `maxRungRefires` (2) more sends, so
   an account padded past 3 × 15 ids (18 before CI re-measured the close, 2026-11-30) by a stranger can still run out of sends with a non-own real position open (one
   that was never staked, or whose stake was lost). Carry `leftOver` into the record and let a capped CONFIRMED re-fire
   without counting against the budget while the HF is still under the rung. Money path, plan mode. touches:
   `agent/src/dispatch`, `agent/src/monitors`, `agent/test`.
   Built: the leftover goes on the record before the broadcast; a capped CONFIRMED re-arms uncounted while it falls
   below every earlier one, for at most ⌈first leftover / K⌉ sends (K = `MAX_CLOSE_IDS_PER_TX`, 15 since 2026-11-30), never when `maxRungRefires` is 0 (Base, and the
   Solana monitor's Base burns). Items 113–115 carry what the review left.
108. [ ] blocked: moved to `docs/BACKLOG.md` §9 Z-1 (fails the §2 ZEC test: the engine's pools are off the menu and nothing is deployed, builder 2026-11-29). **Measure the engine venue's close gas** (review of `8124add`, Low): `SnuggleLpVenue` ids count against the
   same `MAX_CLOSE_IDS_PER_TX` (15 since 2026-11-30), which was derived from the direct Aero venue's close only (Addendum 33 §5). Its
   eight pools are off the menu (D37), so only positions opened before that can hold engine ids. A fork measurement
   like `contracts/test/fork/AeroCloseGas.t.sol`, then either confirm 15 or count engine ids by their own bound.
   touches: `contracts/test/fork`, `docs/VERIFIED-BASE-FACTS.md`, maybe `agent/src/dispatch/policy.ts`.
33. [x] d7b1588 **Factory-made accounts flood the Base keeper's store** (RT-20261124-18, Medium, red team 2026-11-24; proof:
   local `redteam/RT-20261124-18` @ `91b38d76`): anyone may create an account for any owner
   (`contracts/src/account/OilskinAccountFactory.sol:47-58`). The keeper registers each one in its own store write
   (`discover`, `agent/src/monitors/healthMonitor.ts:591-619`), then values every account on every tick (`:371`)
   with no grant or debt check and writes each result (`evaluateOne` from `:623`; the no-fire write `:696-710`
   through `bookkeep` `:1052-1061`), and each write rewrites the whole store file (`mutate`,
   `agent/src/store/keeperStore.ts:1028-1054`). The audit's `:474-501`, `:506-596` moved with `2316a68`. 300 minted
   accounts cost 605 whole-store writes in the discovering tick (5 without), the cost recurs, and protection for
   real users falls behind. Smallest fix: register a discovery window's accounts in one store write; do not write
   a no-debt result whose state did not change; evaluate every tick only accounts with a live grant for this
   keeper or non-zero debt, and the rest on a slow, bounded schedule; the same in `agent/src/perps/monitor.ts`
   (discovery `:323`, `bookkeep` `:714`). Money path, plan mode. touches: `agent/src/monitors`, `agent/src/store`,
   `agent/src/perps`, `agent/test`.
   Built for the Base keeper (one write per discovery window and per tick; cold accounts on a bounded
   least-recently-valued rotation; the router's `EntryHfRecorded` keeps new loans hot). Items 110–112 carry the rest.
110. [x] 7473cb3 (settle window 120 blocks, PERPS_OPEN_SETTLE_BLOCKS; no-position judged before the pricing rules; the independent mark once per block) **The perps monitor's half of RT-20261124-18** (split from item 33): `agent/src/perps/monitor.ts` still registers
   each discovered account in its own store write (`:323`) and bookkeeps every account every tick (`:714`). Port item
   33's batched writes (`registerAccounts`, `updateAccounts`, skip unchanged) and a hot/cold schedule with the perps
   path's own "a position was opened" signal (read the facts first). Money path, plan mode. touches:
   `agent/src/perps`, `agent/test`.
111. [x] b41a804 (only with dust debt; the venue's own problems and the V4 no-debt checks still fail closed; the set-aside collateral is not recorded or warned about) **Donated Morpho collateral keeps a spam account UNKNOWN, so HOT every tick** (review of `d7b1588`, Medium once
   a Morpho venue is in the registry — the cbZEC lane is one): Morpho's `supplyCollateral` takes any `onBehalf`, so
   1 wei of a collateral that values to 0 base units (or cbZEC while its feed is stale) makes an account with no debt
   UNKNOWN (`agent/src/engine/venueValuation.ts` ~178–188), which keeps it hot and escalating every tick. With no
   debt, collateral that cannot be valued should be counted as untracked, as `valuation.ts` does for Aave when nothing
   is owed. Money path (valuation), plan mode. touches: `agent/src/engine`, `agent/test`.
118. [x] 687a680 (facts 9941b1e, Addendum 36; per market from Morpho's own `position`, venue-wide fallback when an owing market is unread or the debt moves; the venue lists THREE markets on mainnet, latent because the registry routes only cbZEC there) **A donation into a debt-free Morpho market still blinds the keeper to an owing one** (fresh-eyes review of
   `b41a804`, High once a Morpho venue lists two collaterals; latent today — the cbZEC venue lists one, cbBTC and WETH
   are on Aave): `MorphoBlueVenue.debt()` adds every market (`contracts/src/venues/MorphoBlueVenue.sol:259-265`), so
   item 111's dust test is per venue. An account owing at HF 1.10 in the cbBTC market goes UNKNOWN once anyone
   supplies 1 wei of WETH (`onBehalf` = the account) into the same venue's WETH market (V3 "values to 0"), or once that
   market's feed is stale (V2) — and the dispatcher refuses every rung on UNKNOWN, so the loan is left to liquidation
   (reproduced 2026-11-29 through `valueAccount` on the mock chain). Second half (Medium): the same donation, valued
   above 0, sets `minA` in `evaluateOtherVenue` to almost nothing, so V4's feed-implied floor collapses and a
   venue-optimistic verdict lands at about HF 0 (over-acts). Fix: read each market's debt (a per-asset venue read, or
   Morpho's `position` per market id — read the facts first), apply 111's set-aside per market that owes only dust,
   and leave debt-free markets out of `minA`. Test: an owing cbBTC-market account plus 1 wei WETH (and a stale WETH
   feed) in the WETH market on the same venue stays OK at its real HF. Money path, plan mode; a contract read may
   change the venue interface (ABI regen). touches: `agent/src/engine`, `agent/src/services`, `agent/test`, maybe
   `contracts/src/venues`.
119. [x] bc126e7 (-10, Fixes) and 26b2ec5 (-11, Refs — its row stays Open until the red team re-issues a937e41 with the venue's mint record modeled; that proof's mock has none) **RT-20261129-10 and -11: an unstaked own LP position is starved behind dust in every capped close** (Medium ×2,
   red team 2026-11-29; proofs `redteam/RT-20261129-10` @ bbe90f7 — the capped cross-chain close reverts
   `MaxFeeTooLarge` on every retry, latent until `KeeperBaseBurner` is wired — and `redteam/RT-20261129-11` @ a937e41):
   "own" is only the direct venue's staked record, so a real position the venue could not stake sorts behind dust minted
   before it; the burn probe plans with `maxFeeBps 0` (`feeFor(0) = 1`), so every dust probe reverts and stays unvalued.
   Item 42's fix (REFUSED on a simulation revert) closes -10's dead end; -11 needs the user's unstaked positions marked
   own (the venue's open record, not only its staked one) and the probe's fee cap sized to what it probes. Re-check
   item 107 (`96fe191`) against -11. touches: `agent/src/dispatch/keeperDispatcher.ts`, `agent/src/dispatch/policy.ts`,
   `contracts/src/venues/SlipstreamLpVenue.sol` (if the open record is read), `agent/test`.
120. [x] 94ee9e6 (the untracked legs are read only across a collateral gap, by G3's own predicate `untrackedReadNeeded`; valueAccount passes the valuation's tolerance; awaiting the red team's verification) **RT-20261129-9: a stranger's dust in untracked Aave reserves multiplies the keeper's per-tick reads** (Low, red
   team 2026-11-29; proof `redteam/RT-20261129-9` @ 747d42e): `readUntrackedCollateral` reads three legs per collateral bit
   outside the tracked reserves on every account, every tick, gap or not. Read them only when the pool's total exceeds
   the tracked sum beyond the tolerance (or batch them). touches: `agent/src/services/chain.ts`, `agent/test`.
121. [ ] blocked: moved to `docs/BACKLOG.md` §9 Z-7 (founder-approved triage, 2026-11-29). **The pooled-node tests' remaining gaps** (second session's audit of RT-20261128-1, 2026-11-29; Low): assert each
   scene's lie reached a decision (not only that a read diverged); R1/R2's served-lie checks; a block gas limit on the
   node (128 fillers mine in one block today); the cap-frozen scene's bump from a bump. And a typed reason on a perps
   SUPERSEDED result: the last resort's re-arm rests on the string "nonce N was taken by …" not starting with
   "superseded by " (`PerpsMonitor.supersededByWorld`; pinned today only by the rule-4-converse scene). touches:
   `agent/test`, `agent/src/perps/dispatcher.ts`, `agent/src/perps/monitor.ts`.
122. [ ] blocked: moved to `docs/BACKLOG.md` §9 Z-8 (fails the §2 ZEC test once 126 is fixed; founder, 2026-11-29); built before the move and parked on branch `backlog/z8-two-morpho-markets` (7994e97, founder's choice). **Two owing Morpho markets: V4's floor and the repay size use the venue's TOTAL debt** (planning of 118, A4/A5,
   Medium): with two markets owing, `lower = min a / D_total` (`agent/src/engine/venueValuation.ts`) sits far below either
   market's own HF, so a venue-optimistic verdict over-acts; and `usdcNeededFor` sizes against `D_total` while
   `MorphoBlueVenue.repay` pays the market ITS oracle ranks worst first, in full (`MorphoBlueVenue.sol:203-227`). Read
   each owing market's debt (Morpho `market()` totals, or a venue view), take the V4 point per owing market, and size a
   repay by simulating the venue's worst-first order — never move to per-market debt without the sizing. Money path,
   plan mode. touches: `agent/src/engine`, `agent/src/dispatch`, `agent/test`.
123. [ ] **A liquidator can leave 1 wei so a dead market blocks the others** (planning of 118, A6, Medium; founder
   decision): Morpho writes bad debt off only at zero collateral (VERIFIED-BASE-FACTS Addendum 31 §4), so a market left
   with 1 wei and above-dust debt reads V3 "values to 0" and the whole venue is UNKNOWN while the account's other market
   falls. Options: keep UNKNOWN (today); exclude it from the ladder but escalate it; or a keeper `liquidate` of the last
   wei (a new signed action). blocked: founder decision. **Founder question (2026-12-06, builder):** which of the three
   should the keeper take — keep UNKNOWN (today), leave the dead market out of the ladder but escalate it, or authorise a
   new keeper signed `liquidate` of the last wei? touches: `agent/src/engine`, `agent/test`.
124. [ ] blocked: moved to `docs/BACKLOG.md` §9 Z-9 (fails the §2 ZEC test once 126 is fixed; founder, 2026-11-29). **A dust-owing Morpho market, and one definition of dust** (planning of 118, A7/A10, Low): `_healthFactor`
   counts a market owing ≤ 100 units (`MorphoBlueVenue.sol:397-403`), so a dust residue with tiny collateral or an
   unreadable oracle drags the venue HF (false pessimism, or "HF 0 with collateral held" → UNKNOWN); and dust is per
   venue in the keeper, `confirm()`, the router and the web. Decide one rule and pin it. Money path, plan mode.
   touches: `agent/src/engine`, `agent/src/dispatch`, `agent/test`.
125. [x] 16e1444 (the router re-reads each venue's debt before paying it: the second venue over a book the first cleared is skipped — it reverted `NothingToRepay`, and the whole exit with it, whenever the account held more USDC than the debt; confirm() needed no change, e8a295b pins both shapes; the web's sums are 129) **Two venues over the same Morpho market id** (planning of 118, A11, Low): positions are keyed by (market,
   account), so a previous and a current `MorphoBlueVenue` both report one book; a partial repay through one leaves the
   other "owing" and `confirm()` reads FAILED "wrong book" each attempt. Dedupe venues by (Morpho, market id) in the
   reader and in `confirm()`. touches: `agent/src/services`, `agent/src/dispatch`, `agent/test`.
126. [x] 32be27f (both borrow paths lend only where the registry offers the collateral here and has it enabled, as `supply`; a disabled asset or a previous venue takes no new debt — founder-approved) **`MorphoBlueVenue.borrow` can land debt in a market the registry does not offer at that venue** (planning of
   118, A12, Low; contract change): the `collateralAmount == 0` path picks the market with the most headroom among ALL
   the venue's markets (`MorphoBlueVenue.sol:172-176, 409-433`), and that headroom can be a stranger's donation. The
   keeper then values the account venue-wide (118's fallback). Refuse a market whose asset the registry does not route
   to this venue. Contracts change: plan mode. touches: `contracts/src/venues`, `contracts/test`.
127. [ ] blocked: moved to `docs/BACKLOG.md` §9 Z-10 (fails the §2 ZEC test once 126 is fixed; founder, 2026-11-29). **The web's venue band has the same min/sum over debt-free markets** (planning of 118, Medium):
   `priceDisagreementOf` (`web/lib/reads.ts:154-180`) puts every held collateral in both bounds, so a donation into a
   debt-free market hides a venue-pessimistic disagreement (the Close is then not refused its collateral withdrawal) or
   a venue-optimistic one; and a venue with dust debt reads "unreadable" (∞ HF against the ceiling, `:155`, `:670`).
   Port 118's per-market rule (Morpho `position` per market) to the web read. touches: `web/lib`, `web/test`.
128. [ ] blocked: moved to `docs/BACKLOG.md` §9 Z-11 (fails the §2 ZEC test; builder, 2026-11-30). **Cache the Morpho shape check across ticks** (review of 963ddb1, Low): `readContext` now reads `MORPHO()`,
   `collaterals()` and two views per market every tick, the dispatcher's calls included, although `MORPHO` is
   immutable and `_marketOf` is set only in the constructor. Cache a proven shape per venue address (and code hash).
   touches: `agent/src/services`, `agent/test`.
129. [x] 903e30c (readSharedBooks proves a shared book the keeper's way; a covered venue is left out of the Close's debt, otherDebtUsdc and — per asset its cover shows — the collateral rows; review's mid-migration case kept) **The web adds two venues' debt over one Morpho book** (found building 125, Low): a redeployed Morpho venue over
   the same market id reads the same position as the one it replaced, which stays in `previousVenues`.
   `readHoldCloseNeeds` (`web/lib/reads.ts`) sums every venue's `debt`, so a borrow-only Close asks the user for twice
   the USDC the book owes; `otherDebtUsdc` (same file) double-counts on the dashboard and in `web/lib/keeper.ts`. The
   router (16e1444) and the keeper (worst venue, equal-HF shortfall) are right. Dedupe venues the web proves
   Morpho-shaped over the same market ids (`MORPHO()` the pinned Morpho Blue, `marketIdOf` confirmed by Morpho's
   `idToMarketParams`, as `agent/src/services/venues.ts` does); otherwise keep the sum (it errs toward asking for
   more). touches: `web/lib`, `web/test`.
130. [x] 1df5b84 (the account is re-read before the first prompt and again just before the grant is sent, the second admitting only the open's own position and borrow; the dashboard re-reads before it merges; RISKS §10 states the two residuals) **The position list is read when the page loads, the live grant when the user signs** (review of `94873cf`,
   Low; older than it): `/new` sizes the open's grant and `grantSizingComplete` from the account read the page holds
   (refreshed every 30 s, not on focus), while `runOpen` re-reads only the live grant at sign time
   (`web/lib/execute.ts:328`); the dashboard re-grant is the same (`readKeeperGrant` fresh, positions from the last
   read). A position opened in another tab inside that window adds a live line the stale sizing does not list, and a
   "complete" merge drops it (TokenNotBudgeted on that position's unwind). Fix: re-read the account beside the live
   grant at sign time, or carry every live line when the grant changed since the read the sizing used. Money path,
   plan mode. touches: `web/lib`, `web/app/new`, `web/app/dashboard`, `web/test`.
131. [ ] **An owner action on one book re-records another book's drift** (review of `3c02784`, M-1, Medium; founder
   decision): since 36 every open and owner repay or withdrawal records the account's worst book. With cbBTC opened at
   1.55 and drifted to 1.25, and a cbZEC book at 2.6, the owner repaying 1 USDC on cbZEC (or any open) records 1.25:
   the ladder and `keeperGateThresholdWad` fall to 1.25's although the owner never touched the cbBTC book, and an LP
   close the keeper already sent reverts `KeeperAccountHealthy`. It is D9's rule (an owner action records where the
   position is) applied account-wide. Options: keep it (today); books the call did not touch keep the existing record as
   their bound (the record then only falls while another book owes); or per-venue records with a per-venue keeper
   ladder. blocked: founder decision. **Founder question (2026-12-06, builder):** does D9 stay account-wide — keep
   today's worst-book record, let a book the call did not touch keep the existing record as its bound, or move to
   per-venue records with a per-venue keeper ladder? touches: `contracts/src/router`, `contracts/test`.
132. [x] 8c93892 (`otherBooksFor` over a per-asset `currentFor`; the recorded ladder by the keeper's own `ladderForRecorded`, the floor's under 1.13 and never a throw; said before the button and shown in Details) **The review screen's ladder for an account with a lower book elsewhere** (planning of 36, Low): `planLoan`
   (`web/lib/math.ts`) derives the ladder from the HF the user picks, but since `3c02784` the chain records the
   account's worst book, so a second open above an existing lower book is protected by the lower book's ladder. Say so
   before the button, and show the ladder the chain will record. Matters once a second asset can be opened (stage 1
   item 4). touches: `web/lib`, `web/components`, `web/test`.
112. [ ] blocked: moved to `docs/BACKLOG.md` §9 Z-6 (founder-approved triage, 2026-11-29). **The router names any address in `EntryHfRecorded` for an empty open** (review of `d7b1588`, Low after
   `d7b1588`'s filter): a contract that is not an Oilskin account can call `openBorrowOnly` with nothing borrowed, and
   the router records and emits an entry HF for it. The keeper now drops names it does not know and reads a refused
   range in halves, but the router could refuse an open that leaves no debt, or a caller the factory did not make.
   Also named by the review: spam accounts that borrow 1 wei through the router are real debt and stay hot — the
   flood fix raises the attacker's cost, it does not bound it. Contracts change: plan mode, founder decision on
   whether to refuse. touches: `contracts/src/router`, `contracts/test`.
113. [ ] blocked: recorded, no code — `docs/BACKLOG.md` §9 Z-12 and RISKS §22 (founder, 2026-11-30: both guards tried delayed the last resort). **The Solana monitor re-arms a counted rung on a confirmation from the same tick** (review of `96fe191`, L4's
   older half, Low): the Base monitor skips a record its own tick confirmed (`handledThisTick`); the Solana monitor
   does so only for 107's free re-arm (`confirmedThisTick`). A crossing a resume confirms and the RPC has not yet shown
   delivered can be re-armed (counted) and answered with a second burn in the same tick. Applying the guard to the
   counted path changes `solana-monitor.test.ts`'s S-1 test, which leans on that same-tick re-arm: decide what that
   test means first. Money path, plan mode. touches: `agent/src/solana`, `agent/test`.
114. [x] 0dac0cc (past the cap at most once per LAST_RESORT_RETRY_S, 120 s; refires per episode) **The Base keeper's last resort is abandoned after its refires** (noticed building 107): the Solana and perps
   monitors re-arm their last-resort rung past `maxRungRefires` while the account is still under it; the Base
   `reArmIneffective` does not, so an emergency unwind that confirmed and did not clear the rung latches after two
   more sends. Make the Base last resort never abandoned, the same rule as its twins. Money path, plan mode. touches:
   `agent/src/monitors`, `agent/test`.
115. [x] 54ad450 (a per-rung summary on the account record, `AccountRecord.cappedHistory`, folded by both monitors every evaluation; pruning unchanged — keeping the records instead let a stale capped record pose as the newest, review of the first version) **Pruning erases the history 107's free re-arm reads** (review of `96fe191`, L3, Low): `cappedRearm` rescans
   the rung's records this episode, and the store keeps 50 terminal records per account, so a long episode can lose
   the earliest capped records and grant one more free re-arm per prune. Bounded, but the docstring's "cannot spin"
   argument assumes the history is whole: keep the lowest leftover and the free-send count on the account record,
   reset at episode end. touches: `agent/src/monitors`, `agent/src/solana`, `agent/src/store`, `agent/test`.
34. [x] 59342a5 (half the resume budget by priority, half least-recently-tried of any tier, by the pass each record was last taken up in; the last resort escalates once per maxDispatchAttempts counted attempts; the red team's proof imported with one expectation changed by the founder's choice; awaiting the red team's verification) **Sybil last-resort records push a victim's emergency retry out** (RT-20261126-11, Medium, red team 2026-11-26;
   proof: local `redteam/RT-20261126-11` @ `b1eefb4e`): the Base resume pass sorts records by insertion and slides
   its window of `maxResumePerTick` (25) by one record per tick (`resumePending`,
   `agent/src/monitors/healthMonitor.ts:454-469`; the audit's `:323-334` moved with `2316a68`), and the Solana
   monitor does the same (`agent/src/solana/monitor.ts:265-269`). An outsider's cheap Sybil accounts in distress
   then push a victim's retry out by L − 25 ticks, and each Sybil raises a critical escalation on every resume
   (`:494-506`): with 100 Sybils the victim's emergency is not retried in 10 ticks, and 207 critical alerts go out.
   Smallest fix: resume least-recently-tried first, not by insertion or a stride-one rotation; put SENT confirms
   and accounts not yet tried this episode ahead of last-resort retries already at the attempt cap; spend neither
   the shared budget nor a critical escalation on a last resort the keeper cannot act on (the proof test allows
   one escalation per `maxDispatchAttempts` resumes). The perps twin is RT-20261126-10
   (`agent/src/perps/monitor.ts:263-265`), same write-up. Money path, plan mode. touches: `agent/src/monitors`,
   `agent/src/solana`, `agent/test`.
35. [x] 94873cf (a listed id with no detail row, matched per venue, sets `lpUnreadable` — both pages already refuse on it; one chain-only `grantSizingComplete` in `web/lib/keeper.ts`, also incomplete when the direct list overflows its 512-NFT window, which only carries lines at their caps; the dashboard keeps the rows that read; the red team's proof imported with one setup value changed, a WETH cap, by the founder's choice) **A failed LP position read deletes that pool's keeper budget line** (RT-20261124-1, Medium, red team 2026-11-24;
   proof: local `redteam/RT-20261124-1` @ `662a5f70`): a bypass of the FS-4 fix (AUDIT-2026-11-22), and no
   attacker is needed. `safeMulticall` turns one rate-limited LP (liquidity provision) row into `null`, and
   `readPositions` and `readDirectPositions` skip it without a word (`web/lib/reads.ts:744`, `:808`; the audit's
   `:686`, `:750`, moved by `2cefccf`), so `lpPositions` comes back short and `/new` counts sizing as complete
   (`web/app/new/page.tsx:215`). `runOpen`'s `mergeGrantLines` (`web/lib/execute.ts:206`) and the dashboard's
   `sizedAll` (`web/app/dashboard/page.tsx:335-336`) then drop the live line for that pool's token; the owner
   signs, the keeper's unwind reverts `TokenNotBudgeted` (`OilskinAccount.sol:561`), and the position runs to
   liquidation. Smallest fix: in both readers keep a failed row as a position with `pool: undefined` (its
   `positionId` kept), or have `readAccount` set `lpUnreadable` whenever `lpPositions` is shorter than the two id
   lists together; either way both pages carry the line forward or refuse to size (the dashboard already refuses
   on `lpUnreadable`, `:301`). A fix on `/new` alone, or in `readPositions` alone, is a bypass. RT-20261124-16 (a
   failed `getCode`, same outcome) is not closed by this. Money path, plan mode. touches: `web/lib`, `web/test`.
36. [x] 3c02784 (every open and owner re-record takes the worst HF over every venue any registered asset names now or ever did, by the item-10 gate's rule; cleared only when nothing owes, kept when an owing book cannot be read; walk shared with the burn guard, router 24,300 B; review's M-1 is 131) **One entry record for an account with two books** (RT-20261126-19, Medium): the router keeps one `entryHfWad`
   per account but writes it from one venue. `_supplyAndBorrow` records the entry venue's own HF (health factor,
   `StrategyRouter.sol:794`, reached from both open paths at `:394` and `:433`) and `_rerecordEntryHf` (`:520-525`)
   the worst HF over the unwound asset's venues only (`:497`), writing 0 when they owe nothing; the keeper derives one
   ladder from it and runs it on the account's worst venue (`healthMonitor.ts:864` `resolveLadder`,
   `venueValuation.ts:324-326`). cbBTC on Aave at 1.40 plus a cbZEC open at about 2.58 records 2.58, and the
   2.00-capped ladder (repay 1.64) unwinds the 1.40 book; closing the cbZEC book in full writes 0 while Aave still
   owes. Fix: every write (both opens and the owner re-record) takes the worst HF across every venue the account owes
   on, and the re-record clears only when no venue holds debt (or per-venue records with a per-venue keeper ladder);
   a keeper-only fix is a bypass. Both tests and the `proposeVenue`/`acceptVenue` variant (the old venue still owing)
   must pass. **Lands before stage 1 item 4 switches cbZEC on**; coordinate with item 10 (same file; its gate may
   read this record). proof: local `redteam/RT-20261126-19` @ `220b4233`. Money path, plan mode.
   touches: `contracts/src/router`, `contracts/test`.
37. [x] 6bb7156 (a plain repay needs klend's LIQUIDATION_CHECKS, a sale all six — read from klend's source into VERIFIED-SOLANA-FACTS; the agent plans no sale and holds the Base burn without them; the red team's localnet proof imported unchanged, not run here (process.env and the fixtures' keypairs) — the founder runs it; awaiting the red team's verification) **A lagging TWAP shuts out the keeper's plain repay on Solana** (RT-20261126-21, Medium): `keeper_protect` requires
   all six klend price-status bits (`PRICE_STATUS_ALL_CHECKS`, `keeper_protect.rs:185-188`) before it reaches the
   `sell_zec > 0` branch, so a repay-only rung that prices nothing is refused `PriceNotChecked` when only the TWAP
   (time-weighted average price) bit is clear, while the owner's own klend repay goes through; the agent's valuation
   returns UNKNOWN on the same bits (`agent/src/solana/valuation.ts:89`, S2). Fix: a rung with `sell_zec == 0` needs
   only the bits klend's own repay and liquidation need, and S2 lets a repay-only verdict through on them; a sale
   keeps all six and must still be refused in that state. First read the bit meanings and klend's liquidation rule
   into `VERIFIED-SOLANA-FACTS.md` (it says they were not re-derived; rule 3); if liquidation also refuses, the row
   drops to Low. **Waits for item 0 RT-20261124-19** (same instruction and agent folder, claimed). proof: local
   `redteam/RT-20261126-21` @ `6cfb2de2` (moved 2026-11-27 from `fb0a9b5f`; it also proves klend liquidates in the same state). Money path, plan mode. touches: `docs/VERIFIED-SOLANA-FACTS.md`,
   `solana/programs/oilskin`, `solana/tests`, `agent/src/solana`, `agent/test`.
133. [x] eab5cd6 (the obligation's status — klend's AND of both reserves — must carry the rung's bits beside the ZEC reserve's; the keeper mirrors it, the Base burn keeps the ZEC-only rule; proved on localnet; open choice: a plain repay also waits while the USDC price is unusable — say if it should apply only to sales. Note for the red team: `redteam-twap.spec.ts` no longer sets up — it predates ec7af65's borrow argument and 3120924's keeperZec) **The program never checks the obligation's or the USDC reserve's price status** (review of `6bb7156`, Low,
   pre-existing): `keeper_protect` checks only the ZEC reserve's status (`price_status_ok`); `kamino.rs` decodes the
   obligation's `price_status` and nothing reads it, while klend's liquidation checks both reserves and the obligation
   (`LIQUIDATION_CHECKS`, VERIFIED-SOLANA-FACTS "klend price-status flags"). Requiring the obligation's status to carry
   the rung's bits (klend's refresh folds both reserves into it) would cover both. Tightens a protection path: plan
   mode, and a localnet run by the founder. touches: `solana/programs/oilskin`, `agent/src/solana`, `agent/test`.
141. [ ] blocked: founder decision. **A computer clock just under 30 days slow signs a short Solana grant** (review of
   `3aaf284`, Low): with an honest chain, the grant's expiry is this computer's clock + 30 days, and anything under a
   30-day gap is accepted, so a clock 29 days 23 hours slow signs a grant that ends an hour after it lands while the
   page says "for 30 days" (a clock ahead gives up to 59 days). Options: a narrower refusal band (a number the founder
   names), or show the end date both clocks imply before the prompt. touches: `web/lib/solana`, `web/test`.
142. [x] caff186 ("other" proven by another PROVIDER() or a MORPHO() answer; neither, on a venue never proven in this process, is a named venue problem; a proven kind is cached — the getters are immutable — so a later flaky read reuses it) **The keeper's venue reader infers "other" from a failed `PROVIDER()` read** (design of Next up 52; the web
   half fixed in `32584d8`): `agent/src/services/venues.ts` sets `kind = "other"` whenever `PROVIDER()` throws (a
   deadline miss included), so one flaky read routes the real Aave venue into the "other" valuation and
   `morphoShape` for the tick (since `f1e71aa` it no longer makes the venue unreadable). Prove "other" as the web now
   does (`MORPHO()` answers) or record the miss as a problem. Money path (keeper valuation), plan mode.
   touches: `agent/src/services`, `agent/test`.
143. [x] b610f88 (every routed asset read, disabled ones fail-soft as the keeper does; an unpriced holding is named and left out of the dashboard's totals, `collateralTotals`) **The dashboard reads a disabled asset's position as no collateral** (RT-20261124-17's web half, out of item
   48's scope): `readVenueHealth` reads `collateral()` and thresholds only for enabled assets, so after
   `setEnabled(asset, false)` a live non-Aave loan shows "debt with no collateral" on the dashboard while the keeper
   (since `4a4bc54`) values and protects it. Read disabled assets fail-soft, as the keeper does. touches: `web/lib`,
   `web/test`.
144. [x] f51dd2e (`debtSumUnproven`: while an "unknown" venue owes above dust, Value and Borrowed read unreadable with the reason) **The dashboard tiles still sum an unproven venue's debt** (review of `32584d8`, Low, display only): an
   "unknown" venue's debt stays in `otherDebtUsdc` (never an under-count), so the Borrowed / Value / LTV tiles show
   about twice the debt while the health factor reads unreadable; nothing is signed from them (`grantDebtUsd`
   refuses). Show those tiles as unreadable too. touches: `web/app/dashboard`, `web/lib`, `web/test`.
145. [x] f39fe4f, b3e01c5, c317eb9 (a non-last-resort wait drops to tier 3; a waiting last resort keeps its tier; L1 counts a timed-out resume only when this attempt sent nothing; two review rounds) **A record that waits never leaves the resume pass's middle tier** (review of `adf5262`, M2 and L1, Medium;
   shared `agent/src/monitors/resumeOrder.ts`, all three monitors): a wait is never counted as an attempt, so an owner
   who acts on their own account every block keeps that account's records in tier 1 (under the cap) for ever, while a
   victim's last resort past three real failures sits in tier 2. With five or more such records the victim gets only
   the fairness half: reached within ⌈L / 5⌉ ticks, bounded but growing with the attacker's spend. Options: rank the
   last resort in tier 1 whatever its attempts, or rank an owner-caused wait below everything. Also (L1, pre-existing):
   a resume that runs to its deadline does not `bump()` the watchdog, and a PENDING record whose dispatch always times
   out never counts an attempt. Money path, plan mode. touches: `agent/src/monitors`, `agent/src/perps`,
   `agent/src/solana`, `agent/test`.
146. [x] d5a793e (left when sent, tried (attempts > 0) or no longer PENDING — on perps a wait is never counted; a fresh record still refused; the late page joins 148) **Perps: an observe-only process should leave a record the keeper already tried** (founder's choice on Next up
   54, 2026-11-30): Solana leaves a record with `attempts > 0` (a wait, or a failure before any send) for a keeper;
   perps leaves only one with a nonce or a hash, so a keeper's waiting rung is still refused permanently and abandoned
   when the key returns. Port the same rule. Money path, plan mode. touches: `agent/src/perps`, `agent/test`.
147. [x] f19f728 **Solana: a rung an observe-only process refused is not re-armed, and an interrupted PENDING record is
   abandoned** (review of `3467117`, Medium, older than it): Base re-arms, uncounted, a rung an observe-only process
   refused (Next up 49, `refusedByObserveOnly`); Solana does not, so a rung first crossed in a keyless window stays
   latched once the key returns. And a keeper's PENDING record with no attempts and no signature (the process died
   before its first send) is refused permanently and abandoned by an observe-only process. Port the re-arm; leave
   such a record for a keeper. Money path, plan mode. touches: `agent/src/solana`, `agent/test`.
148. [x] 8e9b633 (the page names observe-only mode and the operator's missing key variable and is a plain escalation, never `grant-misconfigured`/“needs the owner”; perps tells a record an observe-only process leaves once, at once, and leaves it exactly as the keeper wrote it) **An observe-only refusal pages the owner "grant-misconfigured / needs the owner"** (review of `f617a81`, Low,
   older than it): on Base and Solana, a rung first crossed in a keyless window is refused with "observe-only mode" and
   escalated as the owner's grant problem, though the fix is the operator's key. Escalate it as the keeper's own
   configuration, in plain words. Perps too (review of Next up 146): a keeper record an observe-only process leaves
   is told only by the generic 600 s wait page; tell it once, at once, "held for a keeper — restart with the key", as
   Solana does (`agent/src/solana/monitor.ts` `leftForKeeperTold`). touches: `agent/src/monitors`, `agent/src/solana`, `agent/test`.
149. [x] 694789f **Bind the keeper's re-allow to the list the owner read, on chain** (review of `78b822f`, Low): `setKeeperAsset`
   records whatever exit list is current when it MINES; the web refuses while a change is pending and re-reads before
   the prompt, but a change accepted inside the signing window still binds a list the owner never read. Add an
   expected-hash argument that reverts on mismatch (an ABI change; the router has 22 B of EIP-170 margin, so room is
   made first). Money path, plan mode. touches: `contracts/src/router`, `contracts/test`, `web/lib`, the ABI files.
150. [x] 8b47913 (on KeeperAssetNotAllowed with the owner's flag still true — the list changed — the keeper tries the other held collaterals, largest first, whose exit list reaches every venue owing above dust, and sends through the first whose own simulation passes; a revoked or never-allowed collateral, an unreadable flag or no venue reader keeps the hold; one send per dispatch; probes run once; the owner is told by an unawaited warn. Limit: an owing venue redeployed over the SAME book is not counted covered — item 158) **The keeper protects through another allowed collateral when the dominant one is paused** (review of `78b822f`,
   Low): the keeper names the account's largest collateral, so a venue change on it stops all protection until the
   owner re-allows, even when an unchanged collateral's unwind would repay the same debt. On KeeperAssetNotAllowed,
   try the other held collaterals whose exit lists owe that debt. Money path, plan mode. touches: `agent/src/dispatch`,
   `agent/test`.
151. [x] db1ff19, f20af0e (the router's keeperVenuesHash read from slot 4, pinned by KeeperVenuesHashSlot.t.sol and cross-checked with keeperAssetAllowed; never / known / unknown, never "none new" when it cannot tell; full addresses in the plain sentence) **Mark which lending contracts are new on the re-allow screen** (review of `78b822f`, Low): the list is shown in
   full, but nothing says which contract arrived since the owner last allowed the keeper (VenueChangeAccepted after the
   account's last KeeperAssetSet). touches: `web/lib`, `web/app/dashboard`, `web/test`.
152. [x] 2557897, 19c21ca, 7918969, e1942e5, 3bd6c48, 7d78bca, bc0996f (one guard per wallet written by runOpen; refusal before any prompt; viem's onReplaced kept — a cancelled/replaced send is not run on every flow; the unread/landed panels and their releases; six review rounds, the last converged with nothing Medium or above. Founder's default: an unread open is released by the owner's judgement after a reload and a node "no receipt", not a nonce read. Not covered: another browser/device; a non-refusal wallet error before any hash — item 156) **A reload after an unread open re-offers Start** (review of `867f2f2`, Low): the in-flight record keeps the
   open's hash and the banner says to check Positions, but runOpen itself does not refuse while an open it sent is
   unread; and a wallet-cancelled or replaced open can resolve as the replacement's receipt (viem). Refuse before any
   prompt while an un-completed open record holds a submitted hash; treat a replaced/cancelled open as not opened.
   Money path, plan mode. touches: `web/lib`, `web/components/wizard`, `web/test`.
153. [x] 0f7ab94 (encodeGrantWrite refuses an empty list for every caller; runOpen's grant step refuses a missing sizing by name with the position open) **runOpen signs an empty keeper grant for a caller with no limits** (review of `214eeac`, Low, latent):
   `tokenLimits: grantDecision ? … : (grantLimits ?? [])` — a caller that passes no limits (no page does) would re-grant
   with no lines, deleting every budget. Refuse instead. touches: `web/lib`, `web/test`.
154. [x] ce5225f (read on mainnet: the precompile IS the all-positions `marginSummary`, isolated included — `ntlPos` carries an isolated short, `_short`'s check passes, the owner's reduce is not refused; VERIFIED-PERPS-FACTS §7.2a; no code change) **Read whether HyperCore's margin summary counts an isolated position, before trusting the owner's exit on
   one** (review of `fe1ba32`, Medium, older than it; facts first, rule 3): `reduce`, `addMargin` and `withdrawToEvm`
   with a position open call `_short`, which reverts `OtherPositionsOpen` unless `accountMarginSummary.ntlPos` matches
   the short. `VERIFIED-PERPS-FACTS-2026-09-14.md` maps that precompile to the API's `crossMarginSummary`, which on
   Hyperliquid leaves isolated positions out — if so, an isolated short reads `ntlPos ≈ 0` and the product's own exit
   button reverts (the owner's raw `exec` to CoreWriter still works). The test rig puts the isolated notional in the
   summary, so `PerpIsolatedMargin.t.sol` proves only that 56 adds no gate. Read one live isolated position's
   `accountMarginSummary` (a read-only `eth_call` to the precompile, any public account with an isolated perp), record
   it, then — if it is excluded — size `reduce` from `szi` alone for an isolated short. Money path (owner exit), plan
   mode. touches: `docs/VERIFIED-PERPS-FACTS-2026-09-14.md`, `contracts/src/venues`, `contracts/test`.
155. [ ] **The keeper stops protecting a CROSS short once ZEC turns isolated-only** (review of `fe1ba32`, Low–Medium,
   older than it; founder decision): `agent/src/perps/valuation.ts` P1 values UNKNOWN whenever `onlyIsolated` is set,
   so an existing cross short is escalated but no longer protected, while the venue (since `fe1ba32`) still accepts
   `protect` for it. Options: P1 applies to opening only and an existing cross short keeps its ladder; or the venue
   refuses `protect` too when the market is isolated-only. blocked: founder decision. **Founder question (2026-12-06,
   builder):** with a CROSS short already open when ZEC's market flips to isolated-only, should the keeper keep
   protecting it — P1's UNKNOWN applies to opening only, the existing cross short keeps its ladder, and the venue
   (since `fe1ba32`) continues to accept `protect` for it — or should the venue refuse `protect` for an existing cross
   short too, with the keeper failing loudly to a person to exit? The first keeps protection up but asks the venue to
   protect a position whose market margin model changed; the second is fail-loud but hands protection to the owner.
   touches: `agent/src/perps`, `agent/test` (or `contracts/src/venues`).
156. [ ] blocked: plan awaiting founder approval (model) — 2026-12-07 orchestrator (non-Opus) wrote the plan; build on Opus 5.5 `/effort high`. **An open whose wallet call errors after broadcast writes no guard** (final review of Next up 152, Low, older than
   it — the open's twin of RT-20261128-61): `runOpen` treats every throw before a hash as "nothing was broadcast", so a
   WalletConnect request that times out while the phone wallet sends leaves no `oilskin.openSent` record and "Try again"
   can sign a second open of the same size. Use `isEvmWalletRefusal`: a non-refusal throw writes a maybe-sent guard (no
   hash) whose only release is the owner's after a reload. Money path, plan mode. touches: `web/lib/execute.ts`,
   `web/lib/inflight.ts`, `web/components/wizard`, `web/test`.
157. [ ] blocked: plan awaiting founder approval (model) and a founder decision on EIP-170 room — 2026-12-07 orchestrator (non-Opus) wrote the plan; build on Opus 5.5 `/effort high`. **An owner's open runs whichever lending contract is current when it mines** (review of the Next up 149 design,
   Low): 149 binds the keeper's re-allow to the list shown, but `openLeveragedLp` / `openBorrowOnly` still enter
   `_entryVenueFor(asset)` as it stands at mining, and `_allowOnOwnerOpen` records that one-venue list — a venue swap
   accepted inside the open's signing window (or a stuck open mined past the timelock) is entered unseen. The web
   refuses while a change is announced; the router does not. An expected-venue argument needs EIP-170 room (the router
   has about 28 B). Money path, plan mode, founder decision on room. touches: `contracts/src/router`, `web/lib`, the
   ABI files.
158. [ ] blocked: plan awaiting founder approval (model) — 2026-12-07 orchestrator (non-Opus); keeper dispatch is a money path, build on Opus 5.5 `/effort high`. **The keeper's fallback collateral must reach every owing venue, even one over the same book** (Next up 150, Low):
   a venue redeployed over the same Aave pool or Morpho market reports the same debt as the old one, so a fallback
   collateral whose list holds only the old venue is refused although its repay clears that very book; and candidates
   are only the worst venue's collateral shares. Count an owing venue as covered when the venue reader shows it reads the
   same book as a covered one; consider allowed assets held elsewhere. touches: `agent/src/dispatch`, `agent/test`.
159. [ ] **Use a stronger model on this.** **A keeper burn names a repaid Base loan's LP on a debt-free account** (Next up
   70's remaining half; docs/AUDIT-2026-12-07.md). `lpOnlyId` is true-only and an engine re-key drops it (item 10's H1),
   so the chain cannot refuse an UNRECORDED id on a burn that CLOSES (it would lock the last resort after a re-key,
   which is why the id refusal was withdrawn); the `KeeperBurnWithBaseDebt` gate passes once the Base loan is repaid, and
   the repaid loan's LP still on the account is indistinguishable from the loop's. Closed in the keeper by `bookOf`; the
   on-chain gap stays open.
   **Fix, measured:** a `uint8` book map (0 none / 1 loop / 2 Base) written by `openLeveragedLp` and by `unwind`'s Base
   path, and a burn refusal `KeeperBurnsBaseLp` for an id whose book is 2. **+186 bytes unstyled**, cut to **+5 margin**
   by folding the id loop into `_requireNoBaseDebt`, dropping the error's id argument and comparing `> 1` — too tight to
   ship on a contract that moves collateral. **Needs EIP-170 room first** (the router is 136 bytes under before this):
   move another leg out (venues, the CCTP helpers) or a proxy/split. Then land this with margin ≥ ~100.
   **MODEL: use the strongest available (Opus 5.5 `/effort high`) — this is money movement across a trust boundary
   and the byte budget interacts with correctness; a 5-byte margin proved the cheap path is not safe.**
   touches: `contracts/src/router`, `contracts/test/audit-regressions`, `agent/src/dispatch`, `agent/test`, `docs/ARCHITECTURE.md`.
160. [ ] **A stale loop mark on one LP venue unlocks a healthy Base LP on the other (venue-blind `lpOnlyId`)** (Red team
   2026-12-07, the consolidated reviewer against `4f54249`; proof REPRODUCED by the orchestrator on a clean
   `origin/main` checkout of `4fae30b`). `lpOnlyId` (`StrategyRouter.sol:628`) is `mapping(address => mapping(uint256 =>
   bool))` — the id NUMBER only, no venue — while the two LP venues (engine + direct Slipstream) have INDEPENDENT id
   counters (`_lpVenueForIds`, W3-LOW-1). `openLpOnly` marks the loop's id; the BURN path `_closeAndSettle(..., true)`
   RE-MARKS each id it closed and never clears (`:873`); `_allLpOnly` (`:1407`) reads the number alone and `_gateKeeperLp`
   then SKIPS the Base health gate. So: a loop LP id 1 closed through `closeLpAndBurn`, then a Base leveraged LP that opens
   as engine id 1 — a healthy position a keeper can only touch below its disarm — is closed by a keeper `unwind` with the
   gate skipped, at the keeper's own band/quote (bounded ~92 % of fair, RISKS §10). Needs one compromised keeper key +
   the numeric collision; no funds leave the account (proceeds stay, `KeeperCannotWithdraw`), so it is a grant escape and
   griefing, not theft — filed **High** because the health gate is the grant's hard bound.
   **Fix:** make the record venue-aware — key it `(venue, id)`, or clear it on the burn (a closed id can never re-open, so
   a cleared mark loses nothing) — and prove the reviewer's test
   `test_staleLoopMarkOnOneVenue_doesNotUnlockAHealthyBasePositionOnTheOther` plus its control. The clearing half is
   nearly free and fits the 136-byte margin; venue-keying costs more. Do this BEFORE item 159 (it is a bug in shipped
   code, not a deferred gap).
   **MODEL: money path, a keeper grant escape — Opus 5.5 `/effort high`, plan first, fresh-eyes review of the diff.**
   touches: `contracts/src/router/StrategyRouter.sol`, `contracts/test/audit-regressions`, `docs/RISKS.md`.
38. [x] 2ada3b5 (the last resort keeps its status at the cap and escalates once per maxDispatchAttempts counted attempts; a waiting refusal, or one beside a crossing still driven, is free; a rung the chain found not crossed re-arms after a fall past the tolerance; both proofs imported with a mechanical rig update by the founder's choice; awaiting the red team's verification) **Port PK-1 and PK-3 to the Solana keeper** (RT-20261126-1 Medium, RT-20261126-2 Medium): the last-resort rung is
   ABANDONED after `maxDispatchAttempts` transient refusals (`agent/src/solana/monitor.ts:610-613`), counting the
   dispatcher's own "a Base burn is in flight" wait (`dispatcher.ts:222`, `pair.ts:80`) as an attempt; and a
   `keeper_protect` refused `RungNotCrossed` becomes SUPERSEDED (`dispatcher.ts:123`, `:338`) while a rung re-arms
   only after CONFIRMED (`monitor.ts:464`), so the health factor (HF) falls to 0.98 and nothing more is sent. Fix,
   copied from `agent/src/perps/monitor.ts`: never abandon the last resort and do not count a wait as an attempt
   (PK-1); re-arm a rung the world superseded (`supersededByWorld`, PK-3). Siblings RT-20261126-5 (Low, PK-9) and -3
   (Low, K-8) sit in the same files. After item 0 RT-20261124-19 (it edits `dispatcher.ts`). proof: local
   `redteam/RT-20261126-1` @ `b3b0ceb3`, `redteam/RT-20261126-2` @ `67542cfb`. Money path, plan mode.
   touches: `agent/src/solana`, `agent/test`.
   **Eighth pass (2026-11-27):** since `e980503` (RT-20261127-51, Low, Closed; proof: local `redteam/RT-20261127-51`
   @ `031d9b3e`) an over-size `keeper_protect` with no usable lookup table is a named, retryable FAILED
   (`agent/src/solana/dispatcher.ts:687`, `:393`), and a last resort in that state still reaches RT-20261126-1's
   abandonment (`agent/src/solana/monitor.ts:752-755`), so this item's "never abandon the last resort" covers that
   case too; making the transaction fit still needs `CCTP_LOOKUP_TABLE` configured.
39. [x] 012efa7 (a healthy account's grant re-read at most hourly on both keepers: a lapse told once, an expiry inside 7 days told once, a failed read backs off; the proof imported with the founder's two setup choices; awaiting the red team's verification) **A standing grant check on the Base and Solana keepers** (RT-20261126-9, Medium; K-7 never ported): both keepers
   read a grant only inside a dispatch (`agent/src/dispatch/keeperDispatcher.ts:599-630`,
   `agent/src/solana/dispatcher.ts:198-203`), so a lapsed, revoked or wrong-keeper grant is first found at the repay
   rung, and the 7-day expiry warning `web/lib/keeper.ts:53-58` promises arrives only during a dispatch. Fix, copied
   from the perps monitor (`checkGrant` / `warnExpiry`, `agent/src/perps/monitor.ts:559-606`): read each protected
   account's grant every `grantCheckEveryS`, tell the owner when it is first seen not live and once per expiry inside
   `grantExpiryWarnS`; a failed read never stops the ladder. Reads and notices only. After item 0 RT-20261124-19 and
   the PK-1 / PK-3 port (same Solana monitor). proof: local `redteam/RT-20261126-9` @ `53d79a75`. Money path, plan
   mode. touches: `agent/src/monitors`, `agent/src/dispatch`, `agent/src/solana`, `agent/test`.
40. [x] 74cb319 (a send queue from nonce read to broadcast, sendByMs re-checked before it; dropped/replaced sends FAILED waiting and re-planned; an unmined send told every waitingEscalateS across drops; no stall quarantine of a send that may be out; proofs imported with the founder's two setup choices; the Solana side of a dropped burn left to 42; awaiting the red team's verification) **The Base keeper's sends: one nonce at a time, and a dropped send declared dead** (RT-20261124-11 and
   -12, both Medium; perps' PK-2 and PK-4 fixes never reached Base): dispatches run four at a time
   (`healthMonitor.ts:379-384`) and each reads the pending nonce unqueued (`keeperDispatcher.ts:714-719`,
   `:864-869`; the audit's `:657-662`, `:807-812` have moved), so an outsider who pushes Sybil accounts
   across a rung in the victim's tick gets the victim's protective send refused or replaced. And `confirm` /
   `confirmBurn` return SENT for as long as there is no receipt (`:938-941`, `:912`; audit `:881-884`,
   `:855`), while `healthMonitor.ts:922-925` (audit `:805-807`) never re-arms beside a SENT, so a dropped or
   replaced send leaves the emergency unwind silently gone. Fix: port perps' `serialised()` with its
   `sendByMs` cut-off around the nonce read, pre-send write and send of `dispatch` and `dispatchBurn`
   (`perps/dispatcher.ts:173`, `:277-286`); port its confirm verdict into `confirm` and `confirmBurn`
   (`:380-406`: latest > sentNonce, or pending <= sentNonce, is a drop, counted as a wait, not an attempt);
   escalate a SENT older than `waitingEscalateS` (`perps/monitor.ts:686-698`; Base has no such setting yet).
   proof: local `redteam/RT-20261124-11` @ `86d0e103` (3 fail), `redteam/RT-20261124-12` @ `4fca0f18`
   (1 fail). Money path, plan mode. touches: `agent/src/dispatch`, `agent/src/monitors`,
   `agent/src/config.ts`, `agent/test`.
41. [x] adf5262 (item 34's `resumeSlice`, wired as on Solana; a record whose send may be out ranks with the confirms; the alert cadence was already PK-1's; review M2/L1 are 145) **The perps resume pass: least-recently-tried, confirms first** (RT-20261126-10, Medium): the pass
   takes the first `maxResumePerTick` resumable records (10, `perps/keeper.ts:46`) in store order and never
   rotates (`agent/src/perps/monitor.ts:263-265`), so ten last-resort records that an outsider's Sybil perps
   accounts keep retrying forever hold every slot, and a victim's confirm and retry never run. Fix: order
   candidates by when each was last tried, not insertion order; put SENT confirms and records not yet tried
   this episode ahead of last-resort retries already at the attempts cap; spend neither the shared budget nor
   a critical escalation on a last resort the keeper cannot act on. proof: local `redteam/RT-20261126-10` @
   `60181905` (2 fail; the 9-Sybil control passes). RT-20261126-11, its Base and Solana twin, takes the
   same fix in other files and is not part of this item. Money path, plan mode. touches: `agent/src/perps`,
   `agent/test`.
42. [x] 886f0db (a V2 burn found by its transaction and Circle's nonce adopted; one pool per burn transaction; a burn proven never to have left Base closes its crossing, an unproven drop waits; the kept leg named; -20 already fixed on main; proofs imported with the founder's setup choices; awaiting the red team's verification) **The cross-chain burn: four dead ends and a silent kept leg** (RT-20261124-14, RT-20261126-20, -27, -28 Medium;
   RT-20261126-30 Low; red team 2026-11-24 and 2026-11-26). All are latent until the founder's two-key process
   wires `KeeperBaseBurner`. Each leaves a paired Solana loan's Base half unable to protect it, or silent about what
   it did. Lines are today's main.
   - **-14** (proof: local `redteam/RT-20261124-14` @ d9cefc4e): the burn is filed under the source `MessageSent`
     nonce (`agent/src/dispatch/keeperDispatcher.ts:462`, `:919`; was `:405`). CCTP (Cross-Chain Transfer
     Protocol) V2 leaves that nonce empty, because Circle assigns it at attestation. So `byNonce`
     (`agent/src/solana/dispatcher.ts:408`) never finds the burn, the crossing waits as SENT for ever, and the USDC
     is not delivered. Fix: look the burn up `byTx` (`attestation.ts:47`), match every field Circle does not fill,
     and adopt the attested nonce. Make `contracts/test/mocks/MockCctpV2.sol:162` emit an empty nonce, so the rigs
     stop hiding it.
   - **-27** (proof: local `redteam/RT-20261126-27` @ 52ab3877): a burn that closes LP (liquidity provision) in two
     pools sends two CCTP messages in one transaction (`policy.ts:346-376`). `summarizeBurns`
     (`keeperDispatcher.ts:407`) keeps only the last, so `confirmBurn` fails for ever. Fix: one pool per burn
     transaction, or track every message as its own leg (the test accepts either).
   - **-28** (proof: local `redteam/RT-20261126-28` @ 9a22326c): a burn that was mined and reverted returns a
     non-permanent FAILED (`keeperDispatcher.ts:913`). `advanceBridge` passes it through (`solana/dispatcher.ts:398`),
     so the burn reads "in flight" for the life of the store. Fix: a reverted burn receipt is permanent and closes
     the crossing, and the escalation says that nothing left Base.
   - **-20** (proof: local `redteam/RT-20261126-20` @ f7ce8165): one donated unit of USDC, or a close's dust, makes
     the idle-only burn's fee bound revert (`policy.ts:346`, `:376`; `StrategyRouter.sol:659-661`). The simulation
     revert is classed FAILED (`keeperDispatcher.ts:862`), and FAILED blocks the reserve fallback, which only
     REFUSED takes (`solana/dispatcher.ts:234`). Fix: `planBurn` returns NOTHING when the burnable amount cannot
     carry the fee, and a simulation revert (nothing broadcast) is REFUSED, never FAILED.
   - **-30** (proof: local `redteam/RT-20261126-30` @ 9b003407): `summarizeBurns` never reads `KeeperLegKept`
     (`contracts/src/router/StrategyRouter.sol:893-903`). Fix: read it, and have the CONFIRMED note and the
     zero-burn FAILED name the kept leg, as `repaidNothingError` does on the unwind path.
   For -20, -27 and -28, a fix that changes only the message text or only the mock leaves the original test
   failing. Money path, plan mode. touches: `agent/src/dispatch`, `agent/src/solana`, `agent/test`,
   `contracts/test/mocks`.
43. [~ 2026-12-02 triage, wave 2] **A second Solana source before an irreversible Base burn** (RT-20261126-6, Medium, red team 2026-11-26; proof:
   local `redteam/RT-20261126-6` @ 4bc05cfd). The bridge route is decided on one Solana RPC (remote procedure
   call) node's simulated obligation (`agent/src/solana/dispatcher.ts:189-233`, `reader.ts:127-160`). Nothing on
   either chain checks the rung before `closeLpAndBurn` on Base. A lying Solana RPC provider can therefore make the
   honest keepers, on its word alone, close the user's whole LP (liquidity provision) and burn it home. The swap
   band and Circle's fee are lost, and the USDC is left idle or undelivered. RISKS trust item 7 promises that a
   lying RPC yields UNKNOWN, not action. Latent until `KeeperBaseBurner` is wired. Fix (from the exploit test,
   because the audit has no write-up for it): before the burn, re-read the obligation through a second,
   independently operated Solana RPC, and refuse the bridge if the two disagree or the second cannot be read. The
   honest-RPC control still burns nothing. Founder question: which second provider, set as a new variable beside
   `SOLANA_RPC_URL` (`agent/src/solana/config.ts:121`). Take it after the cross-chain burn item (same dispatcher).
   Money path, plan mode. touches: `agent/src/solana`, `agent/test`.
44. [x] 78b822f, c49f32f, 93a4936 (the keeper bound to the hash of the lending-contract list the owner allowed; any accepted change pauses it until the owner allows again; an open consents only to a one-contract list; /new adds the explicit allow, every contract shown; the dashboard shows the pause and the re-allow — founder's choices; router 24,554 B) **Closing in a venue-change window does not protect** (RT-20261124-7, Medium; proof: local
   `redteam/RT-20261124-7` @ `adcb164e`, `contracts/test/redteam/RedTeamVenueSwapAfterExit.t.sol`): the dashboard's
   pending-venue banner (`web/app/dashboard/page.tsx:418`) says "close the position or revoke your keeper permission",
   but no exit clears `keeperAssetAllowed` (`StrategyRouter.sol:566`, set at `:577-581` and `:1115-1118`, checked at
   `:466`; the row's `:989-993` has moved). If the user keeps a grant for another position, after the timelock the
   honest keeper's `unwind` on the closed asset runs the swapped-in venue in its repay leg (`_repayAcross`), which
   withdraws the user's other collateral (WETH on Aave) to the attacker, who must hold the registry owner (the Safe).
   `7a702e5`'s keeper-withdraw refusal does not stop it: the proof's unwind withdraws nothing. Fix: record the venue a
   keeper may use per account and asset where `keeperAssetAllowed` is set, and refuse a keeper `unwind` when
   `_exitVenues(asset)[0]` differs; the banner says only revoking protects (or the web's Close sends
   `setKeeperAsset(asset, false)` in the same batch); the keeper pauses on `VenueChangeAccepted`. Take after item 10
   (same router and keeper files). Money path, plan mode. touches: `contracts/src/router`, `contracts/test`,
   `web/app/dashboard`, `agent/src`, the generated ABI (application binary interface) files.
45. [x] 214eeac, 43456ef (a failed getCode or accountOf fails the account read; "new" re-checked before any prompt; the dashboard says a read failed instead of "No positions yet."; the red-team signing fake made consistent, founder-approved) **A failed `getCode` reads a returning account as new** (RT-20261124-16, Medium; proof: local
   `redteam/RT-20261124-16` @ `6a805a8c`, `web/test/redteam-getcode-regrant.test.ts`): one failed `eth_getCode`
   (`web/lib/reads.ts:915`, `.catch(() => undefined)`; the row's `:857-859` has moved) makes the account read as not
   deployed, so `/new` sizes the re-grant from zero debt (`web/lib/keeper.ts:263`), skips the live-grant read
   (`web/lib/execute.ts:191`) and drops every held position's keeper budget line: RT-20261124-1's outcome by another
   read, which RT-1's fix does not close. A rate-limited or lying public RPC (remote procedure call) is enough. Fix:
   do not swallow the failure; `readAccount` throws or keeps `deployed` three-valued (deployed / not deployed /
   unread), so `grantDebtUsd` refuses, and `runOpen` reads the predicted account's code itself at sign time. Money
   path, plan mode. touches: `web/lib`, `web/app/new`, `web/test`.
46. [x] 867f2f2, dc44945 (a sent open whose result could not be read ends in "do not sign again" with a read-only Check again; never a second permit or open; the keeper permission pointed to the dashboard — founder) **"Try again" after a sent open opens a second position** (RT-20261126-7, Medium; proof: local
   `redteam/RT-20261126-7` @ `7198d420`, `web/test/redteam-open-retry-double.test.ts`): once the open is sent, a
   failed receipt read (`web/lib/execute.ts:110`, reached from the open at `:263`) escapes `runOpen`; no attacker is
   needed, a rate-limited or slow public RPC (remote procedure call) is enough. SignStep's catch
   (`web/components/wizard/SignStep.tsx:180-182`, in `start()` at `:157`; the row's `:163-177` has moved) then shows
   "Try again from where it stopped" (`:305`), which re-runs the whole flow and signs a second Permit2 permit and a
   second open of the same size. Fix: once the open's hash is reported as submitted, never return to the start;
   catch the receipt failure in `runOpen`'s open branch and say the open was sent (with its hash) but its result
   could not be read, do not sign again, check Positions; resume from the receipt, never the Permit2 step (the grant
   step is already guarded this way, `:271-290`). Money path, plan mode. touches: `web/lib`,
   `web/components/wizard`, `web/test`.
47. [x] 2c0b090 (behaviour already latched by 8669139; the latch is named `disowned` and its rule is `entryDisownedLatch` in web/lib/entry.ts; no later read lifts it) **The bridge-in forgets "do not send ZEC to it"** (RT-20261124-2, Low, red team 2026-11-24): after a status
   read answers 404 (not found) or a mismatch, the next read that times out comes back "unreadable" and
   `setStatus` overwrites it (`web/components/ZecBridgeIn.tsx:150`, in the polling block `:148-158`);
   `disowned` (`:205`) looks only at the latest read, so the send prompt and the Copy button come back for an
   address the bridge has just disowned. Smallest fix: latch a disowning read in its own state, set in `tick()`
   on not-found or mismatch, cleared only in `discard()` (`:117`), and derive `disowned` from it; an unreadable
   read must never lift it (a later good `PENDING_DEPOSIT` read may, if the founder wants). The same expression
   under a new name is a bypass. proof: local `redteam/RT-20261124-2` @ `31939b39`
   (`web/test/redteam-entry-disowned.test.ts`). Money path (a deposit address), plan mode.
   touches: `web/components`, `web/test`.
48. [x] 4a4bc54, f1e71aa (only debt above dust exposes an account to a venue's own problems; a disabled asset's position is still read and valued, its failed reads fail closed only for a holder who owes — both loosenings founder-approved) **The keeper goes blind on a non-Aave venue** (RT-20261124-10, Low; RT-20261124-17, Low): two ways
   `evaluateOtherVenue` (`agent/src/engine/venueValuation.ts`) turns an account UNKNOWN, so no rung fires.
   RT-10: an outsider's 1-wei Morpho `supplyCollateral` on the victim's behalf, on a venue where the victim owes
   nothing, values to 0 for an 18-decimal asset (`:178`), or, while that venue has a problem this tick, marks
   it "exposed" (`:154`, `:157`); latent until an 18-decimal asset, or cbZEC (D18) for the second half, is on
   Morpho. RT-17: `VenueReader` reads thresholds and collateral only for ENABLED assets
   (`agent/src/services/venues.ts:249-251`, `:291-299`), so the registry owner's immediate
   `setEnabled(asset, false)` turns a live Morpho loan into "debt with zero collateral" while the dashboard
   says active. The audit writes no fix; the tests' safe outcomes are: collateral with no debt behind it
   changes nothing (the account stays OK), and a disabled asset with debt is still read, valued and protected
   (the venue still answers for it on chain). RT-10's lines moved in `2316a68` (row: `:144-147`, `:168`).
   proof: local `redteam/RT-20261124-10` @ `9927df72` (`agent/test/redteam-donation-morpho-dust.test.ts`),
   local `redteam/RT-20261124-17` @ `c33a1295` (`agent/test/redteam-disabled-asset-protection.test.ts`).
   Money path (keeper rungs), plan mode. touches: `agent/src/engine`, `agent/src/services`, `agent/test`.
49. [x] f617a81, c39505f (K-8 ported to Base: an observe-only process leaves a keeper's SENT or maybe-sent record for a keeper and tells it once; a keeper re-arms, uncounted, a rung an observe-only process refused — founder-approved) **An observe-only restart abandons in-flight Base sends** (RT-20261124-13, Low): with no `KEEPER_PRIVATE_KEY`
   for one tick, `ObserveOnlyDispatcher` answers every action and every confirm REFUSED permanent
   (`agent/src/dispatch/observeOnly.ts:49`, `:53`); the monitor marks the record ABANDONED and escalates
   "grant-misconfigured" (`agent/src/monitors/healthMonitor.ts:482-486`), and `reArmIneffective` re-arms only
   CONFIRMED rungs (`:939`), so the emergency rung stays latched after the key returns. Fix (the audit: "the
   same story for K-8", fixed on perps only): port it. A record already sent is left waiting for a keeper-mode
   process (`LEFT_FOR_KEEPER`, `agent/src/perps/dispatcher.ts:495-498`), stays SENT with no re-grant page to
   the owner, and a keeper re-arms a rung an observe-only process refused (`agent/src/perps/monitor.ts:509`).
   healthMonitor lines moved (row: `:365-369`, `:821`). proof: local `redteam/RT-20261124-13` @ `db2133a1`
   (`agent/test/redteam-base-observe-restart.test.ts`). Money path (keeper rungs), plan mode.
   touches: `agent/src/dispatch`, `agent/src/monitors`, `agent/test`.
50. [x] 388100f, c9365a6 (a burn only for a factory-made account; a burn that burned nothing — reverted or no router event and no Circle event, at Base's safe head — ends its crossing and closes the bridge, founder; CCTP events only from Circle; scene (c) already fixed by 34) **A contract posing as a paired Base account steers the cross-chain keeper** (RT-20261124-15, Low; latent until
   a process constructs `KeeperBaseBurner`, `agent/src/solana/keeper.ts:161`): `setSolanaRecipient` takes any
   caller (`contracts/src/router/StrategyRouter.sol:584-587`), and `dispatchBurn`
   (`agent/src/dispatch/keeperDispatcher.ts:777`) checks only that record and the target's own `grantOf`, then
   sends with an estimated gas limit and no cap (`:880-882`): keeper gas drained, real crossings delayed. The
   audit writes no fix; the test's four safe outcomes are: (a) refuse, permanently and before any send, an
   account the factory never made; (b) a burn receipt that reverted or carries no router `BurnedToSolana` is
   terminal (today FAILED but not permanent, `:913`, `:915`, so the crossing stays open forever); (c) N stuck
   crossings delay a real one in the Solana resume pass by at most ceil((N+1)/budget) ticks (the offset moves
   by one today, `agent/src/solana/monitor.ts:269`); (d) `summarizeBurns` takes `MessageSent` only from
   Circle's transmitter (`:448`). Lines moved (row: `:720-747`, `:797`, `:823-826`, `:856-858`; router
   `:547-550`). proof: local `redteam/RT-20261124-15` @ `7149a11f` (`agent/test/redteam-fake-pair.test.ts`).
   Money path (the burn by CCTP = Circle's Cross-Chain Transfer Protocol), plan mode.
   touches: `agent/src/dispatch`, `agent/src/solana`, `agent/test`.
51. [x] 3aaf284, f6df8b2 (the grant's 30 days on this computer's clock; refused before any prompt when the clocks differ by 30 days or more, either way — founder; compared once; ten tests' fixed chain time moved to now, founder-approved) **The Solana grant's 30-day expiry trusts the RPC's clock** (RT-20261124-24, Low): `/solana/new` takes `nowS`
   from `connection.getBlockTime(slot)` (`web/app/solana/new/page.tsx:129-130`), the grant's expiry is that plus
   30 days (`web/lib/solana/plan.ts:208`), and `grant.rs:45` checks only `expiry_ts > now`. A lying Solana RPC
   (remote procedure call) has the user sign "for 30 days" a grant that dies in two minutes, or never. The
   test passes when the open refuses to sign or the encoded expiry is 29 to 31 days from the host's own clock:
   compare the block time with the host clock and refuse when they disagree, or take the expiry from the host
   clock. The same `nowS` feeds `existingFromPosition` (`page.tsx:134`). An upper bound in `grant.rs` is a
   program change the proof does not require. Lines moved (row: `page.tsx:95-96`, `plan.ts:145`). proof: local
   `redteam/RT-20261124-24` @ `eab49bf2` (`web/test/redteam-solana-grant-expiry.test.ts`). Money path (a grant
   the user signs), plan mode. touches: `web/app/solana`, `web/lib/solana`, `web/test`.
52. [x] 32584d8, d9ffd53 (a venue is "other" only when it proves it — PROVIDER() names another provider or MORPHO() answers; "unknown" is unreadable, refuses the grant and the Close's collateral withdrawal) **A dropped `PROVIDER()` read doubles the keeper grant** (RT-20261124-25, Low): in `readVenueHealth`
   (`web/lib/reads.ts`) a `PROVIDER()` row that does not come back classifies the Aave venue as "other" (`:590`),
   so its debt is counted a second time in `otherDebtUsdc` (`:628`) and the pool-versus-venue cross-check, which
   needs an "aave" venue, is skipped (`:1030-1036`); `grantDebtUsd` (`web/lib/keeper.ts:261-269`) then sizes
   every grant line at twice the debt. It costs money only with a stolen keeper key. The audit writes no fix;
   the test passes when an unreadable `PROVIDER()` row makes the grant sizing refuse, or yields the real debt
   (within 1 %), never about twice it, for example by reading that venue as unreadable rather than "other".
   Lines moved (row: `:531`, `:570`, `:972-980`). proof: local `redteam/RT-20261124-25` @ `a5380c71`
   (`web/test/redteam-provider-row.test.ts`). Money path (grant sizing), plan mode.
   touches: `web/lib`, `web/test`.
53. [~ 2026-12-02 triage] taken back from `docs/BACKLOG.md` §9 Z-2 (founder 2026-12-02: close every open red-team row). **A contract-wallet owner's perps margin is stranded on HyperEVM** (RT-20261124-26, Low; latent, no screen calls
   it yet): `setPerpRecipient` (`contracts/src/router/StrategyRouter.sol:692-702`) certifies the HyperEVM account
   of any owner, a Safe or a Coinbase Smart Wallet included, and with `PERP_FACTORY` = 0 (the default,
   `contracts/script/Deploy.s.sol:335`) checks nothing; `burnToPerp` (`:713-742`) then mints the margin to an
   account only that contract address could operate on chain 999, where it has no code. The audit writes no fix;
   the test passes when the setter or the burn refuses a contract owner (one with code on Base), whether or not
   `PERP_FACTORY` is set, and an EOA (externally owned account) owner still onboards. Lines moved (row:
   `:655-664`, `:676-705`). proof: local `redteam/RT-20261124-26` @ `b2326417`
   (`contracts/test/redteam/RedTeamPerpContractOwner.t.sol`). Money path (the CCTP burn to HyperEVM), plan
   mode. touches: `contracts/src/router`, `contracts/test`, and the generated ABI files if a new error is added
   (shared with 7b-1: whichever lands second regenerates them).
54. [x] 3467117, 3d7e10f (K-8 on Solana with attempts > 0 left for a keeper — founder; refires reset per episode; no burn without CCTP_LOOKUP_TABLE; held work told once; a keeper's maybe-sent record never superseded in observe-only) **RT-20261126-3 and -5: two perps keeper fixes the Solana keeper never got** (both Low, red team
   2026-11-26). RT-3 (K-8): one tick without `KEEPER_SOLANA_KEYPAIR` and the observe-only `confirm` answers
   every in-flight `keeper_protect` and every open crossing "permanent: nothing was ever sent"
   (`agent/src/solana/dispatcher.ts:696`; the row cites `:649`, code moved), the result handler marks it
   `permanent:` (`agent/src/solana/monitor.ts:592-595`, cited `:566-569`), and the resume pass ABANDONS it
   (`:285-288`): a rescue in flight is dropped and burned USDC left undelivered (recoverable by hand). RT-5
   (PK-9): `rungRefires` is not cleared when an episode ends (`monitor.ts:380`, cited `:353-354`), so lifetime
   refires run out and a later episode's rung stays latched. Red team's fix, port the perps twins: an
   observe-only process leaves SENT records and crossings alone (perps: `agent/src/perps/dispatcher.ts:498-504`,
   `OBSERVE_ONLY_SENT_NOTE` at `:468`), and `patch.rungRefires = {}` at episode end (perps:
   `agent/src/perps/monitor.ts:377-379`) in both `SolanaMonitor` and Base's `HealthMonitor`
   (`agent/src/monitors/healthMonitor.ts:707`, the same gap; the write-up names both). proof: local
   `redteam/RT-20261126-3` @ `7df27825`, `redteam/RT-20261126-5` @ `edecb499`. RT-3's fix must also cover a
   second entry (AUDIT-2026-11-26, sixth hunt): a crossing whose delivery is refused for the lookup table
   (`CCTP_LOOKUP_TABLE` unset, or a null `getAddressLookupTable`, `agent/src/solana/dispatcher.ts:500-508`) is
   REFUSED permanent, then ABANDONED by the resume before the crossing exemption is checked (`monitor.ts:284-289`);
   open crossings are never abandoned on a "permanent:" marker, and the bridge route refuses when no table is set.
   Money path, plan mode. touches: `agent/src/solana`, `agent/src/monitors`, `agent/test`.
55. [x] 6ce746c (folded into item 20; the reader it names is deleted, its classes pinned in `web/test/exit-quote-reader-classes.test.ts`) **RT-20261126-8: Door 1's quote reader takes quotes the entry reader refuses** (Low, red team
   2026-11-26; latent: the exit is switched off and its proxy is unbuilt). `isQuote` (`web/lib/exit.ts:114-118`)
   checks only that each field is present and typed (strings non-empty, the expiry a finite number), and the
   branch that accepts it (`:88-97`) checks only the echoed address and amount, so an expired quote, a zero,
   negative or non-numeric ZEC amount and a fee larger than the input all pass. The row names no separate fix;
   it measures the reader against the entry reader, which refuses all of these: give Door 1's reader the same
   refusals. Item 20 deletes this reader with `fetchExitQuote`'s proxy ((b)) and gives the new exit quote
   `readEntryQuote`'s strictness ((a)), so land it with item 20 and carry the red team's seven failing cases
   into its tests. proof: local `redteam/RT-20261126-8` @ `c6b5c708`
   (`web/test/redteam-door1-quote-reader.test.ts`, 7 fail). Money path, plan mode (with item 20).
   touches: `web/lib`, `web/test`.
56. [x] fe1ba32 (open refuses an isolated-only market, health and the keeper's protect refuse an isolated short, each by name; no exit gated; review's two older points are 154 and 155; awaiting the red team's verification) **RT-20261126-22: the perps venue ignores isolated margin** (Low, red team 2026-11-26). `_live`
   (`contracts/src/venues/HyperliquidPerpVenue.sol:587-589`) checks only szDecimals and maxLeverage, and
   `_short` (`:604-611`) never reads `pos.isIsolated`, while the keeper refuses both by name
   (`agent/src/perps/valuation.ts:97` P1, `:136` P4) and the design runs on cross margin only (D28). If
   Hyperliquid marks ZEC isolated-only, `open` sends a short and records a cross-margin distance (about 50 %)
   for a position liquidated on a move of about one leverage step, and `health` prices it as cross: a position
   the keeper will not protect, opened by the product's own button. Red team's fix: refuse an open when
   `onlyIsolated` and a health read when `isIsolated`, each by a named error, as the keeper does. A new error
   changes the ABI (application binary interface): regenerate it (`scripts/verify-abi.mjs --write`,
   `web/scripts/sync-abi.mjs`) and run the agent's ABI seam. proof: local `redteam/RT-20261126-22` @
   `ccc83378`. Money path, plan mode. touches: `contracts/src/venues`, `contracts/test`, `contracts/abi`,
   `web/lib/abi`, `agent/src/abi`.
57. [~ 2026-12-02 triage] **RT-20261126-23: the health factor (HF) the user is shown is not the HF the open lands at** (Low, red team
   2026-11-26). The web sizes a fixed USDC borrow from the browser RPC's Aave price and LT (liquidation
   threshold) (`web/lib/reads.ts:295-310`, `web/lib/math.ts:101-102`), `runOpen` (`web/lib/execute.ts:143`)
   re-reads neither, and `OpenParams` / `BorrowOnlyParams` (`contracts/src/router/StrategyRouter.sol:101-125`)
   carry no minimum HF, so the router checks only the registry floor (`:792`). An RPC lying 24 % high on cbBTC
   opens a "Sheltered 1.55" choice at 1.25 and skips the below-Sheltered acknowledgement; with an honest RPC, a
   10 % fall between Review and signing lands 1.55 at 1.395. The audit records no smallest fix; the gap the row
   names is a minimum HF the owner signs, set from the Review, below which the router refuses the open.
   Founder question first: is that minimum the shown HF itself (any downward price tick before inclusion then
   reverts the open, the question item 1 (b) asks for cbZEC) or a stated margin under it? proof: local
   `redteam/RT-20261126-23` @ `1babcb5e`. Money path, plan mode (a struct change: regenerate the ABI, run the
   agent's ABI seam). touches: `contracts/src/router`, `contracts/test`, `contracts/abi`, `web/lib`,
   `web/test`, `agent/src/abi`.
58. [~ 2026-12-02 triage] taken back from `docs/BACKLOG.md` §9 Z-3 (founder 2026-12-02: close every open red-team row). **RT-20261126-26: klend's obligation rent is stranded in the Account PDA** (Low, red team 2026-11-26).
   The wallet pays each obligation's rent (fee payer in `kamino::ix_init_obligation`, `kamino.rs:498`, called
   from `solana/programs/oilskin/src/instructions/deposit.rs:61` on a reopen and `init_account.rs:101` on the
   first open); klend refunds it to the Account PDA (program-derived address) when it closes an emptied
   obligation (the PDA is the writable owner in `ix_withdraw_v2`, `kamino.rs:611-616`); and no instruction takes
   lamports out of the PDA (no `close_account`). Each close and reopen strands 24,165,120 lamports (about
   0.024 SOL), measured on localnet, and the wallet pays again. No attacker; the user's SOL is unreachable until
   an upgrade adds a way out. Red team's fix, either: an owner-signed instruction that moves the PDA's lamports
   above its own rent-exempt minimum to the owner, or pay the obligation's rent from the PDA so the refund
   returns where it came from. Take it after item 0's RT-20261124-19 (same program). proof: local
   `redteam/RT-20261126-26` @ `59ccc0a4` (`solana/tests/redteam-rent-sink.spec.ts`, keyless localnet).
   Money path, plan mode. touches: `solana/programs/oilskin`, `solana/tests`, `solana/idl`.
59. [~ 2026-12-02 triage] taken back from `docs/BACKLOG.md` §9 Z-4 (founder 2026-12-02: close every open red-team row). **RT-20261126-31: the cbZEC feed-age override the comment names is ignored** (Low, red team
   2026-11-26). The comment on `FEED_AGE_FLOORS_S` (`agent/src/keeper.ts:63-65`) names
   `PRICE_MAX_AGE_S_CBZEC`; `readPriceMaxAgeOverrides` (`agent/src/config.ts:246-254`) keeps the suffix's
   case and stores `CBZEC`; `buildFeedPolicies` looks up the exact symbol `cbZEC` (`agent/src/engine/feeds.ts:128`).
   So the 90,000 s floor stays, the startup row's source `floor` is the only sign, and an operator tightening
   the bound during a suspected ZEC/USD stall, or widening it through a quiet stretch, believes it applied
   (`PRICE_MAX_AGE_S_cbZEC` does work). Red team's fix: match the symbol case-insensitively, or refuse a
   `PRICE_MAX_AGE_S_*` key that names no wired feed; correct the comment (and `SETUP.md:87` if the rule
   changes). proof: local `redteam/RT-20261126-31` @ `84718ce0`. touches: `agent/src`, `agent/test`.
   **Queued 2026-11-27 from the red team's sixth hunt** (b82255a). RT-20261126-32 (High) is picked up by the builder
   grep, not queued; RT-20261126-39 is Suspected.
60. [~ 2026-12-02 triage, wave 2] **The Base keeper's slow sends: waits counted as attempts, and a fee nobody raises** (RT-20261126-33,
   -34, both Medium, red team 2026-11-26; perps' RV-state-3 fix never reached Base). -33: `recordResult`
   (`agent/src/monitors/healthMonitor.ts:963-964`) adds an attempt for every result except a REFUSED marked
   `waiting` (`agent/src/dispatch/types.ts:61` allows `waiting` on REFUSED only). So each re-confirm of an
   unmined SENT counts, and the replay guard's "still unmined … waiting" (`keeperDispatcher.ts:534`) comes
   back as a plain FAILED (`:586`, `:813`). After a few slow ticks, one real failure reaches
   `maxDispatchAttempts` and the repay or de-risk rung is ABANDONED for the episode
   (`healthMonitor.ts:488-493`), sometimes with its own transaction still in the pool. -34: both sends
   (`keeperDispatcher.ts:749-757`, `:881`) leave the fee to viem's default (max fee = 1.2 × base fee + tip),
   and nothing re-sends a nonce at a higher fee. One repay priced under a base fee that then climbs past its
   cap therefore holds up every later keeper send, for every account and every rung including the last resort
   (proven: base fee ×3, five ticks, an emergency unwind at HF (health factor) 1.04 never lands). Smallest
   fix: port perps' `reconfirm` (`agent/src/perps/monitor.ts:643-644`) and mark the replay guard's wait
   `waiting: true`, so neither one counts as an attempt. A SENT older than a bound is replaced at the same
   nonce with a fee that can be included (the current base fee times a headroom, capped), and escalated if it
   still does not land. The bound, the headroom and the cap are new settings, and the audit gives no values
   for them. Correct the runbook's §2 row "FAILED, retried with the same key"
   (`docs/CROSSCHAIN-RUNBOOK-2026-09-13.md:54`; rule 6). Land inside item 40 (same code; the red team says
   RT-20261124-11's fix lands with -34). proof: local `redteam/RT-20261126-33` @ `57bdde77`,
   `redteam/RT-20261126-34` @ `4721e554`. Money path, plan mode. touches: `agent/src/dispatch`,
   `agent/src/monitors`, `agent/src/config.ts`, `agent/test`, `docs/CROSSCHAIN-RUNBOOK-2026-09-13.md`.
61. [~ 2026-12-02 triage, wave 2] **A burn whose send answer was lost is sent again, or answered twice** (RT-20261126-35, Medium, red
   team 2026-11-26; latent until `KeeperBaseBurner` is wired). `dispatchBurn` persists `sentNonce` before the
   send (`agent/src/dispatch/keeperDispatcher.ts:870-872`; Solana's write is
   `agent/src/solana/monitor.ts:535`). When the send's answer is lost (a deadline, an RPC (remote procedure
   call) error after relay, a crash), it returns FAILED with no hash (`:886`). The Solana record then has
   `sentNonce` and no `bridge`, so `openBridge` and `bridgeInFlightAgeS` ignore it (`monitor.ts:85-87`,
   `:498-507`) and the route is the bridge again. Case A: the replay guard sees the nonce consumed and goes
   on; the burner only logs that a burn may be out (`agent/src/solana/baseBurner.ts:76-80`), and `planBurn`,
   sized by the unchanged Solana need, sends a second `closeLpAndBurn`. Case B: the first burn already closed
   everything, so `planBurn` returns NOTHING and the result is REFUSED. The same need is then answered in the
   same tick from the reserve or a keeper-funded ZEC sale (`agent/src/solana/dispatcher.ts:234`). In both
   cases nobody attests or delivers the first burn's USDC, and a withholding Base RPC causes this on every
   attempt. Smallest fix: treat a burn record with `sentNonce` and no bridge as possibly in flight. Before
   re-planning, look for the router's `BurnedToSolana` (`StrategyRouter.sol:206`) for the account since the
   record was created, and adopt it as the crossing. Until then, neither chain acts again for that need. Take
   it with item 42 (same crossing records), after item 40 (its `serialised()` wraps this nonce read and send).
   proof: local `redteam/RT-20261126-35` @ `c479df3b`. Money path, plan mode. touches: `agent/src/dispatch`,
   `agent/src/solana`, `agent/test`.
62. [~ 2026-12-02 triage, wave 2] **A retried rung still unwinds to the ladder the owner just replaced** (RT-20261126-36, Low, red team
   2026-11-26): a dispatch record stores `disarmHf` (`agent/src/store/keeperStore.ts:243`) but not the entry
   HF (health factor) it was fired under (the record is `:203-297`; the audit cites `:203-233`). `worldCheck`
   judges a resumed FAILED or REFUSED record only against that `disarmHf`
   (`agent/src/dispatch/keeperDispatcher.ts:1321-1376`, `disarmFor` `:1373-1375`), in the resume pass that
   runs before any evaluation (`agent/src/monitors/healthMonitor.ts:470-510`). An owner who repays or
   withdraws after a transient first failure gets a new ladder on chain (D9; `StrategyRouter.sol:520-525`,
   Solana `repay.rs:50`, `withdraw.rs:58`), and the keeper still unwinds to the old level. Proven: entry 2.00
   re-recorded to 1.62, and the keeper closes LP (liquidity provision) sized to the old 1.73 disarm. The harm
   is bounded by the owner's own action inside one episode. Smallest fix: store the entry HF a record was
   fired under, and supersede a resumed record when the on-chain record has moved. Checker's note, not the red
   team's: the Solana dispatcher reads the same stored `disarmHf` (`agent/src/solana/dispatcher.ts:187`); the
   proof is on Base only. After item 40 (same dispatcher and monitor); coordinate with item 36 (it changes how
   `entryHfWad` is written). proof: local `redteam/RT-20261126-36` @ `d0a84b65`. Money path, plan mode.
   touches: `agent/src/store`, `agent/src/dispatch`, `agent/src/monitors`, `agent/test`.
63. [~ 2026-12-02 triage, wave 2] **The Solana keeper misreads two Kamino reserve fields** (RT-20261126-37 Low, RT-20261126-38 Low, red team
   2026-11-26). -37: the USDC reserve's `borrowFactorPct` is decoded (`agent/src/solana/layouts.ts:279`) and never
   read. S5 recomputes the HF (health factor) without it (`agent/src/solana/valuation.ts:120-130`) and the policy
   sizes repays without it (`agent/src/solana/policy.ts:57-138`; checker's reading: `usdcNeededFor` `:66-71`, which
   the bridge route also asks, and the sale's withdraw bound `yLtv` `:107-108`), while
   `docs/SOLANA-ARCHITECTURE.md:233` says it touches only ZEC borrows. It is 100 on USDC today
   (`docs/VERIFIED-SOLANA-FACTS.md:78`); if Kamino's market owner raises it, every account with debt goes UNKNOWN
   (a 20 % disagreement at 120) while Kamino's own HF, the one liquidation uses, falls, and the repay would be
   undersized even with S5 relaxed. Fix: carry `borrowFactorPct` through S5, the repay sizing and the sale bounds,
   and correct SOLANA-ARCHITECTURE:233. -38: S2 refuses any account whose ZEC or USDC reserve `status` is not 0
   (`valuation.ts:90-91`), yet klend-sdk (Kamino's software development kit) 12.0.0 shows Hidden (2) raises no error
   and Obsolete (1) blocks only borrows and rollovers, not repay, withdraw or liquidation, and `keeper_protect`
   never reads it: Kamino hiding or winding down the market switches the whole Solana keeper off while liquidations
   go on. Fix: S2 refuses only a state that stops the keeper's own actions (the SDK shows none for Hidden, and for
   Obsolete none for repay or withdraw), and warns the owner rather than going UNKNOWN. The facts file records only
   status 0 (`VERIFIED-SOLANA-FACTS.md:73`): read what 1 and 2 block into it first (rule 3; -38 was not run on
   localnet). Same S2 block as item 37 (`valuation.ts:89`): land in sequence with it, and after item 0
   RT-20261124-19 (same agent folder, claimed). proof: local `redteam/RT-20261126-37` @ `72784947`,
   `redteam/RT-20261126-38` @ `3e20951d`. Money path, plan mode. touches: `agent/src/solana`, `agent/test`,
   `docs/SOLANA-ARCHITECTURE.md`, `docs/VERIFIED-SOLANA-FACTS.md`.
64. [x] a86f948 (design A, founder 2026-11-27: a leg is kept only at the full 200 bps on a quote at or below spot; the agent's slippage is exactly 200) **A keeper's slippage of 0 strands a deep pool's leg** (RT-20261126-40, Low, red team 2026-11-26; proof: local
   `redteam/RT-20261126-40` @ `f53e364d`, `contracts/test/redteam/RedTeamKeeperStrandsDeepLeg.t.sol`): item 9 keeps
   a leg only when the swap refuses on price, but `_requireKeeperQuoteBound`
   (`contracts/src/router/StrategyRouter.sol:984-1003`) caps `maxSlippageBps` at 200 bps (basis points;
   `KEEPER_MAX_SLIPPAGE_BPS`, `:72`) with no lower bound. A keeper key quoting at spot (or up to 100 bps above it,
   `KEEPER_QUOTE_MAX_SKEW_BPS`, `:68`) with `maxSlippageBps = 0` sets a floor no pool with a fee can pay; the catch in
   `_toUsdc` (`:891-903`) emits `KeeperLegKept`, and the unwind closes the position and repays from the USDC half
   only (the proof keeps all 4.5 WETH on a pool charging 0.08 %). Nothing is taken, but it breaks `docs/RISKS.md:962-963`
   (a leg stays unsold only where the pool really cannot absorb it); the agent's own 1-to-200 check
   (`agent/src/dispatch/quote.ts:93`) binds only the honest process. Fix: on the keeper path, catch a price refusal
   only when `maxSlippageBps` is at least a floor that covers the pool's fee (for example, require it to equal
   `KEEPER_MAX_SLIPPAGE_BPS`, or a minimum above the largest curated pool's `fee()`), and otherwise re-raise. Both
   attack tests pass, the control and `KeeperThinPoolLeg.t.sol` stay green, and a keeper at the +100 bps edge with the
   minimum slippage still sells on a fee-free deep pool. Checker's note: the agent's default `swapMaxSlippageBps` is
   100 (`agent/src/config.ts:223`, env range 1-200 at `:380`), so a router minimum above it must be matched there or
   the honest keeper's thin-pool leg reverts the unwind again (item 9's bug); if the fix adds a named error,
   regenerate the ABI (application binary interface) files and run the agent's ABI seam. After item 10 (same function; never in parallel). Money path, plan mode.
   touches: `contracts/src/router` (`_requireKeeperQuoteBound`), `contracts/test/audit-regressions`, maybe
   `agent/src/config.ts`.
65. [x] 1ac7122 **The live Solana dashboard prices a real loan from the September snapshot**
   (RT-20261127-50, Low, red team 2026-11-27; proof: local `redteam/RT-20261127-50` @ `391ba2a9`,
   `web/test/redteam-solana-snapshot-hf.test.ts`): outside demo mode a failed or pending yield-service read is
   "unavailable", never the snapshot, and the position card shows no health factor (HF) from a view that is not
   live. Not a money path (display only). touches: `web/lib/solana/hooks.ts`,
   `web/components/solana/SolanaPositionCard.tsx`, `web/test`.
77. [x] e980503 (founder approved the plan 2026-11-27) **The keeper's protect outgrows a legacy transaction**
   (RT-20261127-51, Low, red team 2026-11-27; proof: local `redteam/RT-20261127-51` @ `031d9b3e`,
   `agent/test/redteam-solana-oracle-txsize.test.ts`): send `keeper_protect` as a v0 transaction over the deploy-time
   lookup table (`CCTP_LOOKUP_TABLE`), legacy when no table is configured or it cannot be read, and a size error as a
   named FAILED, never a throw. Money path, plan mode. touches: `agent/src/solana/dispatcher.ts`, `agent/test`,
   maybe `solana/scripts/lookup-table.mjs`, `docs/SOLANA-DEPLOY.md`. Sequence with builder dd8b2a's two
   dispatcher follow-ups.
   **Queued 2026-11-27 from the red team's seventh hunt** (731c1b2, `docs/AUDIT-2026-11-27-redteam.md`).
   RT-20261127-2 (High) is being fixed by the red team on the founder's word; RT-20261127-10 rides with item 0;
   RT-20261127-50 is done (1ac7122); Suspected rows are not queued.
67. [~ 2026-12-02 triage, wave 2] **A stalled dispatch is never counted on the Solana and perps keepers** (RT-20261127-6, Medium, red team
   2026-11-27; proof: local `redteam/RT-20261127-6` @ `b011a033`,
   `agent/test/redteam-keeper-dispatch-deadline-silent.test.ts`, 2 pass, 2 fail): when a dispatch or a resumed
   dispatch hits its deadline, `agent/src/solana/monitor.ts:308` (resume) and `:439` (fire), and
   `agent/src/perps/monitor.ts:297` and `:458`, catch the `DeadlineError` and return before `recordResult`
   (`solana/monitor.ts:562`, `perps/monitor.ts:636`). The Solana dispatcher's own read deadlines throw the same
   error class (`withDeadline` on `confirmTimeoutMs`, `agent/src/solana/dispatcher.ts:275` through `:664`). A slow
   or withholding RPC (remote procedure call) node, or an ordinary provider slowdown, therefore leaves attempts
   at 0 and the record PENDING, and nothing escalates. Every rung, the emergency one included, retries for ever,
   and the owner is told only that the rung fired. Smallest fix: port the Base keeper's audit C-HIGH-3 stall
   counter and quarantine (`quarantineOrCount`, `agent/src/monitors/healthMonitor.ts:538-568`; the record's
   `stalls` field already exists, `agent/src/store/keeperStore.ts:245`). Count each stall, escalate critically
   after N stalls and name the stalled key, and tell the dispatcher's own read deadline apart from the
   monitor's. Base's cap is `maxRecordStalls` (default 3, `agent/src/config.ts:228`), and the Solana and perps
   keepers have no counterpart yet. This edits the same monitors as items 34, 38, 39, 41 and 54, so land them
   one after another, never in parallel. Money path, plan mode. touches: `agent/src/solana`, `agent/src/perps`,
   `agent/test`.
68. [x] e2cd4c8 + 00c1660 + c3d5a66 **One oversized discovery window stops Base and perps discovery for good** (RT-20261127-8, Medium, red team
   2026-11-27; proof: local `redteam/RT-20261127-8` @ `64b43aa1`, `agent/test/redteam-discovery-wedge.test.ts`,
   1 pass, 1 fail): `AccountDiscovery.scan` (`agent/src/services/discovery.ts:42`, its `getLogs` at `:54-55`)
   asks for a fixed `chunkBlocks` window (`discoveryChunkBlocks`, default 2,000, `agent/src/config.ts:215`). It
   has no way to shrink or skip that window. An error therefore exits before `onWindow` runs, `setCursor`
   (`agent/src/monitors/healthMonitor.ts:613`) never moves, and the failure is only logged (`:357`). An outsider
   can create enough accounts in one window to pass the provider's `eth_getLogs` result cap (modelled at 10
   results; no provider's real cap is recorded). That stops registration for good. Every account created after
   that window goes unregistered, unvalued and unprotected, while the web still shows its grant as active and no
   escalation fires. The perps monitor scans the same way through the same scanner (`agent/src/perps/keeper.ts:150`;
   scan `perps/monitor.ts:317`, cursor `:330`, log-only catch `:219`; not proven). Smallest fix: on a `getLogs`
   error, split the window in half, again and again down to a single block, and escalate critically any window
   that still fails. Never leave the cursor stuck without a word. Apply the same fix to the perps scan. Checker's
   note: splitting the window needs no cap value; a test that pins a real provider's cap records it first
   (rule 3). Item 33 changes the same `discover` functions, so land the two one after the other. Money path,
   plan mode. touches: `agent/src/services`, `agent/src/monitors`, `agent/src/perps`, `agent/test`.
69. [~ 2026-12-02 triage] **Empty accounts use up the independent price and switch real perps shorts off** (RT-20261127-7, Medium,
   red team 2026-11-27; proof: local `redteam/RT-20261127-7` @ `6ff3d49d`,
   `agent/test/redteam-independent-price-amplification.test.ts`, 2 pass, 1 fail): `PerpsReader.snapshot` fetches
   the independent mark once per account per tick (`agent/src/perps/reader.ts:260-268`; the audit cites
   `:260-266`). That mark is the second ZEC price, read from the venue's own info API (application programming
   interface, `metaAndAssetCtxs`, `agent/src/perps/config.ts:35`) beside the on-chain precompile. The fetch runs
   before an empty account is found to have no position (NO_POSITION, `agent/src/perps/valuation.ts:131`). An
   outsider who creates accounts through the public factory, paying only gas, uses up the API's quota. Once the
   API answers 429 (too many requests), check P3 (`valuation.ts:108-110`) fails closed and every real position
   goes UNKNOWN. The red team proved it with 20 empty accounts and a 5-call quota: the victim's repay rung never
   ran in 3 ticks, and 14 escalations went out. Smallest fix: fetch the independent mark once per tick and share
   it across accounts, since it is the same ZEC mark for each, or skip it for an account with no position. A
   cache per account does not fix it while the quota is smaller than the number of real positions. Checker's
   note, from the row: the Solana reader makes the same per-account call (`agent/src/solana/reader.ts:166-173`,
   `zecUsd()`; not proven). Take it in the same change or record why not. Money path, plan mode. touches:
   `agent/src/perps`, `agent/src/solana` (reader only), `agent/test`.
70. [x] (2026-12-07, builder; docs/AUDIT-2026-12-07.md) **Partly built, one half left open.** The record `lpOnlyId`
   (written by `openLpOnly`, re-recorded by the burn's close) and the keeper's book split (`bookOf`) are in: a Base
   rung never closes the loop's LP, the loop's `unwind` is not held to the Base gate, and the burn's line is unchanged
   at item 10's debt gate — a burn-side id refusal was built and withdrawn because it locked the last resort after an
   engine re-key. **Left open on chain:** a burn on a debt-free account naming an unrecorded (repaid Base loan's) id.
   **The cross-chain burn closes the LP that backs a Base loan on the same account** (RT-20261127-4, Medium, red
   team 2026-11-27; proof: local `redteam/RT-20261127-4` @ 88289ffe). **The burn half is fixed in `33a8711`** (item 10:
   the router refuses a keeper's `closeLpAndBurn`, ids or idle USDC, while the account owes on Base, and the agent
   names the refusal; the proof passes unchanged); awaiting the red team's verification. **Left: the mirror case
   below.** One
   owner has one `OilskinAccount`, and it can hold a Base leveraged position and the cross-chain loop's LP (liquidity
   provision) at once. `closeLpAndBurn` (`contracts/src/router/StrategyRouter.sol:637`) and `setSolanaRecipient`
   (`:584`) check neither for a debt nor for an LP-only id. `dispatchBurn` (`agent/src/dispatch/keeperDispatcher.ts:777`)
   → `planBurn` (`agent/src/dispatch/policy.ts:312-370`) names every LP id the account holds. No attacker is needed:
   on one price fall, two honest keepers act. A Solana rung burns the Base loan's LP to Solana and the Base debt stays
   (30,000 USDC in the proof). The Base keeper's `planAction` then finds no LP and no idle USDC, and the loan is
   liquidated. A lying Solana RPC (remote procedure call; RT-20261126-6, item 43) can cause this on demand. Red team's
   smallest fix: the router refuses `closeLpAndBurn` while the account owes on any venue, or the burn closes only ids
   that `openLpOnly` minted; and `dispatchBurn` refuses while there is a Base debt. Item 10's uncommitted diff (not on
   main) takes the second option on the keeper path (`lpOnlyPosition`, `KeeperIdNotLpOnly`; the agent's burn path
   lists only those ids). It adds no Base-debt refusal, so `planBurn` still burns the account's idle USDC; check that
   half. When item 10 lands, run the proof against it. The write-up also names a mirror case with no fix of its own:
   a Base keeper unwind spends the loop's `openLpOnly` LP first and leaves the Solana rung a sale or nothing. Test it.
   Money path, plan mode. touches: `contracts/src/router`, `contracts/test`, `agent/src/dispatch`, `agent/test`.
71. [~ 2026-12-02 triage] **The cross-chain reserve never answers the repay rung it exists for** (RT-20261127-5, Medium, red team 2026-11-27;
   proof: local `redteam/RT-20261127-5` @ 375b32f0). `reserve_units_for` (`solana/programs/oilskin/src/health.rs:143`)
   sizes the reserve to lift HF (health factor) from exactly the repay rung to its disarm level. The rung fires only
   strictly below the rung (`expected_rung`, `solana/programs/oilskin/src/instructions/keeper_protect.rs:77-85`), so
   the repay needed always exceeds the reserve: 4.1164 % against 4.1096 % of debt at HF 1.3999. Interest since the
   burn and the keeper's 50 bps margin widen the gap. `planProtect` plans repay-only only when idle USDC covers the
   need (`agent/src/solana/policy.ts:92`). Otherwise it plans a sale. The default keeper capital is 0
   (`agent/src/solana/config.ts:89`), so the sale is refused "keeper capital short" (`:129`, not permanent) and
   abandoned. `pair.ts` never bridges a repay rung (`:57`). On chain, a partial repay is `ProtectionIneffective`
   (`keeper_protect.rs:297`). The result: for every loop position, protection is off from the repay rung to the
   de-risk rung, and the reserve goes unused. BACKLOG O-7's premise is false ("the rung repaid what it had"; a top-up
   is "requested"); correct it in the same commit (rule 6). Red team's smallest fix: either size the reserve against
   the rung with a margin, or let `keeper_protect` accept a repay that spends all the Account's idle USDC, plan that
   repay, and route the rest across. Founder question: the first option changes D29 (1× the repay rung's need); the
   second fits D29. The agent test covers the plan, and the on-chain `ProtectionIneffective` half needs the program
   change too. Coordinate with item 37 (same instruction) and item 25 (same reserve). Money path, plan mode.
   touches: `solana/programs/oilskin`, `solana/tests`, `agent/src/solana`, `agent/test`, `docs/BACKLOG.md`.
72. [~ 2026-12-02 triage, wave 2] **The Solana keeper goes blind after a restart while discovery fails** (RT-20261127-9, Low, red team
   2026-11-27; proof: local `redteam/RT-20261127-9` @ `0d53676f`): the monitor keeps each account's view only in
   memory (`views`, `agent/src/solana/monitor.ts:110`), refilled only by a scan that succeeds (`discover`, `:325`);
   a failed scan is logged and the tick goes on (`:217-222`). In a freshly restarted process every registered
   account then has no view and is marked UNKNOWN, "account not found on chain this tick" (`:348-350`), without
   being read, so no rung fires for any account until a scan succeeds. An RPC (remote procedure call) outage or a
   refused `getProgramAccounts` at start is enough. The audit records no smallest fix; the gap the row names is the
   restart. Suggested: when a registered account has no view, read it by its address (a new one-account reader
   method, decoded with the same `decodeUserAccount` that `discover` uses, `agent/src/solana/reader.ts:96-115`)
   before calling it not found, and keep "not found" for an account the chain answered as missing. After item 0;
   items 34, 38 and 54 change the same monitor. Money path, plan mode. touches: `agent/src/solana`, `agent/test`.
73. [~ 2026-12-02 triage] **The direct Aero venue: a stale staking record, and a stake skipped for want of gas** (RT-20261127-11,
   RT-20261127-12, both Low, red team 2026-11-27; proof: local `redteam/RT-20261127-11` @ `050eabd8`,
   `redteam/RT-20261127-12` @ `f91a8b33`). -11: while 7b302e7's staking record holds an id, `_ownedBy`
   (`contracts/src/venues/SlipstreamLpVenue.sol:881-884`) answers only from `GAUGE.stakedContains` and never asks
   the NPM (the position manager); the record's only removals (`:277` in `close`, `:312` in `closeMany`) sit behind
   that check. An id that left the gauge another way (the owner's own raw exec, or Aero's emergencyWithdraw once
   enabled) is listed by `positionsOf` but `ownedPool` says not owned: close refuses it, the router's unwind closes
   nothing and the keeper skips it silently (`agent/src/dispatch/keeperDispatcher.ts:1161`); a raw re-stake
   recovers it. -12: `_stake` (`:682-716`) catches the gauge deposit's revert with no gas floor, and Aero's settle
   needs `gasleft()` above its 200,000 tape cap (VERIFIED-BASE-FACTS Addendum 26 §3), so a wallet estimate a little
   above the successful path mines the open unstaked, earning no AERO for its life (there is no re-stake entry); a
   keeper close is not exposed. The audit records no smallest fix for either. Suggested: when the record holds an id
   the gauge no longer lists, fall back to the NPM owner in this pool and let close drop the record; for -12,
   refuse the open when the deposit fails for want of gas (a `gasleft()` floor above the cap by a margin measured
   on Aero's fork, not guessed) or add a re-stake entry. -12 depends on Aero's deposit settling, which the fork has
   not confirmed: confirm it in `AeroFork.t.sol` first (rule 3). A new error or entry changes the ABI (application
   binary interface): regenerate it and run the agent's ABI seam. Money path, plan mode. touches:
   `contracts/src/venues`, `contracts/test`, maybe `contracts/abi`, `web/lib/abi`, `agent/src/abi`.
74. [~ 2026-12-02 triage] **An unreadable Aero penalty reads as none on the Close review** (RT-20261127-1, Low, red team 2026-11-27;
   proof: local `redteam/RT-20261127-1` @ `b5a8a872`): the venue reverts `PenaltyUnreadable`
   (`contracts/src/venues/SlipstreamLpVenue.sol:499-513`) so a penalty is never reported as none, but
   `readDirectPositions` turns that failed `earlyWithdrawPenalty` row into `earlyPenalty: null` (`web/lib/reads.ts:807-825`),
   the same value a position outside the window gets, and `buildUnwindPlan` (`web/lib/plan.ts:587-590`) leaves the
   forfeit sentence out. A flaky RPC (remote procedure call) or a failed read of Aero's factory is enough: the user
   closes inside the window unwarned and can lose up to all the AERO earned in it (70 blocks today). The audit records
   no smallest fix; the gap is one value for two answers. Suggested: carry "penalty unread" apart from "no penalty"
   (through `web/lib/positions.ts:102` and `web/app/dashboard/page.tsx:188`), and have the review say the penalty
   could not be read and that closing in the window may forfeit AERO. Land with or after item 35 (same reader); 7b-3's
   review carries the same wording. Not a money path (review wording; no signed value changes). touches: `web/lib`,
   `web/app/dashboard`, `web/test`.
75. [x] ca5a4c0 **Give 6fa248c the money-path review it skipped** (RT-20261127-13, Low, red team 2026-11-27; proof: none
   recorded; the row cites `git show 6fa248c`): item 11's commit added a deploy-guard refusal
   (`requireEngineRouteFactories`, `contracts/script/Deploy.s.sol:663`, called at `:435`) and a keeper start check on
   the swap route (`agent/src/services/swapFactory.ts`, called at `agent/src/keeper.ts:205-207`). It carries no
   `Money-path: yes` trailer, so it never got the fresh-eyes review the builder skill requires before a money path is
   pushed (`.claude/skills/builder/SKILL.md:52-56`). The audit records no smallest fix; the gap is the review itself:
   run `/code-review high`, or a review subagent that sees only `git show 6fa248c`, record the result in a dated
   `docs/AUDIT-*.md`, and queue any finding as its own item. The red team's notes already found the premise holds
   for the direct venue, whose swap is bound to its own pool (`Deploy.s.sol:604-617`). Review only, no code unless
   the review finds something. touches: `docs` (the review record).
76. [ ] **Bind the keeper's swap route to the LP pool's factory, not only its tokens and spacing** (review of
   `6fa248c`, R75-M1/L1/I1, `docs/AUDIT-2026-11-27.md`): the router's `_requireRouteIsLpPool` checks the LP pool's
   tokens and tick spacing. The Slipstream SwapRouter finds its pool from those on ITS factory. The deploy guard and
   the keeper start check cover only the curated menu's USDC pools. The engine also approves Uniswap v3 USDC pools
   (spacing 10 and 60), so a leg in one would swap in an Aerodrome twin if one exists. Read on chain first (rule 3)
   whether such twins exist. Preferred fix: the router reads `IFactoryView(pool).factory()` against the swap router's
   factory, held immutable, failing closed. Alternatively, the deploy and keeper checks walk the engine's
   `approvedPools`. Tests: a non-menu engine pool on another factory is refused by name, the guard is driven on chain
   8453, and the keeper wires its start check. Money path (plan first). touches: `contracts/src/router`,
   `contracts/script`, `agent/src/services`; the router is held by items 10 and 64, so wait for them.
78. [ ] **A cap on what one keeper LP close may raise** (founder, 2026-11-27, "gate now, cap later"; item 10's residual):
   below the repay rung's disarm a stolen keeper key may close an account's WHOLE LP and sell each leg at about
   88.7 % of fair after one held TWAP window (RISKS §10, RT-20261124-30). Bound the USDC one `execAsKeeper` batch's
   `unwind` calls may raise by the account's debt across its venues plus a slack the founder chooses (a transient
   per-account total, since the agent sends several unwinds and repays on the last, `policy.ts`), and re-size the
   emergency rung's "close everything" in the same commit so the last resort still lands. Founder decision first:
   the slack. Money path, plan mode. touches: `contracts/src/router`, `agent/src/dispatch`, `contracts/test`, `agent/test`.
79. [~ 2026-12-02 triage] **Read the venues' `healthFactor` gas on a Base fork** (item 10's plan, not done): the gate reads every exit
   venue's HF before a keeper LP close (Aave `getUserAccountData`; Morpho once per market). Measure both on a pinned
   Base fork with the deploy's markets and record them in VERIFIED-BASE-FACTS beside Addendum 7. Reading only.
   touches: `contracts/test/fork`, `docs/VERIFIED-BASE-FACTS.md`.
   **Queued 2026-11-27 from the red team's eighth pass** (20f7e93). RT-20261127-20 is Suspected, not queued.
80. [~ 2026-12-02 triage] **An honest keeper in a falling market keeps a leg the pool could have sold** (RT-20261127-21, Low, red team
   2026-11-27, eighth pass; proof: local `redteam/RT-20261127-21` @ `2422090a`,
   `contracts/test/redteam/RedTeamHonestKeeperFallingLeg.t.sol`, 3 pass, 1 fail): since `2ebc613` (design A) a
   keeper's leg is kept whenever its swap is refused on price at the full 200 bps (basis points)
   (`_requireKeeperQuoteBound`, `contracts/src/router/StrategyRouter.sol:1033-1057`, `keepable` at `:1056`; the
   catch in `_toUsdc` at `:931-946`, the audit's `:904-910`, emits `KeeperLegKept` at `:944`; lines on `33a8711`).
   The honest keeper quotes at the slot0 it read (`agent/src/dispatch/quote.ts:82-115`). If the price falls 0.3 %
   before the transaction lands, the floor (0.98 × the old spot, about 0.983 × the new) refuses a fill 1.8 % under
   the live spot, inside the 2 % the design says a keeper sells. The whole leg is kept and the position closed; the
   leg is then a bare token balance no later keeper unwind can sell, so the repay stays short by its value for the
   rest of the fall. No attacker, and not the residual `docs/RISKS.md` §13 states (`:1011-1013`, a keeper key at the
   +1 % skew edge). The proof's smallest fix: on the keeper path, clamp a seller-favourable quote down to the
   spot-implied quote before the adapter's floor is computed (`minOutFor` at `:916`, the swap's arguments at
   `:920-923`), so the floor is at most 0.98 × the live spot; a pool that truly cannot absorb the leg (the proof's
   3 % control) is still kept, and `KeeperThinPoolLeg.t.sol` and `KeeperKeepNeedsFullSlippage.t.sol` stay green.
   Bring RISKS §13's residual text in line in the same commit (rule 6). Item 10 has landed in the same file
   (`33a8711`; its §5 line is not ticked yet), so build on it; land in sequence with items 36 and 76 (same router).
   Money path, plan mode. touches: `contracts/src/router` (`_toUsdc`, `_requireKeeperQuoteBound`),
   `contracts/test/audit-regressions`, `docs/RISKS.md`.
81. [~ 2026-12-02 triage] **Verify first: `3d92da8` may already close the perps cap's settle-wait race** (RT-20261127-22, Low, red team
   2026-11-27, eighth pass; proof: local `redteam/RT-20261127-22` @ `ca2a683f`,
   `agent/test/redteam-perps-cap-settled-race.test.ts`, 1 pass, 1 fail): `31d5473`'s cap in `recordResult`
   (`agent/src/perps/monitor.ts:739`; `capNonce` read at `:759`, `sendSettled` awaited at `:766-768`, ABANDONED
   written at `:802-805`; the resume cap has the same shape at `:287-316`) did not re-read the stored `sentNonce`
   after the await. A nonce persisted and broadcast during it, by a dispatch the monitor had already given up on,
   dropped out of the in-flight view, and a second protect was planned beside it. A sub-case of the race item 0
   queued (`e502bd8`). The red team filed it at `80373b4`, before `3d92da8` landed; that commit retires a given-up
   attempt (`liveAttempt`, cleared on the deadline at `:327` and `:497` and at the top of `recordResult`, `:742`) and
   refuses its `persistBeforeSend` inside the store write (`:591`), which looks like this race. Run the proof
   unchanged against `3d92da8` first: if it passes, ask the red team to verify and close the row, no code. If it
   fails, the proof's smallest fix: a record whose stored `sentNonce` changed (or whose persisted-this-attempt flag
   was set again) while `recordResult` awaited `sendSettled` is not written ABANDONED but held FAILED for the resume
   path's cap, and the control (no concurrent write) still abandons in the cap tick. Money path, plan mode (if
   code). touches: `agent/src/perps`, `agent/test`.
82. [~ 2026-12-02 triage] **An uncurated cbZEC grant line blocks every keeper renewal** (RT-20261127-17, Low, red team 2026-11-27,
   eighth pass; proof: local `redteam/RT-20261127-17` @ `1aa1c2da`,
   `web/test/redteam-regrant-uncurated-cbzec.test.ts`, 2 pass, 1 fail): since `7b1ff61` (item 13) a carried live
   line needs a cap, and `grantLineCaps` (`web/lib/execute.ts:564-575`) gives cbZEC one only from a price it is
   handed. The dashboard's re-grant (`web/app/dashboard/page.tsx:313-339`) prices cbZEC only from
   `poolImpliedUsdPrices` over positions whose pool is in `CURATED_POOLS`. For a held cbZEC position whose pool left
   that list, `mergeGrantLines` (`web/lib/keeper.ts:300-302`, the audit's `:299-301`) refuses every renewal before
   expiry ("cannot check against a price"), and `/new`'s open with protection is refused the same way
   (`web/lib/execute.ts:252`). At expiry the line drops, the fresh grant has no cbZEC line, and the keeper's unwind
   of that position reverts `TokenNotBudgeted`. No attacker: an ordinary delisting, which 7b-3 makes when it
   retires `aero-cbzec-usdc`. The proof's smallest fix: a re-grant that carries a live cbZEC line for a held
   position keeps a bounded cbZEC line, priced from a source independent of the curated list (the ZEC/USD feed the
   keeper already uses, or the position's own on-chain pool), rather than refusing. **Must land before 7b-3.** Take
   the price source with item 1 (it adds the dashboard's own Chainlink ZEC/USD read, founder answers (a) and (e)),
   and land in sequence with item 35 (same merge path). Money path, plan mode. touches: `web/lib`,
   `web/app/dashboard`, `web/test`.
83. [~ 2026-12-02 triage] taken back from `docs/BACKLOG.md` §9 Z-5 (founder 2026-12-02: close every open red-team row). **The Solana position card trusts a stale "live" view** (RT-20261127-19, Low, red team 2026-11-27,
   eighth pass; proof: local `redteam/RT-20261127-19` @ `2cbb931a`,
   `web/test/redteam-solana-card-stale-view.test.ts`, 1 pass, 2 fail): `SolanaPositionCard.tsx:26-28`
   (`web/components/solana`) prices from any view whose `source` is `live` and never reads `view.stale` or
   `view.sampledAt`. A read the yield service itself marked stale, or one hours old after the tab sat in the
   background (react-query keeps the last view), is shown as "ZEC $X now" with a health factor (HF) and a Healthy
   chip, and a holder near the ladder does not act. Item 65 (`1ac7122`, RT-20261127-50) covered only the snapshot.
   The proof's smallest fix: a view that is stale (`stale: true`, or `sampledAt` older than the sign gate's
   freshness window, measured against a clock read at render, not the page's mount-time `nowS`) prices nothing on
   the card: no numeric HF, no band chip, no "ZEC $X now". A fresh live view still shows all three.
   `canSignWithView` (`web/lib/solana/sign-gate.ts:27`) already holds that rule. Not a money path (display only).
   touches: `web/components/solana`, `web/test`.
84. [~ 2026-12-02 triage] **The Aero cbZEC note leaves out the automated cap operator** (RT-20261127-18, Low, red team 2026-11-27,
   eighth pass; proof: local `redteam/RT-20261127-18` @ `193c4959`,
   `packages/shared/test/redteam-aero-note-cap-operator.test.ts`, 1 pass, 1 fail): the `aero-xyz-usdc-cbzec` note,
   shown verbatim by the UI and served by `/v1/pools` (`packages/shared/src/pools.ts:275-276`), names only "one Aero
   multisig, with no timelock" as able to change or stop the emissions. `VERIFIED-BASE-FACTS.md` Addendum 26 §2
   (`:1575`) records a second `CAP_OPERATOR_ROLE` holder, an automated EIP-7702 (Ethereum Improvement Proposal)
   key, that can move the cap between 1e14 and 7.5e18 wei/s (it moved it three times in a day, Addendum 27 §3).
   Honest copy (CLAUDE.md rule 9); no reach today, since the pool is `offMenu`. The proof's smallest fix: the note
   names the automated single-key cap operator beside the multisig as able to change the emission rate, and still
   says there is no timelock. Land before 7b-3 switches the pool on, and use the same words in 7b-3's `RISKS.md`
   disclosure of Aero's powers. Not a money path (copy only). touches: `packages/shared`.
85. [ ] **The off-spot cap rests on a price read and a simulation at different blocks** (Low, fresh-eyes review of
   `a0516f4`, Next up 12): `readLpState` reads `poolSqrtPriceX96` at the latest block, then the value probes and the
   final `simulateContract` run at whatever block is latest by then (`agent/src/dispatch/keeperDispatcher.ts`). In a
   sustained fast market a move over 1 % inside that window can repeat every tick, and since item 12 a
   `KeeperQuoteOffSpot` wait past 120 s is counted, so a repay or derisk rung can be ABANDONED after ~120 s and three
   ticks (the last resort never is; each counted refusal is escalated). Pin the spot read and the final simulation
   to one `blockNumber` (or re-read `slot0` just before simulating), so an honest off-spot refusal cannot happen at
   simulation. Two smaller points from the same reviews: an attempt counted only because the cap ran out still
   widens `bandToleranceFor(attempts)`, which does nothing for this refusal; and past the cap the last-resort rung
   is paged twice a tick (`resumePending` and `recordResult`). Money path, plan mode. touches: `agent/src/dispatch`,
   `agent/src/monitors`, `agent/test`.
86. [x] e118e0d **RT-20261127-23: a pending registration switches every keeper burn off** (Medium, red team 2026-11-27; proof:
   local `redteam/RT-20261127-23` @ `85f2c76a`, `contracts/test/redteam/RedTeamPendingRegistrationBurnLever.t.sol`,
   1 pass, 1 fail). Item 10's `_requireNoBaseDebt` (`33a8711`) reads `REGISTRY.config(asset).venue` for every
   registered asset, a pending one included, and `register()` adds a disabled asset at once with no venue check, so
   one owner `register(anyToken, junkVenue, feed, false, "")` makes every keeper `closeLpAndBurn` revert
   `KeeperBurnWithBaseDebt`, and `cancelRegistration` undoes it as fast: an instant lever around the timelock.
   The red team's fix: skip an asset whose `activeFrom` is still in the future (a pending asset holds no position),
   or read `venueOf` plus `previousVenues`. It narrows a check, so plan mode and the founder's approval. Builder's
   own (item 10's author); next after item 20. Money path, plan mode. touches: `contracts/src/router`,
   `contracts/test/audit-regressions`.
   **Item 20 (bridge-out) landed 2026-11-27, built dark** (`359a48b`..`fff77af`): Solana ZEC, Solana USDC (after the
   close) and Base USDC (after a finished unwind and a sweep) out to a t1/t3 through 1Click, browser-direct; both locks
   shut. Left from its two fresh-eyes reviews:
87. [x] 323079d **Founder numbers for the bridge-out's send** (item 20 review, 2026-11-27): (a) a USDC quote's ZEC out has no
   bound against an independent price (review M2): choose the price source (the keeper's ZEC/USD feed, or the dashboard's
   read from item 1) and the band (e.g. within 10 % of `amountIn × price`) and refuse outside it; (b) the least time a
   deposit address must have left at the click — today `ENTRY_MIN_DEPOSIT_WINDOW_MS` (30 min), a placeholder; (c)
   whether a send may go while the bridge's status cannot be read (today: allowed once it answered about the address,
   and the screen says so; item 96 made the code enforce "once it answered"); (d) the largest `withdrawFee` a Solana
   ZEC → ZEC quote may state (item 96 holds `out ≥ in − withdrawFee` and the fee under what arrives, so a quote can
   still deliver as little as half the coin behind an inflated fee until this is set; the 2026-11-23 read's fee was
   32,000 zatoshi on 1 ZEC). Money path, plan mode. touches: `packages/shared`, `web/lib/exit.ts`, `web/components`.
   **Founder, 2026-11-29 (D39):** (c) kept, and on the bridge-in too (built: item 96 round two, item 101); (d) 1 % of
   `amountIn`, but a holder may withdraw above it if they accept the fee ("a user should have the ability to withdraw
   regardless of the fee size, as long as they are willing to pay"). (d) built: `c5e72ff`. **Founder, 2026-11-29 (D39):** (a) the best price source, "preferably less than .1%" — the
   source is Kamino's Scope ZEC price (index 430, the fresher of Pyth Lazer and Chainlink; VERIFIED-SOLANA-FACTS), and the
   band is set from a measurement of honest dry quotes against it (his choice: "measure, then set"), as close to 0.1 % as
   the data allows; (b) "30min seems like alot, lets do 10min" — 10 minutes for the bridge-out only (his choice), the
   bridge-in keeps 30 until the bridge's Zcash confirmation count is read. (b) built: `c9142ac`. (a) built: `323079d` (1.0 % band from 60 measured quotes; the D39 fee line now covers USDC origins too). Item 87 is done.
88. [x] b34c977 **The entry's readers get the exit's fixes** (rule 6; item 20 review M3, L1): `readEntryStatus`
   (`packages/shared/src/nearIntents.ts`) accepts a 200 that names the address but carries no request, or another
   coin; `entryQuoteWorseThan` misses a changed recipient or refund address and a fee where the preview had none. Port
   `readExitStatus`'s and `exitQuoteWorseThan`'s rules, with the entry's tests. Money path. touches:
   `packages/shared/src/nearIntents.ts`, `packages/shared/test`.
89. [x] b15384d **Lower the floor and the rungs toward Aave** (founder, 2026-11-28: "Lower toward Aave",
   after the comparison in `VERIFIED-BASE-FACTS` Addendum 31). Aave lets a borrow open at LT ÷ LTV (≈ 1.037 on Base
   today) and liquidates below HF 1; Morpho allows entry at 1.0. Oilskin's floor was 1.25 with rungs
   1.23 / 1.16 / 1.09 / 1.05. Below an entry of ~1.20 today's rung formula collapses (1.15 merges two rungs, 1.10
   inverts them), so this is a ladder redesign, not one number. Money path, plan mode, the founder's approval
   before code. Readings still owed before the plan: ZEC/USD drawdowns over the keeper's reaction window, the
   keeper's own cost per rung against the 12.7 % cbZEC liquidation incentive, Hyperliquid's margin rules (the perps
   module shares the rung factors), Kamino re-read. touches: `packages/shared/src/health.ts`, `solana` (generated
   ladder, program constants), `contracts` (`StrategyRouter.FLOOR_LADDER_ENTRY_HF_BPS`, `PerpHealthLib`,
   `CollateralRegistry` bounds, deploy scripts), `agent`, `web`, `prototype`, docs.
   **Stage 1, the speed gate — met (2026-11-29):** replaying every ZEC/USD round (`VERIFIED-BASE-FACTS` Addendum 32)
   for entries at 1.25 and 1.13 at every poll phase, today's 30 s keeper sends every emergency close before
   liquidation, the worst (2026-11-10, a 149 s fall from 1.05 to 1.0) with 114 s to spare
   (`agent/test/emergency-reaction.test.ts`). The TWAP guard never refused on the series; the founder kept it
   (2026-11-29). A 5 s poll near the bottom was built and dropped after review: the keeper's retry and escalation
   budgets count ticks, so it abandoned failing rungs ~6× sooner fleet-wide and anyone could switch it on with an
   account parked at HF 1.14. Not covered by the gate: a dispatch that fails and retries — on Solana the last resort
   is still abandoned after 5 failures (RT-20261126-1, Open, its own item) — and BTC/ETH price paths (not measured).
   **Done 2026-11-29** in five commits:
   - `bb4335d`, `9e83360`: the facts (Addenda 31 and 32: how Aave and Morpho bound, liquidate and warn; every
     ZEC/USD round on Base and its short-window falls).
   - `43d11b1`: Stage 1, the speed gate — met by today's keeper.
   - `4909d06`: Stage 2 — the floor is 1.13 everywhere it lives (shared, contracts, the Solana program, the keeper,
     web, yield, prototypes), and each milder rung sits a hysteresis above the next; the floor's ladder is
     1.12 / 1.09 / 1.07 / 1.05, and every ladder from an entry of 1.19 up is unchanged.
   - `b15384d`: Stage 3 — a 1.3 % cushion on cbZEC, 1 % on cbBTC / WETH at the stop (as Aave's app does), and a
     second tick under 1.25 that quotes how often ZEC fell that much within 24 hours.

   A correction the review of Stage 3 found: a hold position is NOT warn-only. The keeper repays from borrowed USDC
   left in the account while its permission is live; only once that USDC is spent, swapped or moved out (or
   protection is off) does nothing repay. Addendum 31 §6 said otherwise and carries a dated correction.
117. [ ] **Keeper retry and escalation budgets in seconds, then a faster poll near the bottom** (Next up 89's
   Stage 1 review, 2026-11-29). A 5 s poll below HF 1.15 widened the 2026-11-10 crash margin from 114 s to 139 s but
   was dropped: `maxDispatchAttempts`, the stall and refire caps and the per-tick escalations count TICKS, so a
   faster poll abandons a failing rung ~6x sooner fleet-wide and re-sends escalations ~6x as often, and one account
   parked at HF 1.14 would switch it on for everyone. Move those budgets to wall-clock time first, decide the fast
   poll per position from its own ladder, then add it. Money path (keeper rungs). touches: `agent/src`
   (`monitors/healthMonitor.ts`, `solana/monitor.ts`, `perps/monitor.ts`, `config.ts`), `agent/test`.
90. [x] 8464a52 (`MAX_ASSETS` = 16, the founder's number 2026-12-03; the 17th `register` refused by name, pending ones count, a cancel frees a slot; measured in 559d76e: a full list keeps an owner unwind at ~1.06M gas; not capped: `previousVenues` per asset, one timelocked change at a time) **A cap on the registry's asset list** (fresh-eyes review of item 86, Low, possibly Medium): after bootstrap
   `CollateralRegistry.register` pushes to `_assets` at once, with no timelock, no cap and no listing check for a
   disabled asset, and the keeper-burn debt check (`StrategyRouter._requireNoBaseDebt`) is O(n) over `assets()`, so
   the registry owner can register enough junk disabled assets to run every keeper `closeLpAndBurn` out of gas,
   instantly (each `cancelRegistration` is O(n) too). Smallest fix: a `MAX_ASSETS` checked in `register`, or keep a
   pending registration out of `_assets` until it activates. Gas per entry not measured (reviewer's estimate 7-9k):
   measure on a fork first (rule 3); the cap is the founder's number. Money path, plan mode.
   touches: `contracts/src/registry`, `contracts/test`, maybe `contracts/script`.
91. [x] 0cd1b6d **The signing-off copy says "Nothing has moved" when it cannot know** (Low, red
   team 2026-11-28, rule 9; proof `redteam/RT-20261128-12` @ 74c6056): the pin-mismatch reason in `web/lib/signingOff.ts`
   is shown exactly when the page has stopped trusting the chain's answers. Say only what the page knows (nothing was
   signed from it). Copy only, not a money path.
   touches: `web/lib/signingOff.ts`, `web/test`.
92. [x] 21c6135 **RT-20261128-1: a persisted perps nonce above the node's pending nonce wedges the account** (Medium, red team
   2026-11-28; proof `redteam/RT-20261128-1` @ e63876a): split the send-time pin check by direction (`nonce < pinTo`
   is not "taken") and keep `otherInFlight` from holding the last-resort rung behind such a record. The red team fixes
   it; money path, plan first. touches: `agent/src/perps/dispatcher.ts`, `agent/src/perps/monitor.ts`, `agent/test`.
   Reopened 2026-11-29 (bypasses of 21c6135); replaced by the journal of signed sends: the fifth design `00ca504` and
   v5.1 `398e5fe`..`4a9da23` (founder-approved; the pooled-node rig `72865f7`; RT-20261129-12 fixed in the same
   landing). Verified on main by the second session (4c60034); both rows closed.
93. [x] 74acc32 **RT-20261128-2: a Solana send that threw after broadcasting is called harmless and signed again** (Medium, red
   team 2026-11-28; proof `redteam/RT-20261128-2` @ 6bc3883): record the signed transaction's signature before it is
   sent; never "Nothing moved" for a send error that is not a wallet refusal. The red team fixes it; money path, plan
   first. touches: `web/lib/solana/execute.ts`, `web/lib/solana/copy.ts`, `web/components/solana/wizard`, `web/test`.
94. [x] 9f402d9 **RT-20261128-8 and -9: the cbZEC lane's guard numbers, and re-granting an existing cbZEC loan** (Low ×2, red team
   2026-11-28; proofs @ 0b679ac, 9caef65): read and compare the guard's peg bound, TWAP window, grace period and
   sequencer feed; price a re-grant without the open-only gates. The red team fixes them; money path, plan first.
   touches: `web/lib/cbzec.ts`, `web/lib/execute.ts`, `web/scripts/sync-abi.mjs`, the generated ABI, `web/test`.
95. [x] 9165f7d **RT-20261128-10 and -11: the Solana dashboard's clock, and one "earlier no selling" rule** (Low ×2, red team
   2026-11-28; proofs @ 8178a78, ee356d0): read chain time at the click for both sides of the compare and refresh the
   offer's clock; one exported `priorNoSell` helper used by both pages. The red team fixes them; money path, plan first.
   touches: `web/app/solana/page.tsx`, `web/app/solana/new/page.tsx`, `web/lib/solana/plan.ts`, `web/test`.
96. [x] 0daa142, b34c977 (round two: RT-20261128-3, -4, -5 reopened by `0f3f720`; item 87(c) answered by the founder 2026-11-28, an unreadable status never sends) **The bridge-out's send gate and readers: RT-20261128-3 to -7, -14 and -60** (Low ×6 and a
   Suspected, red team 2026-11-28; proofs `redteam/RT-20261128-3..7` @ cae7d6e, b657b01, bf08310, c0be91c, de27f63 and
   `redteam/RT-20261128-60` @ 63d5035): an unreadable status re-opens Send and a disowning 404 is not latched (-3); the
   deadline is measured on the page clock only (-4) and never against the request's own refund deadline (-60, with the
   entry reader's twin, rule 6); the status record is compared on five fields (-5); a ZEC → ZEC quote has no floor
   (-6); the Base send does not re-check the deadline after the sweep (-7); the echo's `confidentiality` and `insured`
   are unpinned (-14). Any number the fix needs goes into item 87's question. The red team fixes it; money path, plan
   first. touches: `packages/shared/src/nearIntentsExit.ts`, `packages/shared/src/nearIntents.ts`, `web/lib/exit.ts`,
   `web/components/ZecExitStep.tsx`, `web/components/ZecBridgeIn.tsx`, `packages/shared/test`, `web/test`.
97. [ ] **A standalone "move to my wallet" for coins idle in the account** (review of 1b, M1): after a borrow-only close
   whose sweep failed and the page was reloaded, the collateral sits in the `OilskinAccount`, which the account read
   does not count as a holding, so no Close card offers to move it (the retry works only while the panel stays open).
   Read the account's idle balances of the collateral tokens and offer `sweep` on its own. touches: `web/lib/reads.ts`,
   `web/app/dashboard`, `web/test`.
28. [x] faa0019 **Detect the connected wallets' ZEC and suggest the route** (founder, 2026-11-26; §4 row 1):
   on `/onboard`, read the connected Solana wallet's balance of the pinned ZEC mint and the connected Base wallet's
   balance of the pinned cbZEC address, in the browser, no signature, nothing sent to Oilskin's servers. A form
   found moves to the top and is preselected (an enabled form before a disabled one); a wallet read as empty
   says so and is listed last, not hidden; native ZEC and exchanges cannot be read and stay a question. Only the
   pinned addresses count, so a look-alike token never suggests a route. Not a money path (reads only).
   touches: `web/lib`, `web/app/onboard`, `web/components`, `web/test`, `web/e2e`.
66. [ ] blocked: the 7b work settling `SlipstreamLpVenue` (over EIP-170 now). **An oracle read the wallet's RPC cannot answer** (fresh-eyes review of Next up 14, H-1): the band's oracle
   bound (`requireBandCentreNearOracle`) and the unwind quote's cross-check read the Aave oracle over the SAME read
   RPC that reports the pool price, so a lying RPC can lie about both, or make the oracle read fail and the check
   skip. Options: an on-chain check of `slot0` against the oracle in the venue or router for pairs whose legs are
   both Aave reserves; or a second, independent read RPC pinned in config for the oracle. Then an unreadable oracle
   can refuse an open (two red-team controls, `redteam-claim-lpvenue` and `redteam-signing`, pin today's skip and
   would move with it). Money path, plan mode. touches: `contracts/src/venues` (SlipstreamLpVenue), `contracts/test`,
   `web/lib`, `web/test`.
   **Founder 2026-11-27:** on chain, and the Aero USDC/cbZEC launch pool first: `SlipstreamLpVenue`'s band check
   bounds the pool's live price against the cbZEC guard's `ChainlinkOracleAdapter` (Chainlink ZEC/USD), already in
   the deploy. The engine pools (Aave-priced) are not covered; stage 2 takes them off the menu.

**Triage batch (claimed 2026-12-02; the founder: "29 Medium, 37 Low and 24 Suspected are still marked Open … knock
them out", fixes without a plan read, parallel agents in worktrees).** Every red-team row still Open on 2026-12-02 that
no other builder holds. Items above marked `[~ 2026-12-02 triage]` are part of it; the rows below had no item.
Each group is one worktree branch `triage/<group>`; closing a row needs an independent verifier who did not write the fix.
Not taken: 42, 56, 68, 147, 149-153 (another builder holds them). Wave 2 (`agent/src/dispatch`, `agent/src/solana`)
starts after 42 and 147 land, so no file is edited by two builders at once.
- T1 contracts (router, registry, account): 57, 80, 53; RT-20261129-8 (the LP-closed note as a reason code),
  RT-20261129-60 (a grant aimed at a lending protocol). touches: `contracts/src`, `contracts/test`, ABI, `web/lib`.
- T2 venue: 73, 79. touches: `contracts/src/venues`, `contracts/test`, `services/yield`, ABI.
- T3 web exit/entry: RT-20261124-3, RT-20261124-20, RT-20261129-4, -5, -6, -7. touches: `web/lib`, `web/components`,
  `web/app/spot`, `packages/shared`, `web/test`.
- T4 web dashboard/plan: 74, 82, 83; RT-20261124-28, -29, RT-20261126-14, RT-20261128-16, -18, RT-20261129-3.
  touches: `web/lib`, `web/app`, `web/components`, `web/test`.
- T5 Solana program: 71, 58; RT-20261127-3, -14, -15. touches: `solana/programs/oilskin`, `solana/tests`, `solana/idl`,
  `agent/src/solana/pair.ts`.
- T6 perps keeper and config: 69, 81, 84, 59 (RT-20261126-31); RT-20261127-16, RT-20261126-25. touches: `agent/src/perps`,
  `agent/src/config.ts`, `agent/src/keeper.ts`, `packages/shared`, `agent/test`.
- T8 deploy and process: RT-20261124-4, RT-20261126-24 (`contracts/script`), RT-20261124-5 (`.claude/skills/builder`),
  RT-20261126-16, -17, -18 (`solana/scripts`, `docs/SOLANA-DEPLOY.md`), RT-20261128-13 (the money-path review the
  two commits skipped).
- Wave 2: 43, 60, 61, 62, 63, 67, 72; RT-20261126-15, -29, RT-20261128-15.

### Signatures and friction

"Minimal signing" is measured, not asserted. For each of the six actions,
`docs/FLOWS.md` is to record how many wallet signatures the flow takes, counted
from the code, before anyone tries to reduce it. A
change that lowers a count without widening what the keeper or Oilskin can do
is in scope. A change that lowers it by taking custody is not (D16).

## 6 · Still open for the founder

**Answered 2026-11-28 (Next up 89): 1.3 % for cbZEC, 1 % for cbBTC and WETH** (Aave's own app cuts a maximum borrow
by 0.99; 1.3 % covers 99 % of single ZEC/USD feed moves, VERIFIED-BASE-FACTS Addendum 32). Built in Next up 89's
Stage 3. **Asked 2026-11-27 (Next up 1's review): is 0.5 % the right sizing margin for a cbZEC borrow?** Answer (b) sized the
borrow 0.5 % under what the floor allows, read as "one feed-deviation step". The review pointed out that the
ZEC/USD feed publishes only when the price moves at least 0.5 % (998 of 999 publications, `VERIFIED-BASE-FACTS` Addendum 17). So a user
who picks the floor (HF 1.25) is undone by a single downward publication between the app's last check and the
block that includes the open. In that case:
- the wallet's gas estimate refuses the open after the approve and the Permit2 signature; or
- the open is mined and reverts with `EntryHfTooLow`, and the network fee is spent.

No funds are at risk either way. A position chosen at 1.26 or above is not affected. The options:
- (a) keep 0.5 %;
- (b) 1 % (two steps): the most a user can borrow at the floor falls by another 0.5 %;
- (c) keep 0.5 % and say in the review that a borrow at the floor can fail if ZEC falls 0.5 % before it lands.

Nothing a user sees depends on this until `setEnabled(cbZEC)`.

**Decided 2026-11-27 — the red team's role.** The red team built and pushed RT-20261127-2's fix itself
(`85dbdf3..58cecdc`) on the founder's word. That stands as a one-off. The CLAUDE.md rule is unchanged: the red team
writes audit records and proofs, and a builder writes the fix.

**Answered 2026-11-27 (D38: both horizons, one year and 30 days). Asked 2026-11-27 (7b-2): over what horizon should the Aero preset boxes forecast?** The yield service now prices
each Aero preset over one year with the range never re-centred (D25), at the pool's own σ of 1.29 from the
36.56-day history (`VERIFIED-BASE-FACTS.md` Addendum 29). On those terms every preset is in range only 6–30 % of
the simulated year, and the position ends 45–48 % behind holding the two tokens on average. At the
2026-11-27 rate, the in-range emissions do not make that up at any preset. That is what a holder who
opens and never touches the position would face. A holder who closes and reopens when the price leaves the
range faces something else, and the boxes also show 1-day and 7-day time in range from the history. The options:
(a) keep one year and say so beside the number; (b) forecast a shorter horizon (30 days, say) matching
how long a range lasted in the history; (c) show both. Nothing is offered until 7b-3, so nothing a user sees
depends on this yet.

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
