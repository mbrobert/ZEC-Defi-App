# Verified ZEC routes — NEAR Intents, first pass (read 2026-11-22)

This is Step Z1 of `ZEC-FORMS-AND-DOORS-2026-09-15.md` §3.3 and stage 1 item 1 of `MASTER-PLAN.md`.
**It is incomplete: no live quote could be read** (§3). Nothing here is typed from memory.

**Why this file is not named `VERIFIED-ZEC-ROUTES-…`.** The yield service opens the first lock on the
ZEC exit as soon as any file with that name exists (`zecRouteFactsPresent`, `services/yield/src/server.ts`).
This pass measured no fee, amount or time, so it must not open that lock. When the quotes in §3 are
measured, the completed file takes the `VERIFIED-ZEC-ROUTES-<date>.md` name.

Abbreviations: ZEC = Zcash's native coin; cbZEC = Coinbase's wrapped ZEC on Base; USDC = the
US-dollar token; API = application programming interface; MPC = multi-party computation (a key held
in shares by several operators); KYB = know-your-business checks; bps = basis points (1 bps = 0.01 %).

How each row was read:
- **[api]** — a direct, unauthenticated HTTPS read of NEAR Intents' own service, 2026-11-22.
- **[doc]** — NEAR Intents' documentation at `docs.near-intents.org`, read 2026-11-22 by a fetch
  agent that returned the page for each claim. A documentation claim is the publisher's statement,
  not a measurement.

## 1 · Which forms of ZEC the service lists  [api]

`GET https://1click.chaindefuser.com/v0/tokens` returned 232 tokens at 15:33 UTC. Those with symbol ZEC:

| Chain | Asset id | Decimals |
|---|---|---|
| Zcash (native) | `nep141:zec.omft.near` | 8 |
| Solana | `1cs_v1:sol:spl:A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS` | 8 |
| NEAR | `1cs_v1:near:nep141:zec.omft.near` | 8 |
| Starknet | `1cs_v1:starknet:erc20:0x05ce53b9…7841` | 8 |
| Aptos | `1cs_v1:aptos:aptos-fa:0x261c85bc…9879` | 8 |

- The Solana entry is the **same mint Kamino's ZCASH market accepts** (`VERIFIED-SOLANA-FACTS.md` §1).
- **cbZEC on Base is not listed, and no ZEC token on Ethereum mainnet is listed.** Through this
  service a native-ZEC holder can reach the Solana lane without selling. Reaching Base means either
  swapping ZEC for USDC (a sale of the ZEC) or obtaining cbZEC from Coinbase, outside this service.
- The list carried a reference price of 794.84 USD per ZEC, stamped 15:33:31 UTC.

## 2 · What the documentation states  [doc]

| Subject | Statement | Page |
|---|---|---|
| Zcash addresses | "Transparent - t1 or t3 prefix"; status "Partially supported - Transparent addresses only". Shielded and unified addresses are not mentioned | `/resources/chain-support` |
| Minimum size | Swap-limits table: "Zcash: None". A bridge-level minimum may still apply | `/resources/swap-limits` |
| Protocol fee | 0.0001 % per transaction, collected on chain | `/resources/fees` |
| Fee without an API key | An additional 0.25 % (25 bps) on every quote | `/resources/fees`, 1Click authentication page |
| Fee with an API key | 20 bps; 1 bps on USDC/USDT/DAI pairs and same-asset multichain routes. With an integrator fee set, split 50/50 with a 20 bps (or 1 bps) minimum to the service | `/resources/fees` |
| Withdrawal fee | "0.1% fee for NEAR, ZEC, and STRK tokens withdrawn to the Solana network" | `/resources/fees` |
| Integrator fee | `appFees`: recipient and bps, taken from the input token, at most 500 bps combined | 1Click fee-config page |
| API key | A partner token from `partners.near-intents.org`, sent as `X-API-Key`. The terms reserve KYB checks on developers | 1Click authentication page; terms §2.7 |
| How a swap runs | A quote returns a deposit address; the user sends the coin there; status moves `PENDING_DEPOSIT` → `KNOWN_DEPOSIT_TX` → `PROCESSING` → `SUCCESS`, or to `INCOMPLETE_DEPOSIT`, `REFUNDED`, `FAILED` | 1Click quickstart; status endpoint page |
| Time | `timeEstimate` is seconds after the deposit confirms. Going-live page: "Allow up to 15 minutes for cross-chain processing" | quote endpoint page; going-live page |
| Deadline | Quote `deadline`: "Time when the deposit address becomes inactive and funds may be lost" | quote endpoint page |
| Refund | A deposit short of the quoted amount "is refunded by deadline" to `refundTo`; an excess is refunded after the swap. **How long a refund takes is not stated** | quote endpoint page |
| Who holds the coin | "NEAR Intents holds Bitcoin and Zcash through Omni Bridge"; each deposit has its own derived address, no pooled vault. "MPC Network node operators jointly hold the bridge key." **The operators are not named and no threshold is given** | withdrawals-to-exchanges page; Omni Bridge pages |
| Conflict in the docs | The bridging overview lists Zcash under a different bridge ("POA Bridge"). Which one mints the Solana ZEC token is not stated | `/integration/bridging/overview` |
| Screening | "Every deposit is checked" against named screening providers before it is credited; funds that fail are "held apart" | withdrawals-to-exchanges page; risk-and-compliance page |
| Identity | No end-user identity check is stated. The terms bar "Restricted Persons" and "Restricted Jurisdictions"; no country list was found (the terms were only partly read) | terms of service |
| Originating wallet | Terms §4.1(h): every transaction must carry the originating end user's own unmasked wallet address; proxies and intermediary wallets are barred | terms of service |
| Audits | "audited by independent security firms"; firms and dates are not on the page | security page |

## 3 · What could not be read

- **A live quote.** `POST /v0/quote` with `dry: true` answered HTTP 500 "Internal server error" to
  every unauthenticated request at 15:35 and again at 21:38 UTC — including the documentation's own
  example pair. The same host answered the token list and a status lookup normally, so the service
  was up. Whether quotes now need a key, or the endpoint was failing, is not established. The solver
  relay's `quote` method returned `null` for ZEC↔USDC, and the bridge's token endpoint returned 403.
- So: **no fee, output amount or time has been measured** for native ZEC → Solana ZEC, the reverse,
  or USDC → native ZEC. The fees in §2 are the publisher's statements.
- Confirmations required on Zcash, who pays network fees, the time a refund takes, the MPC
  operators, and how the Solana ZEC mint is minted.

## 4 · What this settles for the product, and what it does not

1. **The in-app route (D16) is consistent with the service's terms** as read: the user sends from
   their own wallet to a per-quote deposit address. A design in which Oilskin relayed the coin would
   conflict with terms §4.1(h).
2. **Only transparent Zcash addresses are supported.** A holder of shielded ZEC must move it to a
   transparent address first, and re-shield after an exit. The copy must say so before the button.
3. **The route to Base without selling does not exist here.** `zecRoutes.ts` must not present
   native ZEC → cbZEC as a NEAR Intents route.
4. **Deposits are screened and can be held.** That is a disclosure the route needs.
5. **To finish this pass the founder needs a partner API key** (`partners.near-intents.org`), set as
   an environment variable the yield service reads. `CLAUDE.md` rule 2: the key is never typed into
   a session or committed. With it, the dry-run quotes in §3 can be re-run and the measured rows added.
