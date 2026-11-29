# Beta scope — what is in the audited code, and what is not (draft, 2026-11-29)

> **A draft for the founder to sign** (Next up 26; MASTER-PLAN answer 19, 2026-11-26). It replaces the
> 2026-09-13 draft (`BETA-SCOPE-2026-09-13.md`, kept as written), which predates the ZEC-first plan: it had cbZEC
> off, `MorphoBlueVenue` out, Aerodrome as the pool and a devnet ↔ Sepolia run as the loop's gate. Nothing here is
> decided until the founder confirms or amends it. Every "state" below is read from `docs/MASTER-PLAN.md` §4–§5 on
> 2026-11-29; counts and deployments are in `docs/STATUS.md`. Nothing is deployed anywhere.
>
> Abbreviations: HF = health factor, LTV = loan-to-value, LP = liquidity provision, CCTP = Circle's Cross-Chain
> Transfer Protocol, NEAR Intents = the cross-chain swap network the bridge uses, D-numbers = decisions in
> MASTER-PLAN §3.

**What "beta" means here.** As in the September draft: the code inside the frozen hash that goes to the two
external audits — not a live product with real funds. The 2026-12-11 freeze no longer binds (D17); the founder sets
the new date once stage 1's facts passes are in (MASTER-PLAN §6). Launch is a later decision, inside D8's limits.

## In scope — the six things a ZEC holder can do (MASTER-PLAN §4, D15)

| # | Holder action | What is in the audited code | State on 2026-11-29 |
|---|---|---|---|
| 1 | **Get ZEC in** | In-app bridge-in, the browser asking NEAR Intents directly; the user signs every move (D16); 30-minute minimum window and 1 % allowance (D27) | Built and switched off behind its own facts line. Still owed: a real transfer (the delay, the deposit-address fields, a refund) and a source naming the signers (stage 1 item 1) |
| 2a | **Borrow against ZEC on Solana** | Bridged ZEC on Kamino's ZCASH market, an Anchor program's account owning the loan, the HF slider and ladder, the Solana keeper | Built and proven on localnet. A failed open now resumes rather than replays, and the review states the whole loan's health (Next up 18, 19). The founder's devnet deploy rehearses the deploy only (D35) |
| 2b | **Borrow against cbZEC on Base** | The existing Morpho Blue market, through `GuardedMorphoBlueVenue` with the Chainlink guard (D18, D20, D21); the keeper values cbZEC and warns when the guard would refuse (D22) | Built, wired into the deploy, the wizard landed. Left: closing a cbZEC position on Base (Next up 1b), then the founder's deploy and `setEnabled` |
| 3 | **Earn on it** | One pool, USDC/cbZEC on Aero, integrated directly (D19, D23); the user picks the range from presets inside the 5,000-tick cap (D24, D37); no automatic re-ranging (D25); the user signs every move into the pool (D36); the registry owner's switch that closes new LP entries (D26) | The venue and the shared pool entry landed (7b-1, 7b-2), off the menu. Left: the web presets with both forecasts (7b-3, D38) and the entry switch (Next up 24) |
| 4 | **Loop across chains** | USDC borrowed on Kamino crosses by CCTP to the user's own Base account and into the pool in row 3; the 1× reserve with the keeper's top-up threshold (D29) | Built on both chains. Nothing has crossed a chain for real: the first crossing is a few dollars on mainnet-beta ↔ Base **after** the audit (D35) |
| 5 | **Go long or short** | One ZEC perpetual on Hyperliquid per account, cross margin (D28); leverage to the venue's maximum with a small Oilskin fee (D30); the keeper may close the whole short at the emergency rung (D31); one keeper process, a budget per chain (D32); margin from the Base account or a ZEC loan (D33) | The account and the keeper path are built. The wizard, the testnet crossing and the audit pass are not (`PERPS-DESIGN-2026-09-25.md` §12, steps D3, D5–D7) |
| 6 | **Get ZEC out** | Bridge-out from the wallet to the user's own Zcash address: Solana ZEC, and USDC on Base, with the entry's 1 % allowance and two-hour deadline (D34) | Built (Next up 20) and switched off, waiting on the same facts as row 1 and on counsel |

**Alongside them, also in scope:**
- **The side door** (D14): cbBTC and WETH on Aave v3, with the keeper as built. Reachable, never the headline.
- **The risk model** as built: the continuous HF slider, the registry floor (1.25, and never under 1.10 since
  RT-20261126-13), the ladder from the entry HF, the forecast as advice, never a gate (D4, D5, D7).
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

## Open before this can be signed

1. **The freeze date** (D17): set after stage 1 items 1 and 2 are read — item 2 is done; item 1 still owes a real
   transfer.
2. **Perps' remaining steps** (row 5) are scope, not polish: the founder may move row 5 to v1.1 if they would hold
   the freeze, as the 2026-11-13 valve in `PERPS-DESIGN-2026-09-25.md` §12 once said. That valve date has passed
   with the account and keeper built.
3. **MASTER-PLAN §6** holds the founder's other open questions; none changes a row above.

## Founder: confirm or amend

If this matches your intent, say so and the ROADMAP H1 item points at this file as the record. If a row is wrong,
or row 5 should move to v1.1, say which and I will redraft.
