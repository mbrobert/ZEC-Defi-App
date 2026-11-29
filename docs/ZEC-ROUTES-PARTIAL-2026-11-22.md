# Verified ZEC routes — NEAR Intents, first pass (read 2026-11-22)

This is Step Z1 of `ZEC-FORMS-AND-DOORS-2026-09-15.md` §3.3 and stage 1 item 1 of `MASTER-PLAN.md`.
**It is incomplete.** The first pass read no live quote (§3); a second pass on 2026-11-23 read
fifteen (§6), which answers some of Step Z1 but not all of it (§6.4). Nothing here is typed from memory.

**Why this file is not named `VERIFIED-ZEC-ROUTES-…`.** That name is kept for the completed pass. The
yield service opens a lock only on a `VERIFIED-ZEC-ROUTES-<date>.md` that carries a readiness line,
one line for Door 1 (the exit) and another for the in-app entry (`zecRouteFactsPresent`,
`zecEntryFactsPresent`, `services/yield/src/server.ts`). The 2026-11-22 pass measured no fee, amount
or time. The 2026-11-23 pass (§6) read fees, a minimum and the service's own time estimate, and §6.4
lists what is still unanswered.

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

- **A live quote.** `POST /v0/quote` with `dry: true` answered "Internal server error" to every
  unauthenticated request at 15:35 and again at 21:38 UTC. The solver relay's `quote` method returned
  `null` for ZEC↔USDC, and the bridge's token endpoint returned 403.
  **Corrected 2026-11-23 (§6):** the service was not refusing unauthenticated quotes. These requests
  named the Solana ZEC *mint* as the recipient. With an ordinary Solana wallet as recipient the same
  request answers HTTP 201 with a full quote, and naming the mint still reproduces the error (§6.1).
- So, on 2026-11-22, no fee, output amount or time was measured. §6 has the measured rows.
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
5. ~~To finish this pass the founder needs a partner API key.~~ **Corrected 2026-11-23:** dry quotes
   need no key (§6). A partner key (`partners.near-intents.org`, sent as `X-API-Key`) is still what
   the documentation says removes the 0.25 % keyless fee (§2); whether that fee appears in a keyless
   quote is in §6.2. If the founder takes one, it is an environment variable the yield service reads,
   never typed into a session or committed (`CLAUDE.md` rule 2).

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

## 6 · Live dry quotes, read 2026-11-23  [api]

Fifteen requests to `https://1click.chaindefuser.com`, unauthenticated, paced three seconds apart,
between 20:21:55 and 20:22:41 UTC. The raw request and response of every one is in
`docs/research/near-intents-quotes-2026-11-23.json`. A dry quote (`dry: true`) creates no deposit
address and moves nothing. Every address in them is public: the service's own example wallets and
Zcash test-vector strings. The request and response shapes were checked against the service's own
specification, `GET /docs/v0/openapi.yaml` (version 0.1.10, SHA-256
`840bfbb2c651ea0ea0baf12b1741eca4cd9ee6d055f11c93ccad876d57ca28f2`, read 2026-11-23). That
specification marks `/v0/quote` and `/v0/status` with `X-API-Key` or JWT security. A keyless dry
quote still answered.

The token list (§1) was read again at 20:19 UTC: 233 tokens, the same two ZEC ids, reference price
802.99 USD.

### 6.1 Into Solana: native ZEC (t1) → Solana ZEC (the Kamino mint)

| Sent | Received | Minimum after 1 % slippage | `timeEstimate` | `withdrawFee` | `refundFee` |
|---|---|---|---|---|---|
| 0.1 ZEC | 0.09998745 | 0.09898757 | 452 s | 1,255 zatoshi | 32,000 zatoshi |
| 1 ZEC | 0.99998745 | 0.98998757 | 452 s | 1,255 | 32,000 |
| 10 ZEC | 9.99998745 | 9.89998757 | 452 s | 1,255 | 32,000 |
| 100 ZEC | 99.99998745 | 98.99998757 | 452 s | 1,255 | 32,000 |

- **The cost is flat, not a percentage**, across three orders of magnitude: received = sent − 1,255
  zatoshi (0.00001255 ZEC) in every row. A request at 20:20 UTC the same day quoted 1,247; the fee
  moves with time. The documentation's "0.1 % fee for … ZEC tokens withdrawn to the Solana network"
  (§2) does not appear in these quotes, and neither does the 0.25 % keyless fee.
