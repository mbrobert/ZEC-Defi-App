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

## 5 · Zcash address formats  [spec]

Read 2026-11-22 for `packages/shared/src/zcashAddress.ts`, which replaced a two-character prefix
guess (`zecAddressShape`, removed). Why it matters for both doors: the wallet that signs a bridge
transfer is an EVM or Solana wallet and never sees the Zcash address, so nothing else checks it.
Abbreviations: HRP = human-readable part (the text before the last `1` in a Bech32 string);
UA = unified address; TEX = transparent-source-only address.

Sources, all read on 2026-11-22: the protocol specification's TeX source
(`github.com/zcash/zips` `protocol/protocol.tex`, history entry 2026.9.1, commit `1c3631b`, §5.6
"Encodings of Addresses and Keys"); ZIP 173 (Final, `7b9e678`); ZIP 316 (`b50fbba`, 2026-11-04:
Revision 0 Active, Revision 1 Withdrawn, Revision 2 Draft); ZIP 320 (`99b1f53`, 2026-11-19); zcashd
`src/chainparams.cpp` (`8752db9`) and `src/base58.cpp`; librustzcash `components/zcash_address`
and `components/f4jumble` (`dc6e6a1`, 2026-11-20); BIP 173 and BIP 350. The PDF could not be
rendered on the Mac, so section numbers are from the TeX source.

| Kind | Encoding | Prefix / HRP (mainnet · testnet) | Payload | Source |
|---|---|---|---|---|
| Transparent P2PKH | Base58Check, checksum = first 4 bytes of SHA-256(SHA-256(payload)) | bytes `1C B8` (`t1…`) · `1D 25` (`tm…`) | 20-byte hash | spec §5.6 macros; `chainparams.cpp` |
| Transparent P2SH | Base58Check | `1C BD` (`t3…`) · `1C BA` (`t2…`) | 20-byte hash | same |
| Sprout | Base58Check | `16 9A` (`zc…`) · `16 B6` (`zt…`) | 64 bytes | `chainparams.cpp`; ZIP 211 bars new funds into Sprout |
| Sapling | **Bech32** (constant 1), no 90-character limit | `zs` · `ztestsapling` | 43 bytes (11-byte diversifier ‖ 32-byte pk_d); 78 / 88 characters | spec §5.6; ZIP 173 |
| Unified, Revision 0 | **Bech32m** (constant `0x2bc830a3`), no length limit, F4Jumble, 16-byte HRP padding | `u` · `utest` | items: typecode, length (canonical compactSize, ≤ `0x2000000`), bytes | ZIP 316 |
| Unified, Revision 2 (Draft) | as above | `zu` (no transparent items), `tu` · `zutest`, `tutest` | as above, plus expiry metadata `0xE0` (u32), `0xE1` (u64) | ZIP 316 |
| TEX | **Bech32m**; a Bech32-only checksum MUST be rejected | `tex` · `textest` | the 20-byte P2PKH hash; 42 / 46 characters | ZIP 320 |

ZIP 316 receiver typecodes: `0x00` P2PKH (20 bytes, no version prefix), `0x01` P2SH (20), `0x02`
Sapling (43), `0x03` Orchard (43). `0xC0`–`0xFC` are metadata, never receivers; `0xE0`–`0xFC` are
MUST-understand, refused in any Revision 0 address. A consumer MUST reject items out of ascending
order, a repeated typecode, both P2PKH and P2SH, an address of metadata only, trailing bytes, an
F4Jumble message outside 38 … 4,194,368 bytes, and padding that does not equal the HRP. A Revision 0
address MUST carry a shielded item. F4Jumble is four Feistel rounds of BLAKE2b with personalisations
`UA_F4Jumble_H` ‖ [i, 0, 0] and `UA_F4Jumble_G` ‖ [i] ‖ LE16(j).

**What the decoder checks against what:** the 60 Revision 0 and 60 Revision 2 UAs, the 15 TEX pairs
and the 8 F4Jumble pairs of `zcash/zcash-test-vectors` at `78321be` (2026-07-01), copied unmodified
into `packages/shared/test/fixtures/zcash/`, plus librustzcash's own transparent, Sapling, Sprout,
TEX and testnet strings. Every MUST-reject rule above has a constructed case in
`packages/shared/test/zcashAddress.test.ts`.

**What it does not check, stated rather than hidden:** a Sapling or Orchard receiver also carries a
curve point, and the spec says an address whose point does not decode, or is the identity, is
invalid. That needs Jubjub and Pallas arithmetic the decoder does not do, so for those kinds a
pass means "checksum and structure correct". It does not reach money: Door 1 refuses every
address that is not a mainnet t1 or t3 (§2 above). For t1 and t3 the decode is complete, because
the payload is a hash and any 20 bytes are well formed.

**What it settles for Door 1:** only a mainnet t1 or t3 address whose checksum is correct is
accepted (`checkZecExitDestination`), and `web/lib/exit.ts` refuses any other before a quote is
requested. ZIP 316 lets a sender that can pay only transparent addresses use a UA's transparent
receiver. Oilskin does not do that on the user's behalf, because it would make public a payment
the user may have meant for the shielded pool. Whether to offer it, with that consequence stated,
is the founder's decision.
