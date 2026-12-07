# Beta scope — what is in the audited code, and what is not (redrafted 2026-12-06, awaiting founder sign-off)

> **Redrafted 2026-12-06 for the founder to sign; awaiting his sign-off.** It replaces the 2026-09-13 draft
> (`BETA-SCOPE-2026-09-13.md`, kept as written), which predates the ZEC-first plan: it had cbZEC off,
> `MorphoBlueVenue` out, Aerodrome as the pool and a devnet ↔ Sepolia run as the loop's gate. This file was the
> 2026-11-29 draft; the redraft adds the founder's decisions recorded 2026-12-06 (below), which answer what that
> draft left open. Nothing here is decided until the founder confirms or amends it. Every "state" below
> is read from `docs/MASTER-PLAN.md` §4–§5 at `afe74f5` (2026-12-03); `docs/STATUS.md` was last generated
> 2026-11-29 (tree `4909d06`) and is stale against that tree, so no suite count is quoted here. Nothing is
> deployed anywhere.
>
> Abbreviations: HF = health factor, LTV = loan-to-value, LP = liquidity provision, CCTP = Circle's Cross-Chain
> Transfer Protocol, NEAR Intents = the cross-chain swap network the bridge uses, D-numbers = decisions in
> MASTER-PLAN §3.

**What "beta" means here.** As in the September draft: the code inside the frozen hash that goes to the two
external audits — not a live product with real funds. The 2026-12-11 freeze no longer binds (D17). **The new
freeze target is the end of February 2027, and it is a target, not a booked date**: it holds only once stage 1
item 1's real NEAR Intents transfer facts are in — the delay, the deposit-address fields, a refund, and a source
naming the signers. If those facts are not read, the target moves and this document is redrafted; the date is not
booked with either audit firm until they are. Launch is a later decision, inside D8's limits.

## In scope — the six things a ZEC holder can do (MASTER-PLAN §4, D15)

| # | Holder action | What is in the audited code | State at `afe74f5` (2026-12-03) |
|---|---|---|---|
| 1 | **Get ZEC in** | In-app bridge-in, the browser asking NEAR Intents directly; the user signs every move (D16); 30-minute minimum window and 1 % allowance (D27) | Built and switched off behind its own facts line. Two facts passes done (2026-11-22; fifteen dry quotes 2026-11-23, `ZEC-ROUTES-PARTIAL-2026-11-22.md` §6). Still owed: a real transfer (the delay, the deposit-address fields, a refund) and a source naming the signers — stage 1 item 1, Next up 6, still blocked |
| 2a | **Borrow against ZEC on Solana** | Bridged ZEC on Kamino's ZCASH market, an Anchor program's account owning the loan, the HF slider and ladder, the Solana keeper | Built and proven on localnet. A failed open now resumes rather than replays, and the review states the whole loan's health (Next up 18, 19). The founder's devnet deploy rehearses the deploy only (D35) |
| 2b | **Borrow against cbZEC on Base** | The existing Morpho Blue USDC/cbZEC market, through `GuardedMorphoBlueVenue` with the Chainlink guard (D18, D20, D21); the keeper values cbZEC and warns when the guard would refuse (D22) | Built, wired into the deploy, the wizard and the close landed (Next up 1 `b0a2993`; 1b `3b2b89c`). Left: the sizing margin — 1.3 % in the tree today (2026-11-28); a reduction to 1 %, answered 2026-12-06 under a stale 0.5 % premise, is pending the founder's confirmation (decision 2, below) — and, if confirmed, its money-path change and tests; then the founder's deploy and `setEnabled`. No other venue is compared: D18 stands |
| 3 | **Earn on it** | One pool, USDC/cbZEC on Aero, integrated directly (D19, D23); the user picks the range from presets inside the 5,000-tick cap (D24, D37); no automatic re-ranging (D25); the user signs every move into the pool (D36); the registry owner's switch that closes new LP entries (D26) | The venue and the shared pool entry landed (7b-1, 7b-2), off the menu; the entry switch landed 2026-11-29 (`3874d14`, Next up 24). Left: 7b-3 — the web presets with both forecasts, one year and 30 days (D38), the switch-on in the same commit that removes the eight Aerodrome engine pools, and `RISKS.md`'s disclosure of Aero's powers |
| 4 | **Loop across chains** | USDC borrowed on Kamino crosses by CCTP to the user's own Base account and into the pool in row 3; the reserve stays at 1× the repay rung's need, with the keeper's top-up threshold (D29) | Built on both chains, and the reserve's top-up threshold landed 2026-11-29 (`25458aa`, Next up 25, D29). Nothing has crossed a chain for real: the first crossing is a few dollars on mainnet-beta ↔ Base **after** the audit (D35). One queue item is open: RT-20261127-5 (Medium) says the reserve never answers the repay rung it exists for (Next up 71, in the 2026-12-02 triage) |
| 5 | **Go long or short** | One ZEC perpetual on Hyperliquid per account, cross margin (D28); leverage to the venue's maximum with a small Oilskin fee (D30); the keeper may close the whole short at the emergency rung (D31); one keeper process, a budget per chain (D32); margin from the Base account or a ZEC loan (D33) | The account and the keeper path are built; the send path gained the signed-send journal (`398e5fe`..`4a9da23`, Next up 92), and the 2026-12-02 triage batch is closing the open red-team rows around it. The wizard, the testnet crossing and the audit pass are not (`PERPS-DESIGN-2026-09-25.md` §12, steps D3, D5–D7). In scope: confirmed 2026-12-06, no v1.1 valve offered |
| 6 | **Get ZEC out** | Bridge-out from the wallet to the user's own Zcash address: Solana ZEC, and USDC on Base, with the entry's 1 % allowance and two-hour deadline (D34) | Built in full and dark: the browser → 1Click rebuild (Next up 20, `359a48b`..`fff77af`), the founder's send numbers (item 87: the 1 % fee line, a 10-minute least deposit window, the Scope price band), and the send-gate and reader fixes (items 96, 101). Both locks stay shut; it waits on the same facts as row 1 and on counsel |