- **The smallest amount:** 0.001 and 0.0001 ZEC were refused with HTTP 400 "Amount is too low for
  bridge, try at least 132000", that is 0.00132 ZEC. No largest amount was found up to 100 ZEC.
- **Refund address:** a t3 address is accepted like a t1. A Sapling `zs…` address is refused with
  HTTP 400 "refundTo is not valid". So **a refund on this route can only land at a transparent
  address**, which the deposit came from or which the user names.
- **Recipient = the Solana ZEC mint:** HTTP 400 "Internal server error", reproduced. That is the
  2026-11-22 failure (§3).
- `timeEstimate` is the service's own figure, in seconds after the deposit confirms. **It is not a
  measured delay.** Only a real transfer measures one.

### 6.2 Out to Zcash: → native ZEC at t1

| Sent | Received | `timeEstimate` | `withdrawFee` | `refundFee` | USD in → out, per the quote |
|---|---|---|---|---|---|
| 1 Solana ZEC | 0.99968 ZEC | 135 s | 32,000 zatoshi | 1,255 | 799.81 → 799.55 |
| 800 USDC on Base | 0.99666174 ZEC | 152 s | 32,000 zatoshi | 2,400 (0.0024 USDC) | 799.72 → 797.14 |
| 800 USDC on Solana | 0.99962554 ZEC | 135 s | 32,000 zatoshi | 195,145 (0.195 USDC) | 799.72 → 799.51 |

- **Out to Zcash costs 0.00032 ZEC per transfer** (the `withdrawFee`). From USDC on Base the quote's
  own USD figures differ by 0.32 %; from USDC on Solana, by 0.03 %. These are the service's numbers at
  20:22 UTC, not a rate.
- **A shielded recipient is refused**: a Sapling `zs…` address as `recipient` answered HTTP 400
  "recipient is not valid", from Solana ZEC and from Base USDC alike. This is the observation behind
  `ZEC_EXIT_TRANSPARENT_ONLY`, which until now rested on the documentation alone.

### 6.3 The shapes, as observed

- A dry quote answers **HTTP 201**, not 200. The body is `{ correlationId, timestamp, signature,
  quoteRequest, quote }`. `quoteRequest` echoes the request with the service's defaults filled in
  (`depositMode: "SIMPLE"`, `confidentiality: "public"`, `quoteWaitingTimeMs: 0`, `insured: false`,
  `appFees: []`) and the deadline normalised to milliseconds. `quote` carries `amountIn`,
  `amountInFormatted`, `amountInUsd`, `minAmountIn`, `amountOut`, `amountOutFormatted`,
  `amountOutUsd`, `minAmountOut`, `timeEstimate`, `withdrawFee` and `refundFee`. Amounts are strings
  in base units, and USD figures are strings.
- A refusal answers **HTTP 400** with `{ message, … }`. The message is a plain sentence (the three
  above), or "Internal server error" for the mint recipient.
- `GET /v0/status?depositAddress=<an address the service never issued>` answers **HTTP 404** with
  `{ message: "Deposit address … not found", error: "Not Found", statusCode: 404 }`.
- **A browser can ask directly.** A preflight (`OPTIONS /v0/quote` with an `Origin` header) answered
  HTTP 204 with `access-control-allow-origin: *` and `access-control-allow-headers: content-type`,
  and the status route carries the same header (read 20:48 UTC). At about 20:52 UTC a dry quote was asked
  from a real browser page (the bridge-in step on a local build): 1 ZEC → 0.99998737, fee 1,263
  zatoshi, and 0.001 ZEC refused with the same message as above.
- **Not observed:** the fields only a real quote returns (`depositAddress`, `depositMemo`,
  `deadline`, `timeWhenInactive`), and a status response for a real deposit. The specification
  defines them; the parts the code reads are extracted unmodified in
  `docs/research/near-intents-openapi-0.1.10-extract.json`. In its own words [spec]: the quote's
  `deadline` is the "time when the deposit address becomes inactive and funds may be lost";
  `timeWhenInactive` is when "the deposit address becomes cold, causing swap processing to take
  longer"; the request's `deadline` is "when the user refund begins if the swap isn't completed by
  then" and "must exceed the time required for the deposit transaction to be mined";
  `minAmountOut` is the "minimum output amount after slippage is applied"; and the `signature` "must
  be saved on the client side (along with the whole quote) in order to resolve any disputes or
  mistakes". No key to check that signature is published. Seeing them needs a non-dry quote, which issues a live deposit address. That is the
  founder's call, not a reading task.

