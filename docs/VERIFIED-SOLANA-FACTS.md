# Verified Solana mainnet facts for the Solana module (read live 2026-09-12 00:36–00:57 UTC, slots 446,294,693 → 446,298,641)

Method: JSON-RPC `getAccountInfo` / `getProgramAccounts` / `getSignaturesForAddress` / `getTransaction`
against the public endpoint `https://api.mainnet-beta.solana.com` at `finalized` commitment, decoded with
`@kamino-finance/klend-sdk` 12.0.0 (Kamino's own account layouts) and, for the Scope oracle, a byte-level decode
checked against the account sizes the Scope SDK publishes. **Every address below has been confirmed to exist on
chain and to answer the reads stated.** Nothing here was signed or sent. The reader is committed as
`solana/scripts/read-facts.mjs` (+ `read-authorities.mjs`) and its raw output as
`docs/research/solana-facts-2026-09-12.json`, so every number can be traced to the bytes it came from.

A note on provenance. The handoff and `DIRECTION-2026-09-11.md` cite a research file
`docs/research/SOLANA-ZEC-KAMINO-2026-09.md`. **That file did not exist in the repository or on the founder's Mac when this file was written**
(searched 2026-09-12 00:36 UTC); it arrived with Cowork's bundle on the evening of 2026-09-12 and now sits at that
path (its numbers were read 2026-09-11 10:06–10:08 UTC). The direction memo carries its headline numbers, and this
file re-reads each of them from the chain; the "Drift" section at the end says where the memo's numbers have
moved. This file, not the research file, is what code pins to.

Abbreviations: LTV = loan-to-value; LT = liquidation threshold; HF = health factor; APR = annual percentage rate;
APY = annual percentage yield (compounded); PDA = program-derived address (an account a program, not a key,
controls); RPC = remote procedure call; TWAP = time-weighted average price; SPL = Solana Program Library (the
token standard); ATA = associated token account; CPI = cross-program invocation; MPC = multi-party computation;
DEX = decentralised exchange.

## Programs (all `executable`, all owned by the BPF upgradeable loader — every one has a live upgrade authority)

| Program | Id | Last deploy slot | Upgrade authority | Authority kind |
|---|---|---|---|---|
| Kamino Lend (klend) | `KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD` | 440,486,775 | `GzFgdRJXmawPhGeBsyRCDLx4jAKPsvbUqoqitzppkzkW` | off-curve, system-owned, no data — a PDA (consistent with a multisig vault; the controlling program was not identified) |
| Scope (Kamino's oracle aggregator) | `HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ` | 443,102,298 | `4R33WT7isNgzALNyvpZKiZQARtZNAXarWB3prUbPkXX7` | same shape |
| Kamino Farms | `FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr` | 444,035,168 | `CivjSDKgTpmkRNL4zYcmv9D9QqPJg6yTxBVxMGcXvMuY` | same shape |
| **Bridge token program (mints ZEC)** | `dahPEoZGXfyV58JqqH85okdHmpN8U2q8owgPUXSCPxe` | 428,811,242 | `5kx8AapW8tPkiFbuHiuEBcmN3ddwpBWZfCrZgxXgWeb6` | same shape |
| Wormhole core bridge | `worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth` | 425,583,168 | `2rCAC1VKz5YP1jZTHcVfWDhHMs2iEruUaATdeZe5Fjk5` | off-curve, account absent (Wormhole's own governance PDA) |
| Metaplex token metadata | `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` | — | — | read only for the ZEC name/symbol |

Also seen in the bridge's transactions, role not identified: `EtZMZM22ViKMo4r5y4Anovs3wKQ2owUmDpjygnMMcdEX`.

**Product implication.** Every program in the trust path can be upgraded by an authority that is not a burned key.
That is the Solana norm and the copy must say so, the same way `RISKS.md` §16 says a timelocked registry owner is
still an owner. Whether any of the four PDAs is a multisig, and with what threshold and delay, is **not verified**.

## The ZCASH market (`LendingMarket` `GBJ3bzUiMfwC9ugaF3MM68EXMDyTUb5UryRRAcVjEowd`, 4,664 bytes, owner = klend)

Decoded with `LendingMarket.decode` (klend-sdk 12.0.0):

| Field | Value | Meaning |
|---|---|---|
| `name` | `ZCASH Market` | as shown on kamino.com; the Borrow page labels its curator **Allez Labs** and tags it **New** |
| `lendingMarketOwner` (= `…OwnerCached`) | `A11EznxnJM3JrjUvAq16wqoVyPRNz522mdQm6mSmzMeR` | the key or PDA that can change every reserve parameter below; not probed further |
| `version` | 1 | |
| `emergencyMode` / `borrowDisabled` / `autodeleverageEnabled` | 0 / 0 / 0 | market open; no protocol-driven deleveraging |
| `liquidationMaxDebtCloseFactorPct` | 20 | a liquidation may repay at most 20 % of an obligation's debt at once … |
| `maxLiquidatableDebtMarketValueAtOnce` | 500,000 | … and at most $500,000 of it |
| `insolvencyRiskUnhealthyLtvPct` | 95 | above 95 % LTV the close factor no longer applies (full liquidation allowed) |
| `minFullLiquidationValueThreshold` | 2 | debt below $2 is closed in full |
| `minInitialDepositAmount` | 100,000 base units | 0.001 ZEC / 0.10 USDC — first deposit floor |
| `minNetValueInObligationSf` | 1,152,921,504,607 (= 1e-6 in 2^60 scaled-fraction) | dust floor on an obligation's net value |
| `globalAllowedBorrowValue` | 45,000,000 | market-wide borrow ceiling in USD |
| `referralFeeBps` | 0 | |
| `priceRefreshTriggerToMaxAgePct` | 0 | |
| elevation groups | none active | no e-mode on this market |
| `obligationOrderCreationEnabled` / `…ExecutionEnabled` | 0 / 0 | **Kamino's own stop-loss / take-profit orders are not available on this market** — a keeper of our own is the only automated protection a position can have here |

## Reserves — exactly two (chain enumeration: `getProgramAccounts` on klend, `dataSize` 8,624, `lendingMarket` at offset 32)

| | ZEC reserve | USDC reserve |
|---|---|---|
| Address | `6e8XcrdencrXBjXtTqYkRS63nS36petvzkV3gBf2ezbH` | `EW9vT7g2VH2aTFfcbaXRUCbF7jEfaLwMiJpckwDZwUZd` |
| Liquidity mint | `A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS` (8 dp) | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` (6 dp) |
| Token program | SPL Token (`Tokenkeg…`) | SPL Token |
| Supply vault / fee vault | `7muPXroaziH8RTD62Ea4gQ3NuAPZswf8Gj7iuPZ6Ae6Y` / `3oxg1uptz3hSYvPiZEPW1UK2T2G5UUniyc2yjrszQC7R` | `C7ipQ9XPEncrVhCLXfHE4aCXPSk1HpPQUr127RwgVG9h` / `HwgFUiBaEHv2QnrpgVxPmWuUC5nqt7iGSna99ZQL8oTB` |
| Collateral (cToken) mint / vault | `FQc32zaNbQnUZmQxd3Fqhg3enqfozyX6K74xcCCHw4NU` / `8yr67socgzkzXYPMPC8KNCh8eLDPjGvqucLGXmCGdwq4` | `HfwrP5s6bL8pGuqAQUGr6S79AEfyWm2F8W6WJkuXmT53` / `GV12UJQSNK3cQPAGea9bHXcu7STuAadaCLeSwEKirWtQ` |
| Farms (collateral / debt) | none / none | none / none |
| `status` | 0 (active) | 0 (active) |
| **`loanToValuePct`** | **40** | 0 (not collateral) |
| **`liquidationThresholdPct`** | **65** | 0 |
| Liquidation bonus (`min` / `max` / bad-debt) bps | 200 / 700 / 10 | 200 / 700 / 10 |
| `protocolLiquidationFeePct` | 50 (of the bonus) | 0 |
| `borrowFactorPct` | 150 | 100 |
| `protocolTakeRatePct` | 0 | **10** (of interest) |
| Origination / flash-loan fee | 0 / 0 | 0 / 0 |
| **`depositLimit`** | **13,000 ZEC** (9.2 % used) | 2,000,000 USDC |
| **`borrowLimit`** | **0 — ZEC cannot be borrowed** | 2,000,000 USDC |
| Deposit-withdrawal cap | 3,000 ZEC per 86,400 s | 1,000,000 USDC per 86,400 s |
| Debt-withdrawal cap | — | 1,000,000 USDC per 86,400 s |
| `utilizationLimitBlockBorrowingAbovePct` | 0 (off) | 0 (off) |
| `autodeleverageEnabled` / `deleveragingThresholdDecreaseBpsPerDay` | 0 / 24 | 0 / 24 |
| `interestRateBasis` | 0 | 1 (meaning not verified — see below) |
| Borrow curve (utilisation → APR) | flat 10 % (moot: not borrowable) | (0 %, 1.19 %) · (50 %, 2.79 %) · (90 %, 7.25 %) · (92 %, 8.97 %) · (100 %, 38.60 %), linear between points |
| Oracle max age price / TWAP | **180 s / 240 s** | 180 s / 240 s |
| Max TWAP divergence | 1,000 bps | 300 bps |
| Price heuristic (sanity band) | **$400 – $2,000** (`lower` 4000, `upper` 20000, `exp` 1) | $0.98 – $1.02 |
| Scope price chain / TWAP chain | **[430]** / [429] | [13] / [456] |
| Pyth / Switchboard configuration | none (`nu11…`) | none |
| `lastUpdate` slot / `stale` / `priceStatus` | 446,297,685 / 0 / 63 | 446,296,905 / 0 / 0 |
| Cached `marketPriceSf` (ts) | $1,159.571 (1789174315) | $0.99986 (1789171383) |
| **Total supply** | **1,192.03654662 ZEC ≈ $1.38 M** | **800,695.99 USDC** |
| Borrowed | 0 | **442,516.97 USDC** |
| Available | 1,192.04 ZEC | **358,198.99 USDC** |
| Utilisation | 0 % | **55.27 %** |
| Borrow APR from the curve at that utilisation | — | **3.378 %** (Kamino's API shows it compounded: 3.43 % APY borrow, 1.69 % APY supply) |
| Accumulated protocol fees | 0 | 19.97 USDC |
| cToken total supply | 119,203,654,662 (= liquidity supply, 1:1) | 800,285,603,703 |

`priceStatus` 63 on the ZEC reserve reads as all six status bits set in klend's `PriceStatusFlags` (loaded,
age-checked, TWAP-checked, TWAP-age-checked, heuristic-checked, usage-allowed). The bit meanings and which klend
operation needs which bits were read from the klend source on 2026-11-30 (Next up 37): see "klend price-status flags"
below.

### klend price-status flags (read 2026-11-30, Next up 37)

Source: `Kamino-Finance/klend`, branch `master` at commit `686913ee421e0c5f3dc44c4c8344461ee0e4fb89`, files fetched raw
from `raw.githubusercontent.com/Kamino-Finance/klend/<commit>/programs/klend/src/…`. This is klend's published source;
that the program deployed at `KLend2g3…` is built from this commit is not proven by this read.

| Flag (`state/last_update.rs`) | Bit |
|---|---|
| `PRICE_LOADED` | `0b0000_0001` (1) |
| `PRICE_AGE_CHECKED` | `0b0000_0010` (2) |
| `TWAP_CHECKED` | `0b0000_0100` (4) |
| `TWAP_AGE_CHECKED` | `0b0000_1000` (8) |
| `HEURISTIC_CHECKED` | `0b0001_0000` (16) |
| `PRICE_USAGE_ALLOWED` | `0b0010_0000` (32) |

Composites (same file): `ALL_CHECKS = all()` (63); `NONE = empty()` (0);
`LIQUIDATION_CHECKS = PRICE_LOADED | PRICE_AGE_CHECKED | PRICE_USAGE_ALLOWED` (35). `LastUpdate::is_stale(slot,
min)` is true when the record is marked stale, is `STALE_AFTER_SLOTS_ELAPSED` or more slots old, or its status does
not contain `min`.

Which operation asks for which (`lending_market/lending_operations.rs` at that commit):
- **Repay** (`check_repay_possible`, line 4114): reserve and obligation `is_stale(slot, NONE)`. No price check.
- **Liquidation** (`assert_obligation_liquidatable`, lines 4587–4609): repay reserve, withdraw reserve and obligation
  `is_stale(slot, LIQUIDATION_CHECKS)`. The TWAP bits are not required.
- **Borrow** (`check_borrow_possible`, line 4067): `ALL_CHECKS`.
- **Withdraw**: `ALL_CHECKS` while the obligation has borrows, else `NONE` (line 456–458).
- **Deposit**: `NONE`.

`utils/prices/checks.rs` sets `TWAP_CHECKED` and `TWAP_AGE_CHECKED`, both true when the token has no TWAP configured.

**klend's price checks, read 2026-12-02 (RT-20261129-6; same commit, `utils/prices/checks.rs` `get_validated_price`,
`check_price_heuristics`, `is_within_tolerance`; `state/token_info.rs` `is_twap_enabled`, `ScopeConfiguration::has_twap`;
fetched raw from `raw.githubusercontent.com`).** Each check only sets or clears its status bit; none errors the refresh.
- Age: a price (or TWAP) is too old when `now − timestamp > max_age` (saturating; a timestamp in the future is age 0).
- TWAP: checked only when `max_twap_divergence_bps > 0` (`is_twap_enabled`); Scope's TWAP is read only when the
  `twap_chain` is neither all `u16::MAX` nor all 0 (`has_twap`). The price is inside tolerance when
  `|price − twap| · 10,000 < price · max_twap_divergence_bps` (strict, measured against the PRICE, not the TWAP): with
  1,000 bps a price up to about 11.1 % above its TWAP, or up to about 9.1 % below it, passes.
- Heuristic: `lower` and `upper` are each a bound only when greater than 0, scaled by 10^`exp`; the price fails when
  under `lower` or above `upper` (equal passes).
- The 2026-09-12 capture's ZEC reserve bytes (`services/yield/test/fixtures/solana-mainnet-2026-09-12.json`) carry
  `lower` 4000, `upper` 20000, `exp` 1, `max_twap_divergence_bps` 1000, `max_age_price_seconds` 180,
  `max_age_twap_seconds` 240, `twap_chain` [429, —, —, —]; Scope index 430 = $1,126.80425 and 429 = $1,129.8553 at
  that slot. The bridge-out's price check reads these from the chain at every use (`readZecScopeCheckedPrice`,
  `web/lib/solana/reads.ts`) and applies the checks above in `exitReferenceUsd` (`web/lib/exit.ts`).

**The obligation's status (read 2026-12-02, Next up 133; same commit, `lending_market/lending_operations.rs`, cited by
function — the fetch did not keep line numbers):** `refresh_obligation` refreshes borrows, then deposits, and writes
`let prices_state = deposits_prices_state.intersection(borrows_prices_state);` then
`obligation.last_update.update(clock, Some(prices_state));` as its last step before `Ok(())`. Each side starts at
`PriceStatusFlags::all()` and is ANDed with every ACTIVE deposit reserve's (`refresh_obligation_deposits`,
`prices_state &= deposit_reserve.last_update.get_price_status();`) or active borrow reserve's
(`refresh_obligation_borrows`) status. So a refreshed obligation's status is the AND over both its ZEC (deposit) and
USDC (borrow) reserves; an empty side adds nothing; a refresh that errors writes nothing (both helpers are called
with `?`). `refresh_reserve` writes an EMPTY status for a reserve in emergency mode or whose saved price is too old.
Not read: the bodies of `check_obligation_collateral_deposit_reserve` / `check_obligation_liquidity_borrow_reserve`.

So when spot leaves the TWAP by more than the reserve's divergence (a fast fall), klend still repays and liquidates
while the TWAP bits are clear. Oilskin's `keeper_protect` used to refuse every rung then (RT-20261126-21).

## What a new Oilskin borrow does to the USDC pool (the pool-size gate's inputs, computed from the curve above)

Base's Aave v3 USDC variable borrow rate, read at the same time for the comparison the direction memo makes
(`PoolDataProvider.getReserveData(USDC)`, block 51,192,187, 2026-09-12 00:41:59 UTC): **4.5469 % APR**
(supply 3.5630 %; $183,117,044 supplied).

| New borrowing on Kamino | Borrowed | Utilisation | Borrow APR |
|---|---|---|---|
| +$0 | $442,517 | 55.27 % | 3.378 % |
| +$50,000 | $492,517 | 61.51 % | 4.073 % |
| **+$84,000** | $526,517 | 65.76 % | **4.547 % — crosses Base's rate** |
| +$100,000 | $542,517 | 67.76 % | 4.770 % |
| +$150,000 | $592,517 | 74.00 % | 5.466 % |
| +$200,000 | $642,517 | 80.24 % | 6.162 % |
| +$250,000 | $692,517 | 86.49 % | 6.859 % |
| +$300,000 | $742,517 | 92.73 % | 11.674 % |
| +$350,000 | $792,517 | 98.98 % | 34.822 % |
| **+$358,199** | $800,696 | 100 % | **pool empty** (bound by available liquidity, not by the $2 M borrow limit) |

## Scope oracle — how ZEC is priced (`OraclePrices` `3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH`, 28,712 bytes = 8 + 32 + 512 × 56; `OracleMappings` `4zh6bmb77qX2CL7t5AJYCqa6YqFafbz3QJNeFvZjLowg`, 29,704 bytes = 8 + 512 × 58; both owned by Scope)

The klend SDK ships this feed as `SCOPE_MAINNET_KLEND_FEED`; the Hubble feed
(`3NJYftD5sjVfxSnUdZ1wVML8f3aC6mp1CXCL6L7TnU8C`) is a different account and is **not** the one this market uses.

| Index | Type (Scope `OracleType`) | Source / parameters | Price at read | Age |
|---|---|---|---|---|
| **430** (ZEC price) | **`MostRecentOf` (28)** | sources **[407, 428]**, `maxDivergenceBps` **1,500**, `sourcesMaxAgeS` **7,200** | $1,157.125 | 30 s |
| 407 | `PythLazer` (29) | generic `4200083200…` (first u16 = 66; the Lazer feed-id mapping is not verified) | $1,157.125 | 30 s |
| 428 | `Chainlink` (26) | price-info slot `14CrXQzP5Ero3NvmW92uLSqgWDRqU2eEdKJTP8CMsuL` — **no account existed at that address at read**; TWAP enabled | $1,157.716 | 6 s |
| 429 (ZEC TWAP) | `ScopeTwap` (12) | over source 428 | $1,160.547 | 48 s |
| 13 (USDC price) | `CappedFloored` (33) | generic `0900010c0001bd00…` (source 9; cap/floor bytes not decoded) | $0.99988834 | 49 s |
| 456 (USDC TWAP) | type 48 — **not in scope-sdk 10.2.6's table** | | $0.99989476 | 49 s |

So the ZEC price Kamino liquidates against is the more recent of a Pyth Lazer and a Chainlink reading, refused if
they diverge by more than 15 % or if the fresher one is older than two hours, and the reserve additionally refuses a
price older than 180 s, a TWAP older than 240 s, a TWAP more than 10 % away, or a price outside $400–$2,000. Which
source wins when both are fresh, and what Scope does when only one passes, is **not verified** here.

## Bridged ZEC — the mint, its authority, and who mints

| Fact | Value |
|---|---|
| Mint | `A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS`, SPL Token, 8 decimals, initialised |
| Supply | 95,932.18 ZEC at 00:47 UTC → 95,933.18 at 00:57 UTC (minting is live) |
| **Mint authority** | `FvULawNPGBbuwYus74ECaQoV1oH9Tk6XPN7VPN51NYds` — **off-curve: a PDA, not a key.** Proven: `findProgramAddress(["authority"], dahPEoZG…CPxe)` = this address, bump 255 |
| Freeze authority | **none** |
| Who mints | the bridge token program `dahPEoZGXfyV58JqqH85okdHmpN8U2q8owgPUXSCPxe` — observed `mintTo` 0.98807555 ZEC with that PDA as authority, tx `32LUBFhfuxgpNZJBTJhXKRXKzw6jbtFSKQSZ1ThueSRyvBURCWLcD2vJ5597zx5iLz6XHbrrGkVCGQLo9W7y9zdQ`, slot 446,297,457, 2026-09-12 00:51:05 UTC. Earlier transactions on the same PDA invoked the Wormhole core bridge alongside it |
| Metaplex metadata (PDA `5mRY96MiFac9DBToh16j5dgq6kiJCPqhPXPzpoNNtxmw`) | name **Zcash**, symbol **ZEC**, update authority = the same mint-authority PDA, **mutable**, uri `https://arweave.net/cEDMVkvUHsXSckakyWWCQlMnG-SlWlXyFEGnLqCamug` → `{"name":"Zcash","symbol":"ZEC","description":"","image":…}` |

**What this settles.** The direction memo's "mint authority is a key" is not what the chain says: the authority is a
PDA of an upgradeable program whose upgrade authority is itself a PDA. The token has no freeze authority (nobody
can freeze a holder's ZEC on Solana), but the program that mints it can be upgraded, so the supply is as sound as
that program's governance. This is the bridge operator in the trust path that `DIRECTION-2026-09-11.md` §4.1 says
the deposit flow must state.

USDC on Solana, for contrast: `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, 6 dp, supply 8,095,154,548.94,
mint authority `BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG`, **freeze authority
`7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar`** — the issuer can freeze a USDC token account, including one an
Oilskin account PDA owns.

## Who is in the market (all 45 obligations under the ZCASH market, `dataSize` 3,344, decoded)

| Fact | Value |
|---|---|
| Obligations | 45; 36 carry USDC debt |
| ZEC deposited across them | 1,192.0355 (matches the reserve) |
| USDC debt across them (principal at each obligation's last refresh) | $442,341.84 (reserve: $442,516.97; the gap is interest accrued since) |
| **Largest borrower** `74VYE88JRBuQ9PmbyqWLgZqeL6Qfqjww7drc7te6uPBY` | **$259,911.91 = 58.8 % of all debt**, 612.15 ZEC deposited (≈ 36.7 % LTV at $1,157), last refreshed slot 445,404,219 |
| Top 5 / top 10 share of debt | 78.4 % / 88.8 % |

One obligation is most of this market. A liquidation of it alone would be a $260 K sale into the depth below.

## Liquidation depth — where a forced ZEC sale would land (read 2026-09-12 00:39–00:40 UTC)

Jupiter aggregator quotes, ZEC → USDC, exact-in, 50 bps slippage setting (`lite-api.jup.ag/swap/v1/quote`,
route context slot 446,295,162–170):

| Sell | Receive | Effective price | Price impact |
|---|---|---|---|
| 10 ZEC | 11,612.14 USDC | $1,161.21 | 0.028 % |
| 100 ZEC | 115,982.99 USDC | $1,159.83 | 0.130 % |
| **400 ZEC (≈ $462 K)** | 461,944.86 USDC | $1,154.86 | **0.556 %** |
| 1,000 ZEC (≈ $1.14 M) | 1,139,049.31 USDC | $1,139.05 | 1.930 % |

DexScreener (secondary source, same minute): **30 Solana pairs, $4,476,697 total liquidity**; the four that matter
are Orca ZEC/USDC `GTHKH8s82ZR8GTSFZ1dUu6wfdxhy59wpMShxzG5zjiPm` ($2.16 M, $13.75 M 24 h volume), Meteora ZEC/SOL
`8eybKAvjKJryVweQLg8SRgwUfdP7wHYJ5yyqgfE82DQA` ($1.04 M), Orca ZEC/SOL ($358 K) and Meteora ZEC/USDC ($356 K). The
memo's "~$4 M of ZEC liquidity across Solana DEXs; a $400 K liquidation is ~10 % of it" holds as a share; the
measured impact of that sale today is half a percent, well inside Kamino's 2–7 % liquidation bonus.

## Kamino's own disclosure wording (the floor for Oilskin's copy)

Read from kamino.com → Borrow → ZCASH Market → "What is Zcash?" tooltip, 2026-09-12 00:57 UTC, verbatim:

> ZEC is the native currency of Zcash, a payments blockchain supporting transparent and shielded transactions.
> Shielded transactions use zero-knowledge proofs to protect financial information. On Solana, ZEC is a bridged
> representation available through NEAR Intents. Holding or transferring it on Solana does not provide Zcash's
> shielded transaction privacy.

Its "Learn More" links to `https://z.cash/learn/what-is-zcash/`. The same page shows the market as **New**,
curated by **Allez Labs**, market size **$2.18 M**, borrow APY **3.43 %**. Kamino's documentation
(`kamino.com/docs`, the risk framework and the oracle pages) carries **no ZEC-specific wording**; its generic
framework sentence for a token like this is "elevated risk in one or more dimensions — perhaps limited oracle
coverage, a newer smart contract without extensive battle-testing, or thin market liquidity." Press coverage
(Crypto Briefing, 2026-09-07 launch) paraphrases Kamino and quotes nothing directly.

Oilskin's copy must say at least what the tooltip says, and additionally: that the mint is controlled by an
upgradeable bridge program; that Circle can freeze USDC; and that Kamino's market owner can change every parameter
above. None of the words in `web/lib/copy.ts` `BANNED_WORDS` may be used to describe any of it.

## What this settles for the build

- **Entry rule on Solana.** `maxOfferedLtvBps(6500)` from `packages/shared` = floor(6500 / 1.25) = 5200 →
  the 52 % stop (since 2026-09-12: floor 1.25, no product cap; under the earlier rule it was min(5000,
  floor(6500 / 1.55)) = 4193; until 2026-11-28 — since then the floor is 1.13, Next up 89, and the shared rule
  gives floor(6500 / 1.13) = 5752, a 57 % stop); **Kamino's own LTV cap is 40 %**, so the offer is min(shared rule, venue LTV) =
  **40 %** either way, entry HF = 65 / 40 = **1.625** (above the floor). Rungs of the floor's ladder (1.23 /
  1.16 / 1.09 / 1.05, what the Solana keeper runs until the program carries the entry HF) at 40 % LTV against
  LT 65 %: warn fires after a **24.3 %** ZEC drop, repay **28.6 %**, de-risk **32.9 %**, emergency **35.4 %**,
  liquidation **38.5 %** (`rungDropPct` / `liquidationDropPct`, shared; the old 1.55 table gave 7.7 / 16.9 /
  26.2 / 35.4 %).
- **The pool is small and lopsided.** $358 K borrowable; +$84 K of new borrowing prices Kamino above Base's Aave;
  one borrower is 59 % of the debt. The yield service's pool-size gate (`SOLANA-ARCHITECTURE.md` §7) reads
  these three numbers live and refuses to offer what the pool cannot fund below the threshold.
- **Protection must be ours.** Kamino's obligation orders are disabled on this market; a keeper with a
  scoped, revocable delegation is the only automated ladder a position can have.
- **Oracle facts to pin.** Scope index 430 = MostRecentOf(407 Pyth Lazer, 428 Chainlink), 15 % divergence,
  7,200 s source age, 180 s reserve age, $400–$2,000 band; TWAP 429 over Chainlink; USDC 13 / 456.

## Drift against `DIRECTION-2026-09-11.md` (read 2026-09-11) — one day later

| Memo | This read | Direction |
|---|---|---|
| 1,022 ZEC deposited | 1,192.04 ZEC | +17 % |
| USDC pool $802 K | $800,696 supplied | flat |
| $413 K left to borrow | $358,199 | −13 % (borrowed rose from ≈ $389 K to $442.5 K) |
| borrow 2.78 % APY | 3.378 % APR (3.43 % APY) | up |
| "+$200 K crosses Base's rate" | **+$84 K** (Base at 4.547 %) | earlier than the memo said |
| "+$413 K empties the pool" | +$358 K | earlier |
| "mint authority is a key" | **a PDA of the bridge program** | corrected |
| Base Aave USDC 4.51 % | 4.547 % | flat |
| "~$4 M DEX liquidity" | $4.48 M (DexScreener); 400 ZEC sells at 0.56 % impact (Jupiter) | confirmed, with a measurement |

## Not verified by this read (probe before use)

1. What controls the four upgrade-authority PDAs (Kamino lend, Scope, Farms, the bridge program): which multisig
   program, which signers, what threshold, any timelock.
2. The market owner `A11Ezn…zMeR`: key or PDA, and whether Allez Labs holds it.
3. Scope's `MostRecentOf` selection rule and single-source fallback; the Pyth Lazer feed-id → ZEC/USD mapping;
   how the `Chainlink` type obtains its report when its price-info slot names an account that does not exist.
4. klend `interestRateBasis` = 1 on the USDC reserve. (The `PriceStatusFlags` bit meanings were read from source on
   2026-11-30, above.)
5. The NEAR side of the bridge (OmniBridge signer set, MPC/TSS custody of the locked ZEC, withdrawal delay) and
   the role of `EtZMZM22…cdEX`.
6. Kamino's compute budget and account list for the CPI path an Oilskin PDA would take (`initObligation` with a
   PDA owner, `refreshReserve` → `refreshObligation` → `repayObligationLiquidityV2` in one transaction) — to be
   measured on the local validator, `SOLANA-ARCHITECTURE.md` §11.
7. Anything about Solana devnet: the ZCASH market exists on mainnet only; localnet with cloned accounts is the
   test surface.

## Addendum 1 (2026-09-12 20:10 UTC) · CCTP V2 — the Solana → Base USDC rail, probed live

Cowork's draft of this file (bundle `docs/handoff/2026-09-12-cowork/VERIFIED-SOLANA-FACTS.md`, rows dated slot
446,507,284 / Base block 51,225,715 / 19:19 UTC) carried the CCTP rows below. Every one was re-read here,
read-only, at a fresher slot and block; where the two reads differ the fresher value is kept and the draft's is
noted. CCTP = Circle's Cross-Chain Transfer Protocol; bp = basis point (0.01 %).

### Solana programs (`getMultipleAccounts`, `finalized`, slot **446,516,913**, `api.mainnet-beta.solana.com`)

| Program | Id | Probe |
|---|---|---|
| CCTP V2 TokenMessengerMinterV2 | `CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe` | executable; owner BPF upgradeable loader (36-byte program account → a live upgrade authority, not identified) |
| CCTP V2 MessageTransmitterV2 | `CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC` | executable; BPF upgradeable loader |
| Base–Solana bridge, Solana side (**not** this loop's rail — it mints a wrapped ERC-20, `CROSSCHAIN-LOOP-2026-09-12.md` §1) | `HNCne2FkVaNghhjKXapxJzPaBvAKDG1Ge3gqhZyfVWLM` | executable; BPF upgradeable loader |
| ZCASH market address-lookup table (the Kamino API's market entry) | `4X1udqAdw8912WyBUfUFnpkNTsiL2YSNRgXevWKowxu2` | exists; owner `AddressLookupTab1e…`; 728 bytes = 56-byte header + 21 addresses |

### Base contracts (`cast` against `base-rpc.publicnode.com`, block **51,227,239**, 2026-09-12 20:10 UTC)

| Contract | Address | Probe (a real selector answered) |
|---|---|---|
| TokenMessengerV2 | `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d` | code 2,175 bytes (a proxy); `localMessageTransmitter()` → `0x81D4…4B64`; `localMinter()` → `0xfd78…D002` |
| MessageTransmitterV2 | `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` | code 2,175 bytes (a proxy); `localDomain()` → **6**; `version()` → **1** |
| TokenMinterV2 | `0xfd78EE919681417d192449715b2594ab58f5D002` | code 9,295 bytes; `localTokenMessenger()` → `0x28b5…cf5d`; `burnLimitsPerMessage(USDC 0x8335…2913)` → **10,000,000 USDC per message** |

The three answer with each other's addresses (messenger → transmitter and minter, minter → messenger), which is
the probe that they are one deployment and not three look-alikes. `localDomain()` reverts on TokenMessengerV2 —
that selector is not on it; the domain is read from the transmitter.

### Circle's fee and allowance API (`iris-api.circle.com`, 2026-09-12 20:10:38 UTC)

| Item | Value | Endpoint |
|---|---|---|
| Fast Transfer minimum fee, Solana (domain 5) → Base (domain 6) | **1 bp** (`finalityThreshold` 1000) | `/v2/burn/USDC/fees/5/6` |
| Standard fee, Solana → Base | 0 (`finalityThreshold` 2000) | same |
| Fast Transfer minimum fee, Base → Solana | **1.3 bp** | `/v2/burn/USDC/fees/6/5` |
| Standard fee, Base → Solana | 0 | same |
| Fast-burn allowance, one pool shared by every Fast route | **$53,140,871.26** at 2026-09-12T20:10:04Z (Cowork's read at 19:19:03Z: $52,510,328) | `/v2/fastBurn/USDC/allowance` |
| CCTP domain ids | Solana **5**, Base **6** | the fee-endpoint paths; `localDomain()` above |

The allowance moved by ≈ $630 K in 51 minutes. A busy day elsewhere can push a rung's transfer onto the Standard
path (source-chain finality, minutes); the keeper must handle both, and the cross-chain position class holds its
Solana-side reserve for exactly that reason (`CROSSCHAIN-LOOP-2026-09-12.md` §3, `BUILD-PLAN-2026-09-12.md` A5).

### Not verified by this addendum (probe before code depends on it)

1. Circle's published "~8 s" Fast Transfer time — measure one real transfer on Solana devnet ↔ Base Sepolia and
   record it here.
2. The `depositForBurn` account layout on Solana and the `mintRecipient` encoding of a Base `OilskinAccount`
   (bytes32, the 20-byte address left-padded) — decode from the program's own IDL, not from documentation.
3. The upgrade authorities of the two CCTP programs and the admins of the Base proxies.
4. Whether Base's `TokenMinterV2` maps Solana USDC (`EPjF…Dt1v`) as domain 5's remote token
   (`remoteTokensToLocalTokens`) — a read, not yet done.

## Addendum 2 (2026-09-13 02:42 UTC, slot 446,591,426) · klend byte offsets, the LendingMarket flags, Squads Protocol v4

Read live from `api.mainnet-beta.solana.com`; the offsets computed from klend-sdk 12.0.0's borsh layouts
(`Reserve.layout.offsetOf`, `ReserveConfig.layout().offsetOf`, …) and checked byte for byte against the
2026-09-12 capture (slot 446,506,191, `services/yield/test/fixtures/solana-mainnet-2026-09-12.json`, the same
bytes `agent/test/fixtures/solana/` holds) and the LendingMarket read here. `services/yield/src/sources/kamino.ts`
and `agent/src/solana/layouts.ts` decode at these offsets; both are pinned to the captures.

| `Reserve` (8,624 bytes; discriminator sha256("account:Reserve")[..8]) | Offset | Type |
|---|---|---|
| `lastUpdate.slot` / `.stale` / `.priceStatus` | 16 / 24 / 25 | u64 / u8 / u8 |
| `lendingMarket` | 32 | pubkey |
| `liquidity.mintPubkey` / `.totalAvailableAmount` / `.borrowedAmountSf` / `.marketPriceSf` / `.mintDecimals` | 128 / 224 / 232 / 248 / 272 | pubkey / u64 / u128 (2^60) / u128 / u64 |
| `collateral.mintTotalSupply` | 2,592 | u64 |
| `config.status` / `.loanToValuePct` / `.liquidationThresholdPct` | 4,856 / 4,872 / 4,873 | u8 |
| `config.borrowRateCurve` | 4,920 | 11 × { utilizationRateBps u32, borrowRateBps u32 } |
| `config.borrowFactorPct` / `.depositLimit` / `.borrowLimit` | 5,008 / 5,016 / 5,024 | u64 |
| `config.tokenInfo.name` / `.heuristic {lower, upper, exp}` / `.maxTwapDivergenceBps` / `.maxAgePriceSeconds` / `.maxAgeTwapSeconds` | 5,032 / 5,064 · 5,072 · 5,080 / 5,088 / 5,096 / 5,104 | [u8;32] / u64 ×3 / u64 / u64 / u64 |
| `config.tokenInfo.scopeConfiguration {priceFeed, priceChain[4], twapChain[4]}` | 5,112 / 5,144 / 5,152 | pubkey / u16 ×4 / u16 ×4 (65535 = unused) |
| `config.depositWithdrawalCap` / `.debtWithdrawalCap` — `{configCapacity i64, currentTotal i64, lastIntervalStartTimestamp u64, configIntervalLengthSeconds u64}` | 5,416 / 5,448 | 32 bytes each |
| `config.utilizationLimitBlockBorrowingAbovePct` / `.borrowLimitOutsideElevationGroup` | 5,501 / 5,504 | u8 / u64 |

| `LendingMarket` (4,664 bytes; discriminator `f6 72 32 62 48 9d 1c 78`) | Offset |
|---|---|
| `lendingMarketOwner` | 24 |
| `emergencyMode` / `autodeleverageEnabled` / `borrowDisabled` | 122 / 123 / 124 |

Scope `OraclePrices` (28,712 bytes): entry *i* at 40 + 56·*i* — `price.value u64`, `price.exp u64`,
`lastUpdatedSlot u64`, `unixTimestamp u64`.

**Values at the 2026-09-12 capture (slot 446,506,191), decoded by SDK and by offset alike:** USDC available
355,599.950997, borrowed 446,186.304801 (`borrowedAmountSf` 514417785866375382064880048244), utilisation
55.65 %, curve APR **3.4199 %**; debt-withdrawal cap current total 3,622.993258 USDC in the window; ZEC supplied
1,202.60719100, deposit-withdrawal cap current total **−111.01606145 ZEC**; heuristics ZEC `4000 / 20000 / exp 1`
($400–$2,000) and USDC `98 / 102 / exp 2` ($0.98–$1.02); max TWAP divergence 1,000 / 300 bps; Scope chains
[430, 65535…] / [13, 65535…], TWAP [429…] / [456…]. **LendingMarket at slot 446,591,426:** owner
`A11EznxnJM3JrjUvAq16wqoVyPRNz522mdQm6mSmzMeR`, `emergencyMode` 0, `autodeleverageEnabled` 0, `borrowDisabled` 0.

**What the negative counter settles.** klend's `deposit_withdrawal_cap` accumulates **withdrawals** of
deposits per interval and deposits subtract from it (hence −111 ZEC after a day of net deposits);
`debt_withdrawal_cap` accumulates **borrows** and repayments subtract. Deposits are bounded by `depositLimit`
alone; borrows by `borrowLimit` and the 1,000,000 USDC / 86,400 s cap; withdrawals by the 3,000 ZEC / 86,400 s
cap. The earlier reading of the 3,000 ZEC cap as a deposit cap (SOLANA-ARCHITECTURE.md §7, first draft) was
wrong and is corrected there.

**Corrected 2026-12-03 (Addendum 13): the program below is Squads v3 (squads-mpl), not v4.** Squads v4 is
`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`, also immutable on mainnet-beta. The read below stays as it was.

**Squads Protocol v4 (the multisig the program's upgrade authority goes to, §12 (2)).** Program
`SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu`: `executable`, owner the BPF upgradeable loader; its
`ProgramData` `Q1xCTDDfdfB4jk2Wicw1HdutFVdRik5LMKYMcZdT2rU`, last deploy slot 178,977,035, **upgrade authority
NONE — the program is immutable.** Read 2026-09-13 02:42 UTC. What it settles: the multisig program itself cannot
be changed under a vault that holds our upgrade authority. Not read here: the multisig and vault PDA seeds;
the hand-over script (`solana/scripts/authority.mjs`) checks a vault by its owner program on chain, not by
re-deriving seeds.

## Addendum 3 (2026-09-13 03:11–03:16 UTC) · CCTP V2 — the instruction surface on both chains, for the burn code

Addendum 1 probed that the CCTP V2 contracts and programs exist and know each other. Before `deposit_for_burn`
(Solana, BUILD-PLAN B3) and `closeLpAndBurn` (Base, A5) could be written, this read settled the exact call shapes,
the accounts each side needs, and the message format the Base mock must reproduce. Every value below was read
here; nothing is typed from memory. CCTP = Circle's Cross-Chain Transfer Protocol; PDA = program-derived
address; ABI = application binary interface.

### Base — the implementations behind the proxies (`cast` against `base-rpc.publicnode.com`, block **51,239,874**, 03:11:36 UTC; Blockscout verified-source names)

| Proxy (Addendum 1) | Implementation (EIP-1967 slot `0x3608…bbc`, read live) | Verified name | Code |
|---|---|---|---|
| TokenMessengerV2 `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d` | `0x555E272506C06e7E559d57418563742AFE363ec8` | `TokenMessengerV2` (proxy: `AdminUpgradableProxy`) | 14,890 bytes |
| MessageTransmitterV2 `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` | `0x7Db629f6Acc20Be49a0A7565c21CC178E9Ac21e3` | `MessageTransmitterV2` (proxy: `AdminUpgradableProxy`) | 16,882 bytes |

**TokenMessengerV2 ABI (verified source, Blockscout `get_contract_abi` on the implementation).** The two entry
points the router can call, with selectors computed by `cast sig`:

| Function | Selector |
|---|---|
| `depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)` | `0x8e0250ee` |
| `depositForBurnWithHook(…same seven…, bytes hookData)` | `0x779b432d` |

Event: `DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient,
uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee,
uint32 indexed minFinalityThreshold, bytes hookData)`. Views that matter: `messageBodyVersion()` → **1**;
`remoteTokenMessengers(5)` → `0xa65fc81d0fefa8860cb3b83f089b0224be8a6687b7ae49f594c0b9b4d7e93893`, which is
exactly the Solana TokenMessengerMinterV2 program id `CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe` base58-decoded
(so a Base burn addressed to domain 5 is delivered to that program); `isDenylisted(address)` exists — **Circle
holds a denylist on the messenger** (`isDenylisted(0x0)` → false; a denylisted account cannot burn, and the
keeper's simulation would surface that revert); `feeRecipient()` → `0xBEA3621Ef88850E062cF4baCCaD72877E2c3e4Eb`;
`localMinter()` → `0xfd78…D002` (Addendum 1).

**MessageTransmitterV2 ABI.** `receiveMessage(bytes message, bytes attestation) returns (bool success)`,
selector `0x57ecfd28` — anyone may call it; the mint lands at the message's `mintRecipient`, so the receiving
Base account signs nothing. `sendMessage(uint32,bytes32,bytes32,uint32,bytes)` (what the messenger calls).
Events `MessageSent(bytes message)` and `MessageReceived(address indexed caller, uint32 sourceDomain, bytes32
indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody)`; `usedNonces(bytes32)`.
State at block **51,239,965** (03:14:37 UTC): `paused()` false; `signatureThreshold()` **2**;
`getNumEnabledAttesters()` **2**; `maxMessageBodySize()` 8,192; `localDomain()` 6; `version()` 1.

**TokenMinterV2 `0xfd78EE919681417d192449715b2594ab58f5D002`:** `getLocalToken(5, Solana USDC mint as bytes32
0xc6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61)` → **`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`**,
Base's native USDC — the chain's own statement that the Solana → Base route mints the token every Base pool uses
(the correction in `CROSSCHAIN-LOOP-2026-09-12.md` §1, now verified rather than argued). `burnLimitsPerMessage(USDC)`
10,000,000 USDC, unchanged.

### The V2 message format (Circle's technical guide, `developers.circle.com/cctp/technical-guide`, read 2026-09-13)

The Base mock (`contracts/test/mocks/MockCctpV2.sol`) reproduces this byte for byte; the keeper's Stream C
reads the same fields off `MessageSent`. Header, 148 bytes: `version u32 @0` (1) · `sourceDomain u32 @4` ·
`destinationDomain u32 @8` · `nonce bytes32 @12` · `sender bytes32 @44` · `recipient bytes32 @76` ·
`destinationCaller bytes32 @108` (zero = anyone may deliver) · `minFinalityThreshold u32 @140` ·
`finalityThresholdExecuted u32 @144` · `messageBody @148`. BurnMessageV2 body, 228 bytes + hook data:
`version u32 @0` (1) · `burnToken bytes32 @4` · `mintRecipient bytes32 @36` · `amount uint256 @68` ·
`messageSender bytes32 @100` · `maxFee uint256 @132` · `feeExecuted uint256 @164` · `expirationBlock uint256 @196`
· `hookData @228`. Finality thresholds: **1000 = Fast Transfer**, **2000 = Standard** (source-chain finality).
Address encoding as `bytes32`: an EVM address is left-padded with 12 zero bytes; a Solana `mintRecipient` is the
**token account** (the recipient's USDC associated token account), not the wallet or PDA that owns it.

### Solana — TokenMessengerMinterV2's `deposit_for_burn` (Circle's source, `github.com/circlefin/solana-cctp-contracts` master, `programs/v2/token-messenger-minter-v2/src/token_messenger_v2/instructions/deposit_for_burn.rs`, read 2026-09-13)

`DepositForBurnParams { amount: u64, destination_domain: u32, mint_recipient: Pubkey, destination_caller: Pubkey,
max_fee: u64, min_finality_threshold: u32 }` (`Pubkey::default()` as `destination_caller` = anyone may deliver).
Accounts, in order: `owner` (**signer; the burn token account's owner — `has_one = owner`**, so the burn
authority is the token account's owner and nothing else: for Oilskin that is the Account PDA, signing by
`invoke_signed`), `event_rent_payer` (signer, mut), `sender_authority_pda` (`["sender_authority"]`),
`burn_token_account` (mut), `denylist_account` (`["denylist_account", owner]` — absent unless Circle denylisted
that owner), `message_transmitter` (mut), `token_messenger`, `remote_token_messenger` (its `domain` must equal
`destination_domain`), `token_minter`, `local_token` (mut, `["local_token", mint]`), `burn_token_mint` (mut — a
real burn, the supply falls), `message_sent_event_data` (**signer, mut — a fresh keypair per burn; the message
bytes are written into it, rent from `event_rent_payer`**), `message_transmitter_program`,
`token_messenger_minter_program`, `token_program`, `system_program`, then the Anchor `#[event_cpi]` pair
(`event_authority` `["__event_authority"]` of the messenger program, and the program itself). The instruction
CPIs `message_transmitter_v2::send_message` with `event_rent_payer`, `sender_authority_pda`,
`message_transmitter`, `message_sent_event_data`, the sender program and `system_program`.

**The PDAs, derived with those seeds and read at slot 446,596,935 (03:11:53 UTC) and 446,597,419 (03:14:24 UTC),
`api.mainnet-beta.solana.com`, `finalized`:**

| Account | Seeds (program) | Address | Read |
|---|---|---|---|
| `token_messenger` | `["token_messenger"]` (TokenMessengerMinterV2) | `AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W` | exists, owner the messenger program, 177 bytes |
| `token_minter` | `["token_minter"]` | `E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux` | exists, 74 bytes |
| `local_token` (USDC) | `["local_token", USDC mint]` | `CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1` | exists, 130 bytes; `mint` = `EPjF…Dt1v`; **`burn_limit_per_message` 10,000,000 USDC** (the same cap as Base's); `messages_sent` 393,207, `messages_received` 272,705 at the slot |
| `remote_token_messenger` (Base) | `["remote_token_messenger", "6"]` | `BwmDYtQ7jFj8ddaTmKa7fz9hyuK9n58mvc8G7DYNcKjM` | exists, 44 bytes; `domain` **6**, `token_messenger` = Base's `0x28b5…cf5d` left-padded — the two sides name each other |
| `sender_authority` | `["sender_authority"]` | `45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE` | no account (a signing PDA; expected) |
| `denylist_account` (probe) | `["denylist_account", zero pubkey]` | `CJPnLYncUgWDCwAeNvM5oGzP96NBjmHerSc9Zzhaa571` | absent — the state of every owner Circle has not denylisted |
| `message_transmitter` | `["message_transmitter"]` (MessageTransmitterV2) | `W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU` | exists, 225 bytes; `paused` 0, `local_domain` **5**, `version` 1, `signature_threshold` 2, 2 attesters, `max_message_body_size` 8,192 — the same attestation policy as Base's transmitter |

Custody token account named by `local_token`: `6xTBTqJMBr5m7BKqVxmW2x11DfqUwtD3TJsqpxELx72L` (not used by a burn).

**USDC's mint authority on Solana (slot 446,597,739):** `BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG` is an SPL
Token **multisig, 2 of 4** (signers `42XHrxUX5skic589HER817BWiJ5xvhJurrFVKjYCPwnb`,
`BwdZnHHaC7Ho7xAAirLqWVLa9m7iWMkUN7PiZknActzy`, `Cf4s35LcAf9YC7wpdXTSxFg3i3GrvSYMavCVVefw3jd`,
`HvhFE75zWkXvL7gAyjvatQcNrPA99ttFEz78kAgPF31v`); freeze authority `7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar`.
None of the four is the V1 (`DBD8hAwLDRQkTsu6EqviaYNGKPnsAMmQonxf7AH8ZcFY`) or V2 (`E1bQ…2bux`) `token_minter`
PDA, so **how CCTP mints USDC on Solana is not settled by this read** — it does not matter for the burn (a burn
needs only the token account's owner), it matters for Stream C's receive path on localnet, which will mock the
mint rather than clone Circle's authority.

### What this settles for the build

1. The Base router's burn is one `approve(USDC → TokenMessengerV2, amount)` and one `depositForBurn(amount, 5,
   recipientTokenAccount, USDC, 0, maxFee, threshold)` executed AS the account; the mint on the other side needs
   no signature from the recipient. Both are bounded by the keeper grant's USDC budget.
2. The Solana program's burn is one CPI with the Account PDA as `owner`; the client supplies a fresh
   `message_sent_event_data` keypair and pays its rent; `mint_recipient` is the Base `OilskinAccount` left-padded.
3. `maxFee` / `max_fee` and the finality threshold are inputs the caller reads from Circle's API at send time
   (Addendum 1: Fast 1 bp Solana→Base, 1.3 bp Base→Solana, Standard 0); the contracts and the program carry no
   fee number of their own.

### Not verified by this addendum (probe before code depends on it)

1. The Anchor discriminator of `deposit_for_burn` (`sha256("global:deposit_for_burn")[..8]`) and the
   `#[event_cpi]` account pair — pinned by the localnet run against the cloned program, not by this read.
2. `feeExecuted` at delivery against `maxFee` — the keeper's Stream C measures one real transfer on devnet ↔
   Sepolia (Addendum 1's open item 1 stands).
3. The four multisig signers' identities.

### Addendum 3, follow-up (2026-09-13, localnet against the cloned programs) — the three open items, two settled

1. **The discriminator and the `#[event_cpi]` pair — settled.** `sha256("global:deposit_for_burn")[..8]` =
   `[215, 60, 61, 46, 114, 55, 128, 176]`, with the event authority `["__event_authority"]` of the messenger program
   and the program itself appended last: the cloned TokenMessengerMinterV2 accepted the instruction as
   `solana/programs/oilskin/src/cctp.rs` builds it (`tests/crosschain.spec.ts`, 2026-09-13). Two facts the run added:
   the account list (Kamino's refresh context plus Circle's) is **1,422 bytes as a legacy transaction, over the 1,232
   limit** — the burn rides a v0 transaction with an address lookup table (which itself has to be extended in chunks
   of ≈ 12 addresses); and Circle's `MessageSent` account is `8-byte discriminator + rent_payer (32) + created_at (8)
   + message (Vec<u8>)`, its body's `messageSender` being the **burn token account's owner** — the Account PDA — not
   the wallet that signed.
2. `feeExecuted` against `maxFee` at delivery — still open (Stream C, devnet ↔ Sepolia).
3. The multisig signers — still open.

## Addendum 4 (2026-09-13 14:41–14:45 UTC) · CCTP V2 — the RECEIVE side on Solana and Circle's attestation service

Addendum 3 settled the burn. This one settles what happens to the message afterwards, for Stream C: the
accounts `receive_message` needs on Solana, and the shape of Circle's attestation answer read against a real
transfer. CCTP = Circle's Cross-Chain Transfer Protocol; PDA = program-derived address; ATA = associated token
account.

### The receive-side accounts (seeds from Circle's source; derived and read, `finalized`, slot **446,728,203**)

`MessageTransmitterV2.receive_message(message, attestation)` takes: `payer` (signer, mut), `caller` (signer),
`authority_pda`, `message_transmitter`, `used_nonce` (**init** — `["used_nonce", the message's 32-byte nonce]`),
`receiver` (executable, not the transmitter itself), `system_program`, the Anchor `#[event_cpi]` pair, then the
receiver's own accounts as **remaining accounts**. It verifies the attestation, records the nonce, and CPIs into
the receiver — `handle_receive_finalized_message` when `finalityThresholdExecuted ≥ 2000`, the *unfinalized*
handler below it.

| Account | Seeds (program) | Address | Read |
|---|---|---|---|
| `authority_pda` | `["message_transmitter_authority", TokenMessengerMinterV2]` (MessageTransmitterV2), bump 255 | `DsAdX23SVpTPYhKP2ua1mx8gTPqLyzx7a43cyxYjS2up` | no account — a signing PDA (expected) |
| `token_pair` (Base USDC) | `["token_pair", "6", Base USDC as bytes32]` (TMM), bump 251 | `3udrkuozTYGBVMyMdxmXWVTUrnpmSh7kEZiq67A8jTws` | 77 bytes; `remote_domain` **6**, `remote_token` `0x…833589fc…2913`, `local_token` = the USDC local token of Addendum 3 |
| `custody_token_account` | `["custody", USDC mint]` (TMM), bump 255 | `6xTBTqJMBr5m7BKqVxmW2x11DfqUwtD3TJsqpxELx72L` | an SPL **token account** (165 bytes) holding **50,130,046.985279 USDC** |
| `fee_recipient_token_account` | ATA(`token_messenger.fee_recipient`, USDC) | `6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3` | exists, 165 bytes, balance 0 at the read |
| MessageTransmitterV2 `__event_authority` | `["__event_authority"]` | `2PcXTomVAbX5Es1NUZUkxwuCm8tvV4NmRk3fmQWFCWoV` | signing PDA |
| TokenMessengerMinterV2 `__event_authority` | `["__event_authority"]` | `6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd` | signing PDA |

**`token_messenger` decoded** (the 177-byte account of Addendum 3): `message_body_version` **1**,
`authority_bump` **254**, `min_fee` **0**, `denylister` `7dT4WrwkfZXrgP7dxt6oDpiL3fNEGRwciY8o2pCTrYkm`, `owner`
`4GiscJFQXMibpSXDRK8YFpX5SGXLVjWGJBCB9Ls7FZEs`, `fee_recipient` `4BPnUzFDibVcWQ5zzixGodRUHwqDxHYpUPdPYus3Bn56`,
`min_fee_controller` `5UzrTqTFDELUqbB2UNVhtTJCKarivMrkQxJoDeJ48yyv`.

**What the custody account settles.** CCTP does **not** mint USDC on Solana on delivery — it pays out of a
custody token account it already holds, so the 2-of-4 mint multisig of Addendum 3 is irrelevant to a receive.
A localnet delivery therefore needs the custody account cloned and funded, not a mint authority.

**`message_transmitter` attesters** (same account, decoded): `signature_threshold` **2**, enabled attesters
`0x725b06f73ff761ef5390e39315e2bfbf60d33f96` and `0x52ed4cbff8dce6a19748043f3240ec03c834bcef` — 20-byte
Ethereum addresses stored right-aligned in a 32-byte field. Circle's program recovers each signature with
`secp256k1_recover` over the message hash and requires the recovered signers to be **strictly ascending**.

### Circle's attestation service, read against a real transfer (2026-09-13 14:45 UTC)

`GET https://iris-api.circle.com/v2/messages/{sourceDomain}?transactionHash=…` (or `?nonce=…`); the sandbox is
`https://iris-api-sandbox.circle.com`. Read for Base burn
`0xa9cb69894a97d99530c1274e8d8c7e7b148fc1b0e8b57a7ba267f5ed4ac32737` (block 51,260,534), recorded verbatim in
`docs/research/cctp-attestation-a9cb6989.json`.

Answer: `{ messages: [ { attestation, message, eventNonce, cctpVersion, status, decodedMessage, delayReason } ],
sourceTxHash }`. On that transfer: `status` **"complete"**, `cctpVersion` **2**, the attestation **130 bytes =
2 × 65** (the threshold), the message **464 bytes** (148 header + 228 body + 88 of hook data), `maxFee` 1,557
and **`feeExecuted` 1,298** — the first live observation that the executed fee lands below the burn's bound
(Addendum 3's open item 2). Numeric fields come back as **strings**.

**The finding that shapes the code: `decodedMessage` is null-filled for a non-EVM destination.** That transfer
went to domain 27, and Circle returned `recipient`, `destinationCaller` and `decodedMessageBody.mintRecipient`
as **`null`** while the raw `message` carried them perfectly. A Solana-bound burn (domain 5) is non-EVM the same
way. So the keeper decodes the raw bytes with `packages/shared` `decodeCctpBurnMessageV2` and matches nonce,
recipient, amount and domain itself (`parseAttestationResponse`); Circle's decoded fields are never trusted. Our
decoder reproduces Circle's own numbers on that message exactly — nonce, both domains, amount and fee all agree.

### Not verified by this addendum

1. A delivery actually executed (no Solana-bound Oilskin burn exists yet); the localnet spec mocks the
   transmitter because an attestation needs Circle's attester keys.
2. Circle's Fast Transfer wall-clock time (Addendum 1's open item stands).

## Addendum 5 (2026-09-25 21:58:40 UTC) · Circle's fee and allowance API re-read, the response schema, and the documented degrade rule

Read for the keeper's Fast-versus-Standard choice (`CROSSCHAIN-RUNBOOK-2026-09-13.md` §5's open item), with
`curl`, unauthenticated, from the founder's Mac; the three bodies are recorded verbatim in
`docs/research/cctp-fees-2026-09-25.json` and parsed by `packages/shared` (`parseCctpFeeResponse`,
`parseCctpAllowanceResponse`) under test. CCTP = Circle's Cross-Chain Transfer Protocol; bp = basis point.

| Endpoint (`https://iris-api.circle.com`) | Body, verbatim | Meaning |
|---|---|---|
| `/v2/burn/USDC/fees/6/5` (Base → Solana, the protective burn) | `[{"finalityThreshold":1000,"minimumFee":1.3},{"finalityThreshold":2000,"minimumFee":0}]` | Fast **1.3 bp**, Standard **0** — unchanged from Addendum 1's read of 2026-09-12 |
| `/v2/burn/USDC/fees/5/6` (Solana → Base, the deploy direction) | `[{"finalityThreshold":1000,"minimumFee":1},{"finalityThreshold":2000,"minimumFee":0}]` | Fast **1 bp**, Standard **0** — unchanged |
| `/v2/fastBurn/USDC/allowance` | `{"allowance":54436850.827264,"lastUpdated":"2026-09-25T21:58:40.744Z"}` | **$54,436,850.83** (Addendum 1: $53,140,871.26 on 2026-09-12); Circle stamps the figure with its own time |

**The schema, from Circle's API reference (read 2026-09-25).** `minimumFee`: *"Minimum fees for the transfer,
expressed in basis points (bps). For example, 1 = 0.01%."* `allowance`: *"The current USDC Fast Burn allowance
remaining, in full units of USDC up to 6 decimals."* `lastUpdated`: an ISO 8601 UTC timestamp. The fee endpoint
may also carry an optional `forwardFee` object when asked with `?forward=true`; the keeper does not ask for it.

**The rule the keeper's choice rests on, from Circle's CCTP fees page** (`developers.circle.com/cctp/concepts/fees`,
read 2026-09-25, under "Maximum fee parameter"): *"Insufficient fees: If fees increase, your Fast Transfers may be
degraded to Standard Transfers when the provided `maxFee` is below the required threshold."* And under "Standard
Transfer fee switch": *"Some blockchains support a Standard Transfer fee switch, which enables enforcing a minimum
fee during a CCTP Standard Transfer."* From the technical guide (`/cctp/technical-guide`, "Defined finality
thresholds"): *"Any `minFinalityThreshold` value below 1000 is treated as 1000"* and *"any value above 1000 is
treated as 2000."* So the asymmetry the code follows: asking for Fast with a bound Circle cannot honour costs
seconds-to-minutes, never a revert; asking for Standard when Fast was possible costs minutes on a protective rung;
and a `maxFee` under a route's Standard minimum is the one shape that reverts on chain (a fee-switch route; both
Oilskin routes read 0 today). `docs/research/cctp-fees-2026-09-25.json` carries the schema sentences beside the bodies.

### Not verified by this addendum (probe before code depends on it)

1. **What Circle charges on a Fast request it degrades to Standard because the *allowance* is exhausted** — the
   fees page names the insufficient-`maxFee` case as a cause of degradation; it does not say whether a transfer
   degraded for the allowance is charged the Fast fee it asked for or the Standard fee. The keeper therefore sends
   Standard itself when a fresh allowance figure says the amount cannot be Fast (shared `chooseCctpFinality`),
   rather than rely on the answer. One real degraded transfer would settle it.
2. Whether either Oilskin route ever turns its Standard fee switch on — the schedule is re-read at every send, so a
   non-zero Standard minimum is handled, but it has not been seen.
3. Circle's Fast Transfer wall-clock time (Addendum 1's open item stands; nothing has crossed a chain for real).

## Addendum 6 (2026-11-22 14:23 UTC) · The cluster's genesis hash, read so the keeper can pin it

Read with `curl` (JSON-RPC `getGenesisHash`, unauthenticated) from the founder's Mac. RPC = remote
procedure call.

| Cluster | Endpoint | `getGenesisHash` |
|---|---|---|
| mainnet-beta | `https://api.mainnet-beta.solana.com` | **`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`** |
| mainnet-beta | `https://solana-rpc.publicnode.com` | `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` (the same) |
| devnet | `https://api.devnet.solana.com` | `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` |

The mainnet-beta hash is pinned as `SOLANA_CLUSTER.genesisHash` in `packages/shared/src/solana.ts`; the
keeper reads the RPC's answer at startup and refuses any other cluster unless the operator names one
(`SOLANA_EXPECTED_GENESIS_HASH`), and refuses `scope-only` on mainnet-beta outright
(`agent/src/solana/config.ts` `clusterRefusal`; `AUDIT-2026-11-22.md`, hardening). The devnet hash is
recorded for the devnet ↔ Sepolia run and is not in code. A local validator's hash is new with every
ledger and is never pinned.

## Addendum 7 (2026-11-22 15:20 UTC) · Kamino's USDC reserve: where the cumulative borrow rate sits

Read with `curl` (`getAccountInfo`, base64, `confirmed`) from `https://api.mainnet-beta.solana.com` at slot
**472,592,655**: the ZCASH market's USDC reserve `EW9vT7g2VH2aTFfcbaXRUCbF7jEfaLwMiJpckwDZwUZd`, 8,624 bytes,
owner klend. The web's existing offsets read as before — `available_amount` u64 @224 (59,498.11 USDC),
`borrowed_amount_sf` u128 @232 (857,240.13 USDC) — and klend's `ReserveLiquidity` field order continues:
`market_price_sf` @248 (0.99987), `market_price_last_updated_ts` @264, **`mint_decimals` @272 = 6** (the
alignment check), two limit-crossed timestamps @280 and @288 (both 0), then **`cumulative_borrow_rate_bsf`
@296**, a BigFraction of four little-endian u64 limbs scaled 2^60: **1.0217248**. The obligation's own copy
of the rate it last accrued to sits in each borrow element at +32 (`kamino.rs`, already recorded), and the
recorded 2026-09-12 capture (`services/yield/test/fixtures/solana-mainnet-2026-09-12.json`) agrees: its top
borrower's rate is ≥ 1.0 and ≤ the reserve's. `web/lib/solana/reads.ts` `accruedDebtUnits` uses the ratio of
the two to size a close (`AUDIT-2026-11-16.md` W-B).

Also re-read the same day, on Base (`cast call`, `https://mainnet.base.org`, block 60,851,369):
`TokenMessengerV2.localMinter()` = `0xfd78EE919681417d192449715b2594ab58f5D002` and its
`burnLimitsPerMessage(USDC)` = **10,000,000 USDC** (1e13 base units) — unchanged since Addendum 1, and now read
live by `StrategyRouter` at every burn (`AUDIT-2026-11-16.md` C-L3).

## Addendum 8 (2026-11-26 19:17–19:20 UTC) · Which of the program's mainnet accounts exist on devnet

Read for the devnet pre-flight (`SOLANA-DEPLOY.md` §0b) with `curl` (JSON-RPC `getAccountInfo`,
unauthenticated) against `https://api.devnet.solana.com`, slots 526,610,681–526,610,905; that endpoint
answered `getGenesisHash` = `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` (devnet, Addendum 6). Every address
is the one `programs/oilskin/src/generated/addresses.rs` and `solana/scripts/lookup-table.mjs` carry.

| Account | Address | On devnet |
|---|---|---|
| klend (Kamino lending) program | `KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD` | executable, upgradeable loader |
| Kamino farms program | `FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr` | executable, upgradeable loader |
| Scope program | `HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ` | **absent** |
| ZCASH lending market | `GBJ3bzUiMfwC9ugaF3MM68EXMDyTUb5UryRRAcVjEowd` | **absent** |
| Scope oracle prices | `3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH` | **absent** |
| bridged ZEC mint | `A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS` | **absent** |
| ZEC reserve | `6e8XcrdencrXBjXtTqYkRS63nS36petvzkV3gBf2ezbH` | **absent** |
| USDC reserve | `EW9vT7g2VH2aTFfcbaXRUCbF7jEfaLwMiJpckwDZwUZd` | **absent** |
| mainnet USDC mint | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | a system-owned account holding lamports — **not a mint** |
| CCTP V2 token messenger minter program | `CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe` | executable, upgradeable loader |
| CCTP V2 message transmitter program | `CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC` | executable, upgradeable loader |
| token messenger | `AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W` | owned by the token messenger minter |
| token minter | `E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux` | owned by the token messenger minter |
| remote token messenger, domain 6 | `BwmDYtQ7jFj8ddaTmKa7fz9hyuK9n58mvc8G7DYNcKjM` | owned by the token messenger minter |
| message transmitter | `W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU` | owned by the message transmitter |
| local token (mainnet USDC) | `CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1` | **absent** (on mainnet-beta, slot 474,262,527: owned by the token messenger minter) |
| token pair (domain 6) | `3udrkuozTYGBVMyMdxmXWVTUrnpmSh7kEZiq67A8jTws` | **absent** |
| custody token account | `6xTBTqJMBr5m7BKqVxmW2x11DfqUwtD3TJsqpxELx72L` | **absent** |
| Circle's fee recipient token account | `6zNSMmZGMhNyqZMHkx2L63DLuqh5qoqBhaQJPJD7Fvt3` | **absent** |
| Squads Protocol ~~v4~~ **v3** program (corrected 2026-12-03, Addendum 13; v4 is `SQDS4ep6…pCf`, on devnet too) | `SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu` | executable, upgradeable loader |

Five more table addresses — klend's `["lma", market]` authority `DHb8…PaSn`, the sender authority `45hz…6BFE`,
`6TCC…xHNd`, the message transmitter authority `DsAd…S2up` and its event authority `2PcX…CWoV` — are absent
on devnet **and on mainnet-beta** (read there at slots 474,262,510–474,262,523): they are program-derived
signers with no account data, so their absence says nothing about the cluster.

What follows: on devnet the program's Kamino path and its USDC burn have nothing to act on. The local-token,
token-pair and custody accounts are keyed to the mint, so devnet's would be different addresses, derived from
Circle's devnet USDC mint, which is not read here. The CCTP state the program checks by address that is not
keyed to the mint (the token messenger, the domain-6 remote messenger) is at the same address on both clusters.

## Addendum 9 (2026-11-26) · Kamino farms: the V2 farm slots, the user-state PDA, and both reserves' farm fields

Read for RT-20261124-27 (`docs/AUDIT-2026-11-24-redteam.md`): a farm switched on for either reserve makes every
V2 call that passes "no farm" fail with klend's `FarmAccountsMissing` (code 6120, "Farm accounts to refresh are
missing"). Interface from the pinned klend-sdk 12.0.0 under `solana/readers/node_modules/@kamino-finance/klend-sdk/src`
(codegen and `idl/klend.json` 1.25.0); no klend Rust source is in the repo.

| Subject | What was read | Source |
|---|---|---|
| V2 farm slots | deposit and withdraw: [14] obligation farm user state, [15] reserve farm state, [16] farms program. borrow: [12], [13], [14]. repay: [9], [10], then lending-market authority [11], farms program [12]. "No farm" = the klend program id, read-only; present farm accounts are writable | `@codegen/klend/instructions/{depositReserveLiquidityAndObligationCollateralV2,borrowObligationLiquidityV2,repayObligationLiquidityV2,withdrawObligationCollateralAndRedeemReserveCollateralV2}.ts` (keys and the `isSome` / `programAddress` fallbacks) |
| Which farm each call uses | deposit and withdraw: the ZEC reserve's `farm_collateral`; borrow and repay: the USDC reserve's `farm_debt` | `classes/action.ts` `addDepositIxV2` :2187-2195, `addWithdrawIxV2` :2521-2530, `addBorrowIxV2` :2326-2342, `addRepayIxV2` :2637-2655; `getFarmAccountsForReserve` :4968-5017 |
| Obligation farm user state | PDA `["user", reserve farm state, obligation]` under Kamino Farms `FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr` | `utils/seeds.ts` :283-293; farms-sdk 3.2.26 `getUserStatePDA` |
| `init_obligation_farms_for_reserve` | discriminator `[136,63,15,186,211,152,168,164]` (re-derived from `sha256("global:init_obligation_farms_for_reserve")`); arg `mode` u8 (Collateral 0, Debt 1); accounts: payer (writable, signer), owner (read-only, NOT a signer), obligation (w), lending-market authority, reserve (w), reserve farm state (w), obligation farm (w), lending market, farms program, rent, system program. Any payer may create it ("keeper-cranked", `action.ts` :4207-4209) | `@codegen/klend/instructions/initObligationFarmsForReserve.ts`; `types/ReserveFarmKind.ts` |
| Reserve farm fields | `farm_collateral` at offset 64, `farm_debt` at 96 (after the 8-byte discriminator, version u64, a 16-byte LastUpdate and the lending market at 32) | `@codegen/klend/accounts/Reserve.ts` :71-80, `types/LastUpdate.ts` |
| Both reserves today | Read-only `getMultipleAccounts` on `https://api.mainnet-beta.solana.com`, slot **474,266,447** (2026-11-26): ZEC reserve `6e8Xcr…ezbH` and USDC reserve `EW9vT7…wUZd` are owned by klend, carry the Reserve discriminator and lending market `GBJ3bz…Eowd`, and both have `farm_collateral` and `farm_debt` = the default key: **no farm on either**. Agrees with the red team's read at slot 474,261,096 and with Addendum-era row "Farms none / none" | read in this session |

**Not established (no klend Rust source):** whether klend itself checks the farm state it is given against the
reserve's field; the exact condition that raises `FarmAccountsMissing`; whether `init_obligation_farms_for_reserve`
checks `owner` against the obligation. The program therefore checks the farm accounts itself (RT-20261124-27's
fix). Kamino Farms' upgrade authority remains the open question it was (see "Not verified" above).

## Addendum 10 (2026-11-27) · Kamino oracle configuration: the four oracle slots, where each reserve names them, and "none"

Read for RT-20261127-2 (`docs/AUDIT-2026-11-27-redteam.md`). The program pinned the Scope `OraclePrices`
account and passed "none" for Pyth and both Switchboard slots, so a market owner's
`update_reserve_config(UpdateScopePriceFeed)` locked every exit. The fix reads each reserve's own oracle
configuration. Interface from the pinned klend-sdk 12.0.0 under `solana/readers/node_modules/@kamino-finance/klend-sdk/dist`;
no klend Rust source is in the repo.

| Subject | What was read | Source |
|---|---|---|
| `refresh_reserve` accounts | `[0]` reserve (w), `[1]` lending market, `[2]` Pyth price, `[3]` Switchboard price aggregator, `[4]` Switchboard TWAP aggregator, `[5]` Scope `OraclePrices`; an empty slot is the klend program id, read-only | `@codegen/klend/instructions/refreshReserve.js` :11-24 |
| How the SDK fills them | each slot from the reserve's OWN config: `config.tokenInfo.pythConfiguration.price`, `.switchboardConfiguration.priceAggregator`, `.switchboardConfiguration.twapAggregator`, `.scopeConfiguration.priceFeed`; a field that is `nu11111111111111111111111111111111111111111` or the all-zero key `11111111111111111111111111111111` is passed as empty | `classes/action.js` `addRefreshReserveIxs` :2444-2457, `optionalAccount` :2436-2443; `utils/pubkey.js` `NULL_PUBKEY` :8, `isNotNullPubkey` :15-17 |
| Reserve offsets (with the 8-byte discriminator) | `config` 4856; `tokenInfo` 5032; `scopeConfiguration.priceFeed` **5112**, `.priceChain` u16×4 **5144**, `.twapChain` u16×4 **5152**; `switchboardConfiguration.priceAggregator` **5160**, `.twapAggregator` **5192**; `pythConfiguration.price` **5224**; `blockPriceUsage` 5256 | `@codegen/klend/accounts/Reserve` `layout.offsetOf`, computed in this session |
| The "none" sentinel's bytes | `nu11…` decodes to `0bc1eed8d074f1c337d44c164bca28d84cce1ba98a40b11c135a9c0000000000` | base58-decoded in this session |
| Both reserves, 2026-09-12 capture | `agent/test/fixtures/solana/mainnet-2026-09-12.json` (slot 446,506,191, never edited). ZEC `6e8Xcr…ezbH`: Scope feed `3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH`, price chain [430, —, —, —], TWAP chain [429, —, —, —]; USDC `EW9vT7…wUZd`: the same feed, [13, …], [456, …]. On both, Switchboard price, Switchboard TWAP and Pyth = `nu11…` (none) | decoded at the offsets above in this session |
| Who may change them | `update_reserve_config` modes 19 `UpdateScopePriceFeed`, 20 `UpdatePythPrice`, 21 `UpdateSwitchboardFeed`, 22 `UpdateSwitchboardTwapFeed`, 14 `UpdateTokenInfoScopeTwap`, 15 `UpdateTokenInfoScopeChain`: none is in the SDK's global-admin-only list, so the market owner signs them | `@codegen/klend/types/UpdateConfigMode.js` (discriminators); `classes/reserve.js` :1778-1786 (the global-admin list), :1798 (signer choice) |
| klend checks a passed feed against the config | proven on a keyless localnet (RT-20261127-2, `redteam/RT-20261127-2` @ a064ccd): after the market owner's `UpdateScopePriceFeed` to the Hubble feed `3NJYftD5sjVfxSnUdZ1wVML8f3aC6mp1CXCL6L7TnU8C` (a Scope `OraclePrices` account; facts "Scope oracle" above), `refresh_reserve` succeeds with that account and fails `InvalidScopePriceAccount` (6056) with `3t4J…` | localnet, 2026-11-27 |
| klend global config | PDA `["global_config"]` under klend = `BEe6HXZf6cByeb8iCxukjB8k74kJN3cVbBAGi49Hfi6W`; `update_reserve_config` reads it (accounts: signer, global config, lending market, reserve (w), instructions sysvar) | `utils/seeds.js` `globalConfigPda` :232-234; `@codegen/klend/instructions/updateReserveConfig.js` |

**Not established:** whether klend also checks a passed oracle account's OWNER (beyond comparing its key with the
config); the exact rules that raise `InvalidPythPriceAccount` (6054) and `InvalidSwitchboardAccount` (6055) (the
IDL's text says "does not match configuration"); how klend prices a multi-link Scope chain.

## Addendum 11 (2026-11-29) · Kamino Farms: who may harvest a reward, and where it is paid (Next up 30)

Read for Next up 30 (review of `6ae2a76`): could rewards on a farm attached to an Oilskin obligation be claimed? Sources:
`@kamino-finance/farms-sdk` 3.2.26 and `@kamino-finance/klend-sdk` (installed under `solana/readers/node_modules`), and
the farms program's Rust source, `github.com/Kamino-Finance/kfarms` branch `master`, read 2026-11-29 through GitHub's
rendered view — **no commit pinned**, so the last three rows hold for that branch on that day, not for the deployed
program's exact build.

| Subject | What was read | Source |
|---|---|---|
| `harvest_reward` accounts | discriminator `[68,200,228,233,184,32,226,188]`, arg `rewardIndex` u64; accounts: payer (w), user state (w), farm state (w), global config, reward mint, user reward token account (w), rewards vault (w), rewards treasury vault (w), farm vaults authority, Scope prices, token program. No owner account | farms-sdk `dist/@codegen/farms/instructions/harvestReward.js` |
| The SDK's own claim | pays to `getAssociatedTokenAddress(user, rewardMint, rewardTokenProgram)`, `user` being the claimer, creating that account first if missing; a delegated farm's user states are looked up by delegatee | farms-sdk `dist/Farms.js` `claimForUserForFarmRewardIx` |
| Who owns an obligation's farm user state | klend passes `obligationOwner: obligation.state.owner` when it creates the user state — for an Oilskin obligation, **the Account PDA** | klend-sdk `dist/classes/action.js` (the farm-init helper near :2675) |
| Who must sign `harvest_reward` | only `payer`, with `check_owner_harvesting_permissionless`: when the farm's `is_harvesting_permissionless == 0`, `payer` must equal `user_state.owner`; otherwise any payer | kfarms `programs/kfarms/src/handlers/handler_harvest_reward.rs` |
| Where the reward is paid | `user_reward_token_account` has `token::authority = user_state.owner`, and when payer ≠ owner it must be the owner's associated token account (`UserRewardTokenAccountMustBeAta`); `delegatee` is not checked | same file |
| The user state's `owner` for a delegated farm | `initialize_user` takes `owner` as "the owner of the delegatee in case of delegated farms"; the PDA is seeded by the delegatee (the obligation) | kfarms `handler_initialize_user.rs` |

**What it means for Oilskin.**
1. On a farm whose harvesting is **not** permissionless, the payer must be the Account PDA, which only the Oilskin
   program can sign for, and the program has no harvest instruction: the rewards would be **unclaimable** (lost
   yield, never principal).
2. On a **permissionless** farm anyone may crank the harvest into the Account PDA's reward-mint associated token
   account, and the owner takes it home with `transfer_out` — which moves any classic SPL-Token mint the Account
   holds (`transfer_out.rs`), but not a Token-2022 mint (it takes `Program<'info, Token>`).
3. No farm is on for the ZCASH reserves today (Addendum 9; the keeper says when one switches on).

**Not established:** a farm's `is_harvesting_permissionless` value (no farm exists to read); whether any other kfarms
instruction lets the farm's delegate authority redirect or harvest rewards; the deployed farms program's exact build.

## Addendum 12 (2026-12-02) · klend's cToken exchange rate and its withdrawal cap, read from source (RT-20261127-14, RT-20261127-3)

Read 2026-12-02 from klend's Rust source, `github.com/Kamino-Finance/klend` at commit **c3258aa** (`master` at
2026-12-02 11:49 UTC; raw files fetched, read-only), and from `@kamino-finance/klend-sdk` 12.0.0 (installed under
`solana/readers/node_modules`). The commit is the public `master`, not a build hash matched to the deployed program
`KLend2g3…`; the rows hold for that source.

| Subject | What was read | Source |
|---|---|---|
| A reserve's total liquidity supply | `available + borrowed_sf − accumulated_protocol_fees_sf − accumulated_referrer_fees_sf − pending_referrer_fees_sf` (all × 2^60 as `Fraction`) | klend `state/reserve.rs` `ReserveLiquidity::total_supply`; klend-sdk `classes/reserve.js` `getTotalSupplySf` (same terms) |
| The cToken exchange rate | `mint_total_supply ÷ total_supply` (1:1 when either is zero); a redeem pays `floor(ctokens × total_supply ÷ mint_total_supply)` | klend `state/reserve.rs` `exchange_rate`, `collateral_to_liquidity`; klend-sdk `getCollateralExchangeRate` |
| Where the three fee totals sit in a `Reserve` | `accumulatedProtocolFeesSf` **344**, `accumulatedReferrerFeesSf` **360**, `pendingReferrerFeesSf` **376** (u128 each): the liquidity block starts at 128, and `cumulativeBorrowRateBsf` (48 bytes: `[u64; 4]` + `[u64; 2]` padding) sits at 296–343 | klend-sdk 12.0.0 codegen `types/ReserveLiquidity.js` and `types/BigFractionBytes.js` field order, from the offsets already verified above (224 / 232 / 248 / 272 / 296) |

**What it settles for the build (RT-20261127-14).** `keeper_protect`'s `ctokens_for` priced cTokens at
available + borrowed, without the fees, so once a reserve has accrued them a sale released fewer ZEC than the grant was
charged for and the keeper paid for. The program (`reserve_total_supply_sf`), the keeper's `ctokensToLiquidity` and the
web's now subtract all three. The ZEC reserve cannot be borrowed today (borrow limit 0, above), so its fees are zero and
nothing changed in practice yet.

| Subject (withdrawal cap, RT-20261127-3) | What was read | Source |
|---|---|---|
| Which withdraws count against `deposit_withdrawal_cap` | `redeem_reserve_collateral` adds the redeemed liquidity to the cap only when `add_amount_to_withdrawal_caps`; `REGULAR` (the redeeming withdraw `withdraw_obligation_collateral_and_redeem_reserve_collateral` and `repay_and_withdraw_redeem`) = **true**; `FOR_WITHDRAW_QUEUED_LIQUIDITY` = true; `FOR_LIQUIDATION` (`post_liquidate_redeem`) = **false** | klend `lending_market/lending_operations.rs` `redeem_reserve_collateral` and its three call sites; `state/types.rs` `RedeemCollateralOptions` |
| The plain collateral withdraw | `withdraw_obligation_collateral` (cTokens to the user, not redeemed) does not touch the cap | klend `lending_operations.rs` `withdraw_obligation_collateral` |
| What the cap still lets out | interval length 0 → no cap; capacity < 0 → 0; the interval lapsed (`now − last_interval_start ≥ interval`) → counted from 0; otherwise `capacity − current_total` when that is ≥ 0, else 0; a withdraw over it fails `WithdrawalCapReached`; deposits subtract from the total | klend `lending_market/withdrawal_cap_operations.rs` `remaining_withdrawal_caps_amount`, `check_and_update_withdrawal_caps` |

**What it settles (RT-20261127-3).** Once a window is full, every keeper sale and the owner's `withdraw` /
`close_position` fail while a stranger's liquidation does not. The keeper now decodes the cap (`layouts.ts`, offset
5,416) and plans no sale above the room left (`withdrawalCapRoom`, the rule above); `RISKS.md` §22 states the residual.

## Addendum 13 (2026-12-03 10:21–10:25 UTC) · Squads v4: the real program id, the vault seeds, the Multisig layout (RT-20261126-16)

Addendum 2 named `SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu` as Squads v4. It is Squads **v3**: the v3 source
(`Squads-Protocol/squads-mpl`, `programs/squads-mpl/src/lib.rs`) declares that id, and the v4 source and README
(`Squads-Protocol/v4` `main`, commit `3a39735d0c56249bf2ce4b16b3229d7be87ad55f`, read 2026-12-03) declare
`SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` for mainnet-beta and devnet. `solana/readers/read-authorities.mjs` already
labelled the two correctly. On chain, read with `node solana/scripts/authority.mjs --program <id>` (two
`getAccountInfo` reads each):

| Program | Cluster, slot | ProgramData | Last deploy slot | Upgrade authority |
|---|---|---|---|---|
| `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` (v4) | mainnet-beta, 476,935,611 | `Fy3YMJCvwbAXUgUM5b91ucUVA3jYzwWLHL3MwBqKsh8n` | 302,582,236 | **NONE — immutable** |
| `SMPLecH534NA9acpos4G6x7uf3LWbCAwZQE9e8ZekMu` (v3) | mainnet-beta, 476,935,620 | `Q1xCTDDfdfB4jk2Wicw1HdutFVdRik5LMKYMcZdT2rU` | 178,977,035 | NONE — immutable |
| `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf` (v4) | devnet, 528,993,236 | `Fy3YMJCvwbAXUgUM5b91ucUVA3jYzwWLHL3MwBqKsh8n` | 446,638,068 | `HM5y4mz3Bt9JY9mr1hkyhnvqxSH4H2u2451j7Hc2dtvK` (upgradeable on devnet) |

From the v4 source at that commit (`programs/squads_multisig_program/src/`):

| Subject | What was read | Source file |
|---|---|---|
| Seeds | `SEED_PREFIX` = `SEED_MULTISIG` = `b"multisig"`, `SEED_VAULT` = `b"vault"` | `state/seeds.rs` |
| Multisig PDA | `[SEED_PREFIX, SEED_MULTISIG, create_key]` | `instructions/multisig_create.rs` |
| Vault PDA | `[SEED_PREFIX, multisig, SEED_VAULT, vault_index as u8]` under the v4 program | `instructions/vault_transaction_create.rs` |
| `Multisig` account | Anchor discriminator (8) · `create_key` 32 · `config_authority` 32 (default key = autonomous: config changes go through member votes) · `threshold` u16 · `time_lock` u32 (seconds between approval and execution; `MAX_TIME_LOCK` 3 × 30 days) · `transaction_index` u64 · `stale_transaction_index` u64 · `rent_collector` Option<Pubkey> · `bump` u8 · `members` Vec<{ key, permissions u8 }> | `state/multisig.rs` |
| Permissions | `Initiate` 1, `Vote` 2, `Execute` 4 (bit mask) | `state/multisig.rs` |

**What it settles for the build.** `authority.mjs` now proves a hand-over target by deriving vault *i* from the
multisig's address with these seeds, reading the multisig under the v4 id, and refusing a controlled or 1-of-n
multisig; an account owned by the v3 program is refused by name. Borsh writes `rent_collector` = None as one byte, so
the decoder reads the bump at offset 95 or 127 (the account's allocated size reserves 32 bytes either way).

## Addendum 14 (2026-12-03) · klend's borrow factor in HF and the withdraw bound (RT-20261126-37)

Read 2026-12-03 from klend's Rust source, `github.com/Kamino-Finance/klend` at commit **c3258aa**
(`c3258aaab68c1820fb0e34cab33d0d5e09ebf118`, still `master` at the read; raw files fetched, read-only). As with
Addendum 12, the commit is the public `master`, not a build hash matched to the deployed program.

| Subject | What was read | Source |
|---|---|---|
| The factor klend applies | `borrow_factor_f` = 1 inside an elevation group, else `get_borrow_factor() = max(1, borrow_factor_pct ÷ 100)`; `refresh_obligation_borrows` sums each borrow's market value × that into `borrow_factor_adjusted_debt_value` | klend `state/reserve.rs` `borrow_factor_f`, `get_borrow_factor`; `lending_market/lending_operations.rs` `refresh_obligation_borrows` |
| The obligation's LTV | `loan_to_value() = borrow_factor_adjusted_debt_value ÷ deposited_value` | klend `state/obligation.rs` `loan_to_value` |
| How much a withdraw may take while there is debt | `max_withdraw_value`: zero when `allowed_borrow_value ≤ borrow_factor_adjusted_debt_value`, else `(allowed_borrow_value − borrow_factor_adjusted_debt_value) × 100 ÷ the reserve's LTV %` (the liquidation-threshold variant uses `unhealthy_borrow_value − 1`); a larger withdraw fails `WithdrawTooLarge` | klend `state/obligation.rs` `max_withdraw_value`; `lending_market/lending_operations.rs` `withdraw_obligation_collateral` |

So the USDC reserve's `borrowFactorPct` (100 today, the table above) multiplies the debt in Kamino's HF
(`unhealthy_borrow_value ÷ borrow_factor_adjusted_debt_value`), in its LTV and in the bound a sale's withdraw must
meet; a repay of R USDC lowers the weighted debt by R × the factor ÷ 100. The keeper's S5, repay sizing and sale
bounds use it (`agent/src/solana/valuation.ts`, `policy.ts`).

**Reserve status (read 2026-12-03 at the same commit, RT-20261126-38; cross-checked against klend-sdk 12.0.0's
`ReserveStatus` codegen and its `check_borrow_possible` / rollover mirrors in `classes/obligation.ts`).**

| Subject | What was read | Source |
|---|---|---|
| The values | `ReserveStatus { Active = 0, Obsolete = 1, Hidden = 2 }`; `update_reserve_config` refuses any other byte; `init_reserve`'s default config is Hidden | klend `state/reserve.rs` `ReserveStatus`, the default `ReserveConfig`; `lending_operations.rs` config validation |
| What Obsolete refuses (`ReserveObsolete`, 6082) | `check_reserve_status` refuses Obsolete only, called from the checks of borrow, fixed-term rollover, `enqueue_to_withdraw`, deposit (collateral, liquidity, both), flash borrow, `refresh_obligation_farms_for_reserve` (the standalone instruction) and reward top-up | klend `lending_market/lending_checks.rs` |
| What Obsolete does not refuse | not in the checks of `repay_obligation_liquidity`, `withdraw_obligation_collateral_and_redeem_reserve_collateral`, `liquidate_obligation`, `refresh_reserve`, `refresh_obligation` | the same file; klend `handlers/` for those instructions |
| An obligation in an Obsolete reserve | `refresh_obligation` counts its deposits and borrows in Obsolete reserves; a borrow then fails `ObligationInObsoleteReserve` (6084); a withdraw fails the same way when the obligation has an Obsolete reserve and the reserve withdrawn FROM is Active | klend `lending_operations.rs` `refresh_obligation_deposits` / `_borrows`, `check_borrow_possible`, `withdraw_obligation_collateral` |
| What Hidden refuses | nothing: no instruction reads it | klend source (no use besides the enum and the default); klend-sdk 12.0.0 uses it only to filter listings |

So for this market: Obsolete or Hidden on either reserve leaves the keeper's repay and Kamino's liquidation running;
an Obsolete USDC reserve beside an Active ZEC reserve makes klend refuse every ZEC withdraw from an obligation that
borrows it — the keeper's sale and the owner's `withdraw` and `close_position` alike. Not read: whether the farm
refresh a `_v2` repay or withdraw runs inside klend (`refresh_farms!`, `utils/cpi_refresh_farms`) applies the
Obsolete check of the standalone instruction; with no farm on either reserve (Addendum 9) it does not arise today.

## Addendum 15 (2026-12-03) · CCTP V2 message expiry on Solana, and Circle's re-attestation (RT-20261126-29)

| Subject | What was read | Source |
|---|---|---|
| Where the expiry sits | `BurnMessageV2` `expirationBlock` at body offset 196 (32 bytes on the wire; Solana reads the low 8 as u64) | Circle `solana-cctp-contracts` `master` at **ec16e95** (`ec16e95d28ee47f7832df4203ae07b5981d146fc`, 2026-06-18), `programs/v2/token-messenger-minter-v2/src/token_messenger_v2/burn_message.rs`; `docs/VERIFIED-SOLANA-FACTS.md` Addendum 3 for the offsets |
| What Solana does with it | `handle_receive_finalized_message`: `require!(expiration_block == 0 \|\| expiration_block > Clock::get()?.slot, MessageExpired)` — the expiry is a **Solana slot**, and a message at or past it is refused | same commit, `…/instructions/handle_receive_finalized_message.rs`; `MessageExpired` is `#[msg("Message has expired")]` in `…/error.rs` |
| Who sets it | "An expiration block 24 hours in the future is encoded in the message before signing by attestation service, and is respected on the destination chain. If the burn expires, it must be re-signed." Which transfers get a non-zero one (Fast, Standard) is not stated | `developers.circle.com/cctp/technical-guide` (Message body table), read 2026-12-03 |
| Re-attestation | `POST /v2/reattest/{nonce}` on `iris-api.circle.com` (mainnet) / `iris-api-sandbox.circle.com`; path parameter `nonce`, no body; 200 `{ message, nonce }`, 400 / 404 `{ code, message }`; the published spec declares no security requirement. "As long as the burn transaction still exists on the source blockchain, you can call POST /v2/reattest/{nonce} at any time." | `developers.circle.com/api-reference/cctp/all/reattest-message` (OpenAPI block) and the technical guide's "Expired Fast Transfer burns", read 2026-12-03 |

Not verified: the nonce's textual form the endpoint takes for a V2 (bytes32) nonce — the spec's example is `'234'`; the
keeper sends the record's `0x`-hex nonce, and whatever Circle answers it only polls the attestation again (no message
is ever delivered unless its expiry is ahead of the slot). The technical guide's endpoint table lists `POST /v2/reattest`
without `{nonce}`; the OpenAPI spec is the more specific. Not run against Circle.

## Addendum 16 (2026-12-03) · klend's deleveraging liquidations and where their inputs sit (RT-20261126-39)

Read 2026-12-03 from klend at **c3258aa** (as Addendum 14) and klend-sdk 12.0.0's borsh layouts (`Obligation.layout`,
`Reserve.layout`, `ReserveConfig.layout()`, `ReserveLiquidity.layout()` `offsetOf`, the method of Addendum 2; each
offset below sits between neighbours Addendum 2 already pinned, and all read 0 on the 2026-09-12 capture).

| Subject | What was read | Source |
|---|---|---|
| When an obligation is liquidatable | `get_liquidation_params` tries, in order: `check_liquidate_obligation` (LTV over the unhealthy LTV — HF < 1), `check_individual_autodeleverage_obligation`, `check_market_wide_autodeleverage_obligation`, `check_reserve_debt_maturity_reached`, `check_borrow_reserve_debt_term_reached`; any one makes it liquidatable | klend `state/liquidation_operations.rs` |
| Individual auto-deleverage | needs the obligation marked (`autodeleverage_margin_call_started_timestamp` ≠ 0), the market's `autodeleverage_enabled` and `individual_autodeleverage_margin_call_period_secs` > 0, LTV above `autodeleverage_target_ltv_pct`, and the margin-call period elapsed; the mark is set by `mark_obligation_for_deleveraging` | same file; `lending_market/lending_operations.rs` `mark_obligation_for_deleveraging` |
| Market-wide auto-deleverage | the market's flag, and the collateral reserve's (or debt reserve's) `autodeleverage_enabled` with its deposit (borrow) limit crossed since `deposit_limit_crossed_timestamp` (`borrow_limit_crossed_timestamp`) longer than its `deleveraging_margin_call_period_secs` | same file |
| Debt maturity | the debt reserve's `debt_maturity_timestamp` reached and the market's mature-debt liquidation enabled | same file `check_reserve_debt_maturity_reached` |
| Obligation offsets | `borrowingDisabled` u8 **2,320**, `autodeleverageTargetLtvPct` u8 **2,321**, `numOfObsoleteBorrowReserves` u8 2,323, `autodeleverageMarginCallStartedTimestamp` u64 **2,336** | klend-sdk 12.0.0 `Obligation.layout` |
| Reserve offsets | `liquidity.depositLimitCrossedTimestamp` / `borrowLimitCrossedTimestamp` u64 **280 / 288**; `config.autodeleverageEnabled` u8 **5,502**; `config.debtMaturityTimestamp` / `debtTermSeconds` u64 **5,776 / 5,784** | klend-sdk 12.0.0 `ReserveLiquidity`, `ReserveConfig` |
| Debt term (read 2026-12-03, triage of RT-20261126-39) | `check_borrow_reserve_debt_term_reached` makes the obligation liquidatable once `timestamp ≥ last_borrowed_at_timestamp + debt_term_seconds` (`ObligationLiquidity::get_debt_term_end_timestamp`; none when the reserve's term is 0, and a borrow whose `last_borrowed_at_timestamp` is 0 is ignored, untracked), only when the market's `is_obligation_borrow_debt_term_liquidation_enabled()` | klend c3258aa `state/liquidation_operations.rs`, `state/obligation.rs` |
| Obligation borrow offset | `ObligationLiquidity.lastBorrowedAtTimestamp` u64 at the borrow slot **+ 80** (slots of 200 bytes from 1,208; `borrowedAmountSf` at + 88, as Addendum 2) | klend-sdk 12.0.0 `ObligationLiquidity.layout()` `offsetOf` |

Not read: the LendingMarket's `individualAutodeleverageMarginCallPeriodSecs`, mature-debt and debt-term liquidation flag offsets (the keeper's
snapshot reads no LendingMarket); `autodeleverageEnabled` at 123 is in Addendum 2 (0 at that read).


## Addendum 17 (2026-12-03) · Squads v4 VaultTransaction and the loader's Upgrade instruction (RT-20261126-18, triage bypass)

Read 2026-12-03 from the Squads v4 source at the commit of Addendum 13 (`Squads-Protocol/v4` `main`,
`3a39735d0c56249bf2ce4b16b3229d7be87ad55f`, `programs/squads_multisig_program/src/`) and from the loader-v3 interface
(`anza-xyz/solana-sdk` `master`, `916c242ffb0dd7318de6ff6b8996bf13aceb50ae`, `loader-v3-interface/src/instruction.rs`);
raw files fetched, read-only.

| Subject | What was read | Source |
|---|---|---|
| VaultTransaction PDA | `[SEED_PREFIX, multisig, SEED_TRANSACTION, transaction_index as u64 LE]`, `SEED_TRANSACTION` = `b"transaction"`, under the v4 program; a proposal's index is the multisig's `transaction_index + 1` at creation | `instructions/vault_transaction_create.rs`, `state/seeds.rs` |
| `VaultTransaction` account | Anchor discriminator (8) · `multisig` 32 · `creator` 32 · `index` u64 · `bump` u8 · `vault_index` u8 · `vault_bump` u8 · `ephemeral_signer_bumps` Vec<u8> · `message` | `state/vault_transaction.rs` |
| `VaultTransactionMessage` (as stored) | `num_signers` u8 · `num_writable_signers` u8 · `num_writable_non_signers` u8 · `account_keys` Vec<Pubkey> · `instructions` Vec<{ `program_id_index` u8, `account_indexes` Vec<u8>, `data` Vec<u8> }> · `address_table_lookups` Vec<{ `account_key` 32, `writable_indexes` Vec<u8>, `readonly_indexes` Vec<u8> }>; stored with Anchor/Borsh, so every Vec is a u32 LE length (the u8/u16 `SmallVec` lengths are the create instruction's input form only) | `state/vault_transaction.rs`, `utils/small_vec.rs` |
| Loader `Upgrade` | `UpgradeableLoaderInstruction` variant 3, serialized as the u32 LE tag `03 00 00 00` (`is_upgrade_instruction`: first byte 3); accounts in order: ProgramData (w), Program (w), Buffer (w), spill (w), Rent sysvar, Clock sysvar, authority (signer); ProgramData = PDA `[program id]` under the loader | `instruction.rs` `upgrade`, `is_upgrade_instruction`, `get_program_data_address` |

**Checked on chain** (mainnet-beta, 2026-12-03, `getSignaturesForAddress` on the v4 program, `getTransaction`,
`getAccountInfo`; no keys): three live VaultTransactions created by `vault_transaction_create` decoded with
`decodeVaultTransaction` (`solana/scripts/upgrade-check.mjs`), and in each the decoded `multisig` was the
instruction's multisig account and `squadsTransactionPda(multisig, index)` gave the account's own address —
`CNNksvQCfV1zAQLvjY5asrVTfFZJMckp9qy9xyKLTvhG` (multisig `GN9cm7ai…TeY27`, index 2, one address lookup table),
`BHkb2wxQ8W6AAjGsGusGdb2ucNhPF4fWFxooFSALHxCM` (multisig `CxhEXCG2…Cvr7`, index 136; its bytes at slot 476,985,502
are the decoder's fixture in `solana/test/upgrade-check.test.mjs`) and `CPoUECod2xE1uMUtrLvvAa4MyyryFFjUH82SA6Cr2HNf`
(multisig `AqREtNRo…6ULC`, index 15, four instructions). None of the three was a program upgrade.

**What it settles for the build.** `upgrade-check.mjs --proposal <multisig> <index>` reads the transaction a Squads
proposal will execute and refuses unless it is exactly one loader Upgrade of the expected program, authorised by the
vault, from a buffer the vault holds whose bytes are the reviewed build. Of the 23 instruction files at that commit, only
`vault_transaction_create` writes a VaultTransaction's message (`vault_transaction_execute` takes it, `transaction_accounts_close`
closes the account; `batch_add_transaction` writes a different account type), and a new proposal always takes the next
index, so the check before approving and the check before executing read the same message. A Squads *batch* at the same
index is a `Batch` account under the same seeds: its discriminator is not a VaultTransaction's, and the script refuses it.
