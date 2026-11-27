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
0. [x] 3120924 **RT-20261124-19** (High, proven 2026-11-26; closes RT-20261126-4 too; awaiting the red team's verify): on Solana the ZEC a keeper buys is left in the owner's
   account under an SPL delegation and collected in a second transaction, so the owner's `transfer_out` takes
   it first. Red team's smallest fix: `keeper_protect` transfers `sold_zec` to a keeper-owned ZEC token account
   checked in the instruction; delete the `approve` and the agent's `collect` (closes RT-20261126-4 too).
   Exploit test: `redteam/RT-20261124-19` @ `426b9d54`, `solana/tests/redteam-collect.spec.ts`. **Take it after
   RT-20261124-27**: same files, and that item is claimed. Money path, plan mode. touches:
   `solana/programs/oilskin`, `solana/tests`, `agent/src/solana`, `solana/idl`.
0. [~ 2026-11-27 builder] **RT-20261126-32** (High) with **RT-20261127-10** (Low, the same crash on the perps
   keeper): a SENT burn with no bridge must not write a Base hash into a Solana record, and one record's
   `recordResult` failure must not stop a keeper's tick. Money path. touches: `agent/src/solana`,
   `agent/src/perps`, `agent/test`.
3. **Remove cbBTC/WETH and rebuild around ZEC only.** Smallest product, but it
   discards tested code the founder chose to keep as a side door (D14).