**Alongside them, also in scope:**
- **The side door** (D14): cbBTC and WETH on Aave v3, with the keeper as built. Reachable, never the headline.
- **The risk model** as built: the continuous HF slider, the registry floor (**1.13 since 2026-11-28**, Next up 89;
  a floor under 1.10 is refused, RT-20261126-13), the ladder from the entry HF (the floor's own is
  1.12 / 1.09 / 1.07 / 1.05 with 0.02 of hysteresis), the forecast as advice, never a gate (D4, D5, D7).
- **All forms of ZEC** as a registry of properties, and the "where is your ZEC?" onboarding
  (`ZEC-FORMS-AND-DOORS-2026-09-15.md`).

## Not in scope

| Item | Why | Path back in |
|---|---|---|
| The three Aerodrome pools and the old engine route | Aerodrome's rewards ended 2026-10-22; Aero is the venue (D25, D37). The code stays in the repo, off the menu | None planned |
| Automatic re-ranging of an LP position | D25: out of range, a position stops earning until its owner moves it | A later decision |
| A keeper that deploys USDC into a pool | D36: the keeper protects; it does not invest | None — a grant cannot name a pool |
| A NEAR Intents partner key | D27, for now | Revisited with the bridge's facts |
| Zcash Shielded Assets (ZIP 226/227) | The ZIPs are drafts and Zcash's next upgrade has no date; Zcash runs no contracts | When an upgrade carrying them has a date |
| Tokenized stocks | Not in the plan of record | A new decision |
| Launch parameters (deposit cap, allowlist, funds at risk) | A launch decision, after both audits (D8) | Set at launch |
| The two external audits themselves | They happen after the freeze, on this scope | — |

## Founder decisions recorded 2026-12-06 (this redraft)

1. **All six holder actions stay in scope, row 5 included.** The perps position is launch scope under D15. The
   2026-11-13 valve in `PERPS-DESIGN-2026-09-25.md` §12 is not offered again; nothing moves to v1.1.
2. **The cbZEC borrow's sizing margin at the floor: 1.3 % in the tree today, with a reduction to 1 % pending
   the founder's confirmation.** The founder answered "1 %" on 2026-12-06 — option (b) in MASTER-PLAN §6's
   0.5 % / 1 % / (c) question, two feed steps of 0.5 % — but under the stated, and stale, premise that today's
   value was 0.5 %. The tree's current value is **1.3 %** (`web/lib/cbzec.ts`
   `CBZEC_SIZING_MARGIN_BPS = 130`), the founder's own answer of 2026-11-28 (MASTER-PLAN §6, "Answered
   2026-11-28 (Next up 89)", built in Next up 89 Stage 3, `b15384d`). The reduction from 1.3 % to 1 % is
   recorded here as **pending the founder's confirmation** now that the true current value is known. Until he
   confirms, the code stays at 1.3 % and the frozen-hash claim must say 1.3 %.
3. **cbZEC borrows use the existing Morpho Blue USDC/cbZEC market** through `GuardedMorphoBlueVenue` (D18
   stands; Oilskin creates no market of its own). No new venue comparison is opened.
4. **The cross-chain reserve stays k = 1** — the repay rung's need, no larger multiple — **with the keeper's
   top-up threshold** added, the engineering default in `MODEL-RESERVE-2026-09-19.md` §7 row 4 (one line in the
   keeper, or 1.25 R, so the bridge is not crossed for basis points). The multiple itself stays D29; nothing in
   the program changes.
5. **Freeze target: the end of February 2027, a target and not a booked date.** It is conditional on stage 1
   item 1's real NEAR Intents transfer facts (above). This is D17's replacement date.

## Open before this can be signed

1. **Stage 1 item 1's real transfer** (Next up 6, still blocked): the freeze target above is conditional on it.
2. **The cbZEC sizing margin — 1.3 % today, a reduction to 1 % pending confirmation.** The founder answered
   "1 %" on 2026-12-06 under the stated, and stale, premise that today's value was 0.5 %; the tree's value is
   `CBZEC_SIZING_MARGIN_BPS = 130` (1.3 %, 2026-11-28, Next up 89 Stage 3). Until he confirms the reduction now
   that the true current value is known, the code stays at 1.3 % and any frozen hash would contain 1.3 %. If
   confirmed, the money-path change and its tests must land before the hash is frozen.
3. **MASTER-PLAN §6** holds the founder's remaining open questions (the perps builder fee and counsel's read
   among them); none changes a row above.

## Founder: confirm or amend

If this matches your intent, say so and the ROADMAP H1 item points at this file as the record. If a row is
wrong, say which and I will redraft. Row 5 is no longer a question: the founder confirmed on 2026-12-06 that
it stays in scope.