### 6.4 Step Z1, question by question (`ZEC_EXIT_OPEN_QUESTIONS`)

| # | Question | State after this pass |
|---|---|---|
| 1 | Endpoints and shapes, observed | **Dry quote, refusal and status-miss shapes observed** (§6.3). The deposit-address fields are not observed. |
| 2 | Fee and slippage, both directions | **Read** (§6.1, §6.2) as the service quoted them at one time on one day. |
| 3 | The signer set | **Unread.** Nothing in these responses names it. |
| 4 | The withdrawal delay, measured | **Unmeasured.** Only `timeEstimate` (452 s in, 135–152 s out), the service's own figure. |
| 5 | Smallest and largest transfer | **Smallest measured: 0.00132 ZEC into Solana.** No largest found up to 100 ZEC. |
| 6 | Whether any step asks who you are | **A quote asks for nothing but addresses.** A real transfer, screening included (§2), is unmeasured. |
| 7 | An intent nobody fills | **Unread.** |
| 8 | Where a refund lands | **The quote sends it to `refundTo`, which must be a transparent Zcash address** for a Zcash deposit. Not observed on a real refund. |

So Step Z1 is not complete, and **this file carries neither readiness line**. Door 1 waits on its
eight questions; the in-app entry (built 2026-11-23, `web/components/ZecBridgeIn.tsx`) waits on its own
list, `ZEC_ENTRY_OPEN_QUESTIONS` in `packages/shared/src/nearIntents.ts`, which asks for a real
deposit followed to completion, the confirmations the bridge waits for, a refund, a late deposit, who
backs the Solana token, and what screening does to a held deposit. What is left needs either a real transfer (questions 4, 7 and 8,
and the deposit-address shape for question 1) or a source that names the signers (question 3).


## 7 · Out-direction quotes against an independent ZEC price, read 2026-11-29  [api] [chain]

For Next up 87(a) (D39: the bridge-out's price check uses Kamino's Scope ZEC price, with a band "as close to 0.1 % as
the data allows"). Raw data: `docs/research/near-intents-exit-vs-scope-2026-11-29.json` (60 dry quotes, 18:08:16Z to
18:13:18Z UTC). Ten rounds, 30 s apart. Each round:
- reads Scope's `OraclePrices` (index 430, the ZEC price Kamino lends against; VERIFIED-SOLANA-FACTS) at `confirmed`;
- then asks 1Click for dry quotes of 100, 800 and 5,000 USDC from Solana and from Base to the same t1. All 60 quotes
  answered 201.

Gap = (USDC in ÷ ZEC quoted) ÷ Scope's ZEC price − 1. A positive gap means the holder pays more per ZEC than Scope's
price.

| Origin, size | Gap with the stated withdraw fee (min / median / max) | Gap before the fee (min / median / max) |
|---|---|---|
| USDC on Solana, 100 | 0.59 % / 0.82 % / 0.98 % | 0.35 % / 0.58 % / 0.74 % |
| USDC on Solana, 800 | 0.38 % / 0.62 % / 0.80 % | 0.35 % / 0.59 % / 0.77 % |
| USDC on Solana, 5,000 | 0.39 % / 0.63 % / 0.81 % | 0.38 % / 0.63 % / 0.81 % |
| USDC on Base, 100 | 0.59 % / 0.84 % / 0.99 % | 0.35 % / 0.60 % / 0.75 % |
| USDC on Base, 800 | 0.38 % / 0.64 % / 0.82 % | 0.35 % / 0.61 % / 0.79 % |
| USDC on Base, 5,000 | 0.42 % / 0.64 % / 0.81 % | 0.42 % / 0.64 % / 0.80 % |

What the table shows:
- Every honest quote was worse than Scope's price, by 0.35 % to 0.81 % before the fee. That is the bridge's spread, not
  a fee it states.
- The fee was 32,000 zatoshi on every quote. On 100 USDC it adds about 0.24 percentage points.
- Over the five minutes Scope's ZEC price moved between $744.92 and $746.59, and was read 7 s old in the trial round.
- A 0.1 % band would have refused all 60.
- This is one five-minute sample in one market state. A calmer or a busier market may differ.
