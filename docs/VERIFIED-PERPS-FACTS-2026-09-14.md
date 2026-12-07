# Verified perps facts — read 2026-09-13/14, nothing typed from memory

Written because the founder asked on 2026-09-14 for perpetuals in beta. CLAUDE.md rule 3: every address,
parameter and rate below was read from the venue's own API or from chain, with the timestamp of the read.
Nothing here is taken from the 2026-09 research documents, which were written from one aggregator on one day
and are superseded by this file wherever they disagree.

Abbreviations: perp = perpetual future; OI = open interest; funding = the periodic payment between longs and
shorts that holds a perp near spot; CCTP = Circle's Cross-Chain Transfer Protocol; RPC = remote procedure
call; APR = annual percentage rate.

**The product this is for** (`BASE-PIVOT-2026-09.md` item 9, the only prior specification): *delta-neutral
"earn funding on your ZEC"* — the user keeps their ZEC and shorts a ZEC perp against it, so the price
exposure nets to about zero and the return is the funding the shorts are paid. It is **not** leverage and
must never be sold as "yield"; the short leg can be liquidated.

---

## 1 · There is no ZEC perp on Base

| Venue | Status | Read |
|---|---|---|
| **Avantis** (the live Base perps venue) | Crypto markets are **BTC 500× · ETH 500× · SOL 500× · XRP 75× · HYPE 75×**. **No ZEC.** The page says "more markets are added as vault capacity and hedging depth allow" | `docs.avantisfi.com/trading/upside-perps/assets-leverage.md`, 2026-09-13 |
| **Synthetix** | **Shut down on Base 2025-07-07**; the 2026 roadmap is Ethereum mainnet only | `docs/research/CAPITAL-AND-VENUES-2026-09.md` §4.5 |

**So the delta-neutral ZEC trade cannot be done on Base at all today.** This is the single fact that decides
the shape of the work: perps is not an extension of the Base module.

## 2 · Hyperliquid has a ZEC perp, and it is deep

`POST https://api.hyperliquid.xyz/info {"type":"meta"}` — 234 perps in the universe, read
**2026-09-13T23:52:20Z**:

```json
{"name": "ZEC", "szDecimals": 2, "maxLeverage": 10, "marginTableId": 52}
```

`{"type":"metaAndAssetCtxs"}` at the same moment:

| | Value |
|---|---|
| Mark price | **1,063.80** |
| Oracle price | 1,064.0805 |
| Open interest | **447,372.32 ZEC** ≈ **$476 M** at the mark |
| 24-hour notional volume | **$283,765,042** |
| Funding, 1 hour | 0.0000125 → **+10.95 %/yr paid by longs to shorts** |
| Premium | −0.00016963 |

Hyperliquid is the **only non-custodial venue found with a ZEC perp**. Every other venue carrying one —
Binance, OKX, Bybit, Kraken, Coinbase futures — is custodial and requires the user to give up their coins,
which is the opposite of this product.

## 3 · The funding, measured over 31 days rather than quoted from one day

`{"type":"fundingHistory","coin":"ZEC"}`, hourly samples. Two windows because the endpoint returns at most
500 samples per call. **Positive funding means shorts are PAID.**

| Window | Samples | Mean (annualised) | Median | Min | Max | Hours negative | Realised carry |
|---|---|---|---|---|---|---|---|
| 2026-08-15 00:00Z → 2026-09-04 19:00Z (20.8 d) | 500 | **+22.16 %** | +10.95 % | −30.18 % | +240.94 % | 15 / 500 = **3.0 %** | 1.273 % over the window ≈ **+22.35 %/yr** at that pace |
| 2026-09-04 00:00Z → 2026-09-13 23:00Z (10.0 d) | 240 | **+10.63 %** | +10.95 % | −64.47 % | +54.31 % | 12 / 240 = **5.0 %** | 0.292 % over the window ≈ **+10.69 %/yr** at that pace |

Sub-periods of the first window, annualised means: +23.95 % (n=163), +29.57 % (n=168), +13.08 % (n=169).

**What this says, and what it does not.** Over 31 days funding was positive to shorts in about **96 % of
hours**, and the realised carry ran between **+10.7 % and +22.4 % annualised**. That is a real return and it
is better than the ~11 % the 2026-09 research estimated from one aggregator on one day. **It is also 31 days
of a young, volatile market**: the extremes (−64 % and +241 % annualised) are large, funding flips negative
several percent of the time, and nothing here forecasts the next 31 days. This must be shown as a measured
history with its variance, never as a rate — and never as "yield" (`web/lib/copy.ts` BANNED_WORDS).

## 4 · A contract can hold the position itself — chain-verified

The thing that decides whether this can keep Oilskin's "you own your account" promise.

| | Value |
|---|---|
| HyperEVM chain id | **999** (read `eth_chainId` at `https://rpc.hyperliquid.xyz/evm`, block 45,908,920, 2026-09-14) |
| **CoreWriter** | `0x3333333333333333333333333333333333333333` — **544 bytes of code on chain**, not an empty address |
| Its function | `sendRawAction(bytes)` → selector **`0x17938e13`**, and `0x17938e13` is the selector in the deployed contract's own dispatch table (`cast code` head: `…610029575f3560e01c806317938e13…`) |
| Limit order | action id 1; asset, price, size, time-in-force |
| Cost | ~25,000 gas burned to emit the action log; ~47,000 gas typical |
| Delay | order actions from CoreWriter are **delayed a few seconds** on chain, so a contract cannot beat the L1 mempool |
| **Position ownership** | **the position belongs to the calling contract's own address on HyperCore** |

That last row is the important one: a per-user account contract on HyperEVM would own its own perp position,
exactly as `OilskinAccount` owns its Aave position on Base and the Solana PDA owns its Kamino obligation.
**The pattern generalises; it does not have to be fought.**

### The read precompiles, verified against the API at the same moment

Probed at `https://rpc.hyperliquid.xyz/evm`, **2026-09-14T22:53:44Z**. The **ZEC perp asset index is 214**
(its position in the `meta` universe of 234 perps — the index *is* the asset id a limit order takes).

| Precompile | Signature that answers | ZEC (index 214) raw | Decoded | The API at the same second |
|---|---|---|---|---|
| `0x…0806` | `(uint32 perp)` | 11,691,000 | **1,169.1000** | `markPx` **1169.1** ✔ |
| `0x…0807` | `(uint32 perp)` | 11,692,826 | **1,169.2826** | `oraclePx` **1169.2826** ✔ |
| `0x…0800` | `position(address, uint16 perp)` | six words of zero for an address with no position | — | shape confirmed; it does not revert |
| `0x…0801` | `spotBalance(address, uint64 token)` | three words | — | shape confirmed |
| `0x…0803` | `withdrawable(address)` | one word | — | shape confirmed |

**Price scaling: `10^(6 − szDecimals)`**, so 10^4 for ZEC — confirmed by the two exact matches above, not
assumed. `0x…0802` reverts `PrecompileError` on the input shapes tried; its signature is not yet known.

### The limit-order action, from the documentation (NOT yet byte-verified)

Version byte `0x01`, then the action id as three big-endian bytes `0x000001`, then
`abi.encode(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, uint8 encodedTif,
uint128 cloid)` — `limitPx` and `sz` scaled by 10^8, `encodedTif` 1 = Alo / 2 = Gtc / 3 = Ioc, `cloid` 0 for
none. **This is the one load-bearing fact still taken from a document rather than from chain**, and the two
scalings disagree in a way worth noticing: the *prices the precompiles return* are scaled by 10^4 for ZEC,
while the *price a limit order carries* is documented as 10^8. Do not write an order encoder until that has
been proven against a real order on testnet.

**Still to verify before code depends on it:** the `position` struct's field order and types (six words read,
none decoded — needs Hyperliquid's own `L1Read.sol`), the margin table behind `marginTableId: 52`, and the
limit-order bytes above. `0x2222…2222` also carries code, consistent with the documented precompile range,
but nothing was decoded from it.

### One number that is not a fact but is a warning

Between the two reads in this file — **2026-09-13T23:52Z at $1,063.80** and **2026-09-14T22:53Z at
$1,169.10** — ZEC moved **+9.9 % in 23 hours**. That is the move the short leg of a delta-neutral position
has to survive on 10× maximum leverage, and it is why the liquidation distance of the short, not the funding,
is the thing the keeper will have to watch.

## 5 · Getting USDC there is the rail we already built

Hyperliquid documents USDC deposits from **Arbitrum, Ethereum, Base and Polygon**, and transfers from other
chains **via CCTP** — the same Circle protocol the cross-chain loop already uses in both directions
(`VERIFIED-SOLANA-FACTS.md` Addenda 1, 3 and 4; `agent/src/solana/` and `StrategyRouter.closeLpAndBurn`).

**Not yet verified:** the Hyperliquid deposit address and its CCTP domain id, whether a deposit credits a
contract address the same way it credits an externally owned account, and the minimum deposit. Each must be
read before code depends on it.

## 6 · Addendum (2026-09-25 22:16–22:18 UTC) · the margin table decoded, twelve more days of funding, the venue's own margining rules, and CCTP's HyperEVM domain

Read for the D1 design (`docs/PERPS-DESIGN-2026-09-25.md`), the same way as §2–§4: the venue's own API,
unauthenticated, and the venue's own documentation quoted verbatim where a rule is taken from a page. The raw
bodies for ZEC are in `docs/research/hyperliquid-zec-2026-09-25.json`.

### The API, `POST https://api.hyperliquid.xyz/info`

| Read | Value | Time |
|---|---|---|
| `meta` — ZEC | index **214** of 234, `{"szDecimals": 2, "name": "ZEC", "maxLeverage": 10, "marginTableId": 52}` — unchanged since 2026-09-13 | 22:16:56Z |
| `meta.marginTables[52]` | **`{"description": "tiered 10x (2)", "marginTiers": [{"lowerBound": "0.0", "maxLeverage": 10}, {"lowerBound": "20000000.0", "maxLeverage": 5}]}`** — §4's "margin table behind marginTableId: 52", now read rather than assumed: 10× up to $20 M notional, 5× above | 22:16:56Z |
| `meta.collateralToken` | **0** (USDC) | 22:16:56Z |
| `metaAndAssetCtxs` — ZEC | mark **1,533.30**, oracle **1,532.79**, mid 1,533.35, previous-day price 1,537.70, open interest **504,883.46 ZEC ≈ $774 M** at the mark, 24-hour notional volume **$551,357,900**, funding **0.0000125/h = +10.95 %/yr** to shorts, premium 0.00033 | 22:17:36Z |
| `fundingHistory`, ZEC, from 2026-09-13T23:00Z | **288 hourly samples to 2026-09-25T22:00Z (12.0 d)**: mean **+13.55 %/yr**, median +10.95 %, min **−24.02 %**, max **+147.24 %**, negative in **12 / 288 = 4.2 %** of hours, realised 0.446 % over the window ≈ +13.55 %/yr | 22:17:37Z |

**ZEC moved from $1,063.80 (2026-09-13T23:52Z) to $1,533.30 — +44.1 % in twelve days.** On a short with
$0.50 of margin per dollar of notional that is the whole distance to liquidation (design §4).

### The rules, quoted from Hyperliquid's documentation (`hyperliquid.gitbook.io/hyperliquid-docs`, read 2026-09-25)

- **Margining** (`/trading/margining`): *"The margin required to open a position is position_size × mark_price /
  leverage."* *"The maintenance margin is currently set to half of the initial margin at max leverage."* *"Cross
  margin is the default, which allows for maximal capital efficiency by sharing collateral between all other
  cross margin positions."* *"Isolated margin is also supported, which allows an asset's collateral to be
  constrained to that asset."* *"The leverage of an existing position can be increased without closing the
  position."* *"Unrealized pnl for cross margin positions will automatically be available as initial margin for
  new positions, while isolated positions will apply unrealized pnl as additional margin for the open position."*
  *"Unrealized pnl can be withdrawn from isolated positions or cross account, but only if the remaining margin is
  at least 10% of the total notional position value of all open positions."*
- **Margin tiers** (`/trading/margin-tiers`): *"maintenance_margin = notional_position_value ×
  maintenance_margin_rate − maintenance_deduction"*; *"maintenance_margin_rate(tier = n) = (Initial Margin Rate at
  Maximum leverage at tier n) / 2"*; *"maintenance_deduction(tier = 0) = 0"*, and for tier n the previous
  deduction plus *"notional_position_lower_bound(tier = n) × (maintenance_margin_rate(tier = n) −
  maintenance_margin_rate(tier = n − 1))"* — so ZEC's rate is **5 % under $20 M notional, 10 % above**, continuous.
- **Liquidations** (`/trading/liquidations`): *"A liquidation event occurs when a trader's positions move against
  them to the point where the account equity falls below the maintenance margin."* *"When the account equity drops
  below maintenance margin, the positions are first attempted to be entirely closed by sending market orders to
  the book."* *"If the account equity drops below 2/3 of the maintenance margin without successful liquidation
  through the book, a backstop liquidation happens through the liquidator vault."* *"During backstop liquidation,
  the maintenance margin is not returned to the user."* *"Liquidations use the mark price, which combines external
  CEX prices with Hyperliquid's book state."* *"For liquidatable positions larger than 100k USDC (10k USDC on
  testnet for easier testing), only 20% of the position will be sent as a market liquidation order to the book."*
  **`liq_price = price − side × margin_available / position_size / (1 − l × side)`**, *"side = 1 for long and −1
  for short"*, *"margin_available (cross) = account_value − maintenance_margin_required"*, *"margin_available
  (isolated) = isolated_margin − maintenance_margin_required"*, *"l = 1 / MAINTENANCE_LEVERAGE"*.
- **Funding** (`/trading/funding`): *"The funding rate on Hyperliquid is paid every hour"*, on
  *"position_size × oracle_price × funding_rate"*; *"Funding Rate (F) = Average Premium Index (P) + clamp
  (interest rate − Premium Index (P), −0.0005, 0.0005)"*, the interest rate *"predetermined at 0.01% every 8
  hours"*; *"Funding on Hyperliquid is capped at 4%/hour"*; *"The funding rate is added or subtracted from the
  balance of contract holders at the funding interval."*
- **CoreWriter** (`/for-developers/hyperevm/interacting-with-hypercore`): encoding *"Byte 1: Encoding version"*
  (version 1), *"Bytes 2-4: Action ID"* big-endian; limit order **id 1** `(asset, isBuy, limitPx, sz, reduceOnly,
  encodedTif, cloid)` as `(uint32, bool, uint64, uint64, bool, uint8, uint128)` with *"limitPx and sz should be
  sent as 10^8 × the human readable value"*; *"Order actions and vault transfers sent from CoreWriter are delayed
  onchain for a few seconds."* The action table, as the page lists it: 1 limit order · 2 vault transfer · 3 token
  delegate · 4 staking deposit · 5 staking withdraw · 6 spot send · **7 USD class transfer `(ntl, toPerp)` as
  `(uint64, bool)`** · 8 finalize EVM contract · 9 add API wallet · 10 cancel by oid · 11 cancel by cloid · 12
  approve builder fee · **13 send asset `(destination, subAccount, source_dex, destination_dex, token, wei)`** ·
  15 borrow/lend operation · 16 set abstraction · 17 outcome operation. **No action sets leverage or moves
  isolated margin.** *"The precompile addresses start at 0x0000000000000000000000000000000000000800."*
- **Transfers** (`/for-developers/hyperevm/hypercore-less-than-greater-than-hyperevm-transfers`): *"Transferring
  tokens from HyperEVM to HyperCore can be done using an ERC20 transfer with the corresponding system address as
  the destination."* *"The tokens are credited to the Core based on the emitted Transfer from the linked contract."*
  *"Transferring tokens from HyperCore to HyperEVM can be done using a sendAsset action (or via the frontend) with
  the corresponding system address as the destination."*
- **Deposits** (`/onboarding/how-to-start-trading`): *"You can send USDC on Arbitrum/Ethereum/Base/Polygon to the
  deposit address shown"*; *"You can also transfer USDC from other chains via CCTP."*
- **Circle** (`developers.circle.com/cctp/cctp-supported-blockchains`, read 2026-09-25): **HyperEVM is CCTP V2
  domain 19** — Standard Transfer supported, **Fast Transfer "N/A"**, upfront fees and the forwarding service
  supported. **The fee endpoint, read 22:31:40 UTC, says what "N/A" means:** `GET https://iris-api.circle.com/v2/burn/USDC/fees/6/19`
  → `[{"finalityThreshold":1000,"minimumFee":1.3},{"finalityThreshold":2000,"minimumFee":0}]` — **Fast is offered
  INTO HyperEVM at 1.3 bp**, the Base → Solana schedule; `GET …/fees/19/6` →
  `[{"finalityThreshold":1000,"minimumFee":0},{"finalityThreshold":2000,"minimumFee":0}]` — **out of HyperEVM both
  thresholds are priced at 0**, consistent with a source chain on which Fast is not available (a first draft of the
  design read "N/A" as both directions; a parallel session's read of the same endpoint caught it). (The full domain list read that day: 0 Ethereum · 1 Avalanche · 2 OP · 3 Arbitrum · 5 Solana · 6
  Base · 7 Polygon · 9 Aptos · 10 Unichain · 11 Linea · 12 Codex · 13 Sonic · 14 World Chain · 15 Monad · 16 Sei
  · 17 BNB · 18 XDC · **19 HyperEVM** · 21 Ink · 22 Plume · 25 Starknet · 26 Arc · 27 Stellar · 28 EDGE · 29
  Injective · 30 Morph · 31 Pharos · 32 Cronos · 33 Plasma · 37 X Layer.)

### From secondary sources only — NOT the venue's own file

The `position` precompile's struct, **`int64 szi; uint64 entryNtl; int64 isolatedRawUsd; uint32 leverage; bool
isIsolated`**, is quoted by two developer guides (Chainstack, Ambit Labs) from Hyperliquid's `L1Read.sol`, which
the docs attach as a file this read could not open. Six words were read from `0x…0800` on 2026-09-14 and none
decoded. It stays **[secondary]** until a real position is decoded on testnet.

### Still not verified (the D0b gate, `PERPS-DESIGN-2026-09-25.md` §2)

The limit-order bytes on testnet; the `position` struct from the primary file or a live decode; whether a
contract address is credited on HyperCore by the system-address transfer; USDC's HyperEVM contract and system
address; the leverage a fresh contract account carries at its first order; Circle's CCTP V2 contracts on
HyperEVM and the 6→19 / 19→6 fees; what a backstop liquidation leaves; a test that action 7 and action 13 do
what the table says from a contract.

## 7 · Addendum (2026-09-25 22:29–22:41 UTC) · HyperEVM read by `eth_call`: the `position` struct decoded against a live position, USDC's two contracts and the adapter between them, Circle's CCTP V2 on chain 999, and the venue's liquidation rule against its own numbers

Read for D2 (`docs/PERPS-DESIGN-2026-09-25.md`), read-only: `cast call`, `cast code`, `cast storage`, `cast logs`,
`cast tx` / `cast receipt` at `https://rpc.hyperliquid.xyz/evm` (chain 999, blocks 46,887,589 → 46,888,179), the
venue's `info` API at the same moments, Circle's fee API and USDC address page, two function selectors named by
openchain. No transaction was constructed or signed. Raw bodies, word by word: `docs/research/hyperevm-reads-2026-09-25.json`.
The code carries them in `packages/shared/src/perps.ts` (`HYPERLIQUID`, `HYPERCORE_PRECOMPILES`) and
`contracts/src/interfaces/IHyperCore.sol`; `packages/shared/test/perps.test.ts` pins every decode to the raw bytes
beside the API's number.

### 7.1 The `position` struct, decoded from chain against the API at the same second — D0b item 2 CLOSED

A trader found through `recentTrades` (`0x7717a7a245d9f950e586822b8c9b46863ed7bd7e`), read by `0x…0800` with
`abi.encode(user, uint16 214)` at EVM block **46,887,687** (22:31:19.99Z) and by `clearinghouseState` at 22:31:19.32Z:

| Word | Raw | Decoded | The API |
|---|---|---|---|
| 0 | `0xff…ebc8` | **szi −5,176** (int64, 10^szDecimals) = −51.76 ZEC | `"szi": "-51.76"` ✔ — negative for a short |
| 1 | `0x…128020c765` | **entryNtl 79,459,043,173** (uint64, 10^6 USDC) = 79,459.04 | `entryPx` 1535.1438 × 51.76 = 79,459.04 ✔ |
| 2 | 0 | isolatedRawUsd 0 | cross ✔ |
| 3 | `0x…0a` | leverage **10** | `"leverage": {"type": "cross", "value": 10}` ✔ |
| 4 | 0 | isIsolated false | ✔ |

**`(int64 szi, uint64 entryNtl, int64 isolatedRawUsd, uint32 leverage, bool isIsolated)` is a chain fact**, no longer
[secondary]. Five words, not six: the 2026-09-14 "six words of zero" was an address with no position.

### 7.2 Four more precompiles answer, and the two known ones re-read (new)

| Precompile | Input | Raw (same user, same block) | Decoded | The API |
|---|---|---|---|---|
| `0x…0801` spotBalance | `(user, uint64 0)` | (154,956,382, 0, 0) | **10^8 (`weiDecimals`)**: 1.54956382 USDC | `spotClearinghouseState` USDC `total` "1.54956382" ✔ |
| `0x…0803` withdrawable | `(user)` | 1,510,976,428,420 | **10^6**: 1,510,976.43 | 1,509,018.63 two seconds earlier on a $31 M book |
| `0x…080f` accountMarginSummary | `(uint32 0, user)` | (8,326,374,359,126; 6,611,248,254,435; 31,173,438,173,085; 26,393,270,272,055) | **`(int64 accountValue, uint64 marginUsed, uint64 ntlPos, int64 rawUsd)`, 10^6** | `crossMarginSummary` (8,325,817.57; 6,611,180.02; 31,173,296.86; 26,392,911.07) — each within 0.01 % (an account with cross positions only, where the two summaries are equal: it is the ALL-positions `marginSummary`, §7.2a) |
| `0x…080f` for HLP `0xdfc2…d303` | `(0, HLP)` | marginUsed 477,867,397; ntlPos 0 | 477.867397 | `marginSummary.totalMarginUsed` "477.867397" ✔ — the dex-0 summary; `marginUsed` is INITIAL margin |
| `0x…080a` perpAssetInfo | `(uint32 214)` | dynamic tuple | **("ZEC", marginTableId 52, szDecimals 2, maxLeverage 10, onlyIsolated false)** | `meta` ✔ |
| `0x…080c` tokenInfo | `(uint32 0)` | dynamic tuple | **("USDC", spots [], 0, deployer 0x0, evmContract `0x6b9e…0a24`, szDecimals 8, weiDecimals 8, evmExtraWeiDecimals −2)** | `spotMeta.tokens[0]` ✔ |
| `0x…0809` l1BlockNumber | `()` | 1,161,147,635 | HyperCore's block at EVM block 46,887,665 | — |
| `0x…0810` coreUserExists | `(address)` | HLP **1**; CoreWriter `0x3333…` **1**; the CCTP messenger contract **0** | a contract that has never touched HyperCore does not exist there | — |
| `0x…0806` / `0x…0807` | `(uint32 214)` | 15,393,742 / 15,387,700 at 22:31:15Z; 15,389,417 at 22:31:19Z | 10^4 (facts §4) | `markPx` 1538.8 a second apart |

So the keeper's account value comes from one read (`accountMarginSummary`), the venue's parameters from another
(`perpAssetInfo`), and neither needs the API.

### 7.2a `accountMarginSummary` counts isolated positions — it is `marginSummary`, not `crossMarginSummary` (read 2026-12-03)

The row above compared against `crossMarginSummary` on an account holding cross positions only, where the API's two
summaries are equal, so it could not tell them apart. Re-read (Next up 154) on accounts holding ISOLATED positions,
found through `recentTrades` → `clearinghouseState`: `cast call 0x…080F (uint32 0, user)` on
`https://rpc.hyperliquid.xyz/evm`, each beside a `clearinghouseState` fetched within a second.

| User | Positions | HyperEVM block | Precompile (accountValue; marginUsed; ntlPos; rawUsd), 10^6 | API `marginSummary` | API `crossMarginSummary` |
|---|---|---|---|---|---|
| `0x6647d4ac6299d2575ddf13a2059f77c604393509` | 1 isolated | 52,954,009 (00:09:41Z) | 9,473.596419; 2,626.638087; 16,191.7202; −6,718.123781 | identical, all four | 6,846.958332; 0; **0**; 6,846.958332 |
| `0xd80adf681abe30a3d644db1daae9abaa2d25a895` | 5 isolated | 52,954,011 (00:09:44Z) | 1,199.202574; 1,199.202574; 24,158.07628; −22,958.873706 | identical, all four | 0; 0; **0**; 0 |
| `0x285b7eea81a5b66b62e7276a24c1e0f83f7409c1` | 2 isolated, 1 cross | 52,954,014 (00:09:46Z) | 6,546.300732; 6,548.388599; 31,144.91581; −24,598.615078 | identical, all four | 723.028226; 725.116093; **2,175.34828**; −1,452.320054 |

**`accountMarginSummary(0, user)` is the API's `marginSummary` — every position, isolated ones included.** So an
isolated short's notional IS in `ntlPos`: the venue's `_short` check (`OtherPositionsOpen` unless `ntlPos` matches the
short) passes for an account whose only position is that isolated short, and the owner's `reduce` is not refused on
chain by it. `accountValue` likewise includes isolated margin. §7.5's liquidation check is unaffected (it used the
API's own `crossMarginSummary` for cross positions).

### 7.3 USDC on HyperEVM: two contracts, and the adapter between them — D0b item 4's addresses CLOSED

- **Circle's USDC on HyperEVM is `0xb88339CB7199b77E23DB6E890353E22632Ba630f`** — Circle's USDC address page
  (mainnet table, read 2026-09-25) AND `TokenMinterV2.getLocalToken(6, Base USDC)` on chain 999 both say so.
  `symbol()` / `name()` "USDC", `decimals()` 6, `version()` "2", `totalSupply()` **6,944,496,887.764888**,
  `isMinter(TokenMinterV2)` true, `burnLimitsPerMessage` 10,000,000 USDC; a ZeppelinOS-style proxy (implementation
  slot `0x003f…e4f8`, admin `0x178d…5080`), `masterMinter` `0xf21c…4a73`. **Testnet**: `0x2B3370eE501B4a559b57D449569354196457D8Ab` (Circle's testnet table).
- **HyperCore token 0's `evmContract` is `0x6b9e773128f453f5c2c60935ee2de2cbc5390a24`**, a different contract: an
  EIP-1967 proxy whose bytecode is identical to Circle's CCTP proxies (implementation `0x7537…0da3`, admin `0x8e66…fb92`),
  which **holds 674,761,062.16 of Circle's USDC**, answers `token()` = `0xb883…630f`, `paused()` false, `owner()`
  `0x438a…9EAC`, and whose `decimals()` / `symbol()` / `name()` / `totalSupply()` / `balanceOf()` **revert** at every
  block tried. Its implementation's dispatch table carries 39 selectors; named: `deposit(uint256,uint32)` `0x2b2dfd2c`,
  `transfer(address,uint256)`, `token()`, `pause()` / `unpause()` / `paused()` / `pauser()`, `owner()` / `pendingOwner()`
  / `acceptOwnership()` / `transferOwnership(address)`. It is not an ERC-20 to read; it is the **adapter** between
  Circle's USDC and HyperCore's.
- **How USDC gets onto HyperCore — one live transaction**, `0xeaf2e1166485c59aca942954dda46e8773fa016488c4b7e87c91e8b00fc6acb9`
  (block 46,887,881): user `0xc0e3…8DA0` called `deposit(70,014,653, 0)` — 70.014653 USDC (6 decimals), destination
  dex 0. The receipt's logs, in order: (1) Circle USDC `Transfer(user → adapter)`; (2) adapter
  `Transfer(adapter → 0x2000000000000000000000000000000000000000)` — the linked contract's Transfer to token 0's
  system address, which HyperCore credits; (3) **CoreWriter `RawAction(adapter, data)`** with
  `data = 0x01 000000d` + `abi.encode(destination = user, subAccount = 0, sourceDex = 0xffffffff, destinationDex = 0,
  token = 0, wei = 7,001,465,300)` — **70.014653 × 10^8**, so USDC's `wei` is 10^8 and the adapter sends from ITS
  spot to the USER's chosen dex; (4) an adapter event `0xf5e9…a99d(user)` with (7,001,465,300, 0). **The CoreWriter
  encoding rule (version byte 1, three-byte action id, ABI words) and action 13's tuple are therefore read from chain.**
  A second shape, tx `0x1141…9286`: a third-party contract approved and called the adapter's plain
  `transfer(0x2000…0000, 904,455,231)`; no CoreWriter action; the L1 credits the sender from the linked Transfer.
  In 300 blocks: 31 deposit-shaped Transfers, **0 from the system address** — the way back was not observed.
- Token 0's system address `0x2000…0000` has no code and holds none of Circle's USDC (the adapter is the escrow).
  The `RawAction` event's signature, from openchain: `RawAction(address,bytes)`, topic
  `0x8c7f585fb295f7eb1e6aeb8fba61b23a4fe60beda405f0045073b185c74412e3`.

### 7.4 Circle's CCTP V2 on HyperEVM — D0b item 5 CLOSED for the contracts; the fees read

At block 46,887,589 (22:29:44Z): **TokenMessengerV2 `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d`, MessageTransmitterV2
`0x81D40F21F12A8F0E3252Bccb954D722d4c464B64`, TokenMinterV2 `0xfd78EE919681417d192449715b2594ab58f5D002`** — Base's own
addresses, each with code. `localDomain()` **19**, `version()` 1, `paused()` false; `messageBodyVersion()` 1;
`localMessageTransmitter()` and `localMinter()` name the other two; `remoteTokenMessengers(6)` = Base's messenger;
`getLocalToken(6, Base USDC)` = `0xb883…630f`; `tokenController()` `0x9418…E9D0`. On Base (`mainnet.base.org`,
22:35:58Z) `remoteTokenMessengers(19)` = the same messenger address. The fee schedule is §6's read (22:31 UTC, commit
9f2b36e): Fast into HyperEVM at 1.3 bp, Standard only out of it. This session's own earlier `curl` of the same two
endpoints at 22:29:54Z returned the same rows, and a `fastBurn` allowance of 53,948,803.04 USDC — recorded in the
research JSON as a second, independent read, not as the source of §6's numbers.

### 7.5 The venue's liquidation rule against its own `liquidationPx` — design §4 VERIFIED

For every trader in `recentTrades(ZEC)` holding a ZEC position, `liq = P − side × (A − MM) / |s| / (1 − l × side)`
with `l = 1 / (2 × maxLeverage)`, `A` = `crossMarginSummary.accountValue`, and `MM` summed over the account's cross
positions from each coin's margin table (the tier formula quoted in §6; 116 coins carry no table and fall back to
`1 / (2 × maxLeverage)` — ZEC has table 52, exact), against the API's `liquidationPx` at 22:31–22:36Z:

| User | Positions | szi | A | MM | Venue `liquidationPx` | Formula | Diff |
|---|---|---|---|---|---|---|---|
| `0x330e…` | **1** | **−13.95** | 19,747 | 1,080 | **2,822.13** | **2,822.13** | **−0.000 %** — a single-position cross short, the product's own shape; up-move 82.3 % |
| `0x639b…` | 2 | −0.01 | 756 | 1 | 73,474.87 | 73,474.77 | −0.000 % |
| `0x63f6…` | 95 | −1.11 | 83,678 | 7,490 | 66,916.95 | 66,916.85 | −0.000 % |
| `0x5c60…` | 12 | −0.08 | 694 | 90 | 8,735.43 | 8,735.33 | −0.001 % |
| `0xf5d8…` | 26 | −14.46 | 1,391,514 | 25,062 | 91,546.62 | 91,546.52 | −0.000 % |

Every short matches to 0.001 %. Longs return `null` (read as 0) where the formula says the position cannot be
liquidated, and one 3× long disagreed — longs are outside the design (§11). The distance the keeper runs on is the
venue's own number.

### 7.6 D0b after today

| Item (design §2) | State |
|---|---|
| 1 · the limit-order bytes | **OPEN — testnet.** The encoding RULE is from chain (7.3); action 1's TUPLE is still the page's. `scripts/perps-d0b-testnet.mjs` step `order`: one IOC sell, the fill read back through `0x…0800` |
| 2 · the `position` struct | **CLOSED** (7.1) |
| 3 · a contract credited on HyperCore | **OPEN.** `coreUserExists` says a never-touched contract does not exist there; the script's `--to <address>` step sends 1 USDC to one and reads back |
| 4 · USDC's contract, system address, action 7, a fresh account's leverage | **addresses CLOSED** (7.3); action 7's `ntl` unit (step `class`), the adapter's spot dex (step `fund`: `deposit(x, uint32.max)` is inferred from action 13's convention, not observed), the leverage at a first fill (step `order`) — **OPEN** |
| 5 · CCTP V2 on HyperEVM and the fees | **CLOSED** (7.4) |
| 6 · what a liquidation leaves | **OPEN** — by hand, one liquidated testnet position |
| 7 · tier 0 only under the cap | recorded (D8: $25,000 ≪ $20 M) |

What the code rests on beyond a read, after today: action 1's and action 7's parameter tuples **[doc]**, and the
adapter's spot dex **[inferred]**. Everything else in `perps.ts` and `IHyperCore.sol` is a chain or API read.

### 7.7 Addendum (2026-09-26 16:33 UTC) · The venue's order rules, from its own documentation — [doc], found by the D7 pass

Read with `curl` from `hyperliquid.gitbook.io/hyperliquid-docs` (the page's own "last updated" says a year ago):

| Rule | Page | Text, verbatim |
|---|---|---|
| Order price precision | `for-developers/api/tick-and-lot-size` | "Prices can have up to 5 significant figures, but no more than MAX_DECIMALS − szDecimals decimal places where MAX_DECIMALS is 6 for perps and 8 for spot. Integer prices are always allowed, regardless of the number of significant figures. E.g. 123456 is a valid price even though 12345.6 is not." Examples: "1234.5 is valid but 1234.56 is not"; "0.001234 is valid, but 0.0012345 is not"; "If szDecimals = 1, 0.01234 is valid but 0.012345 is not" |
| Order size precision | the same page | "Sizes are rounded to the szDecimals of that asset. For example, if szDecimals = 3 then 1.001 is a valid size but 1.0001 is not." |
| Minimum order value | `for-developers/api/exchange-endpoint` (a response example) | `"error":"Order must have minimum value of $10."` |

What this changed (AUDIT-2026-09-26 P-1 / P-2): the venue's `_toE8Px` rounds a shaded mark to the rule inside the
band (`HyperCoreLib.roundOrderPxE8`; shared `roundOrderPxE8` / `orderPxE8ForMark`), and an order under $10 is refused
by name (`OrderBelowMinimum`) rather than sent. The precompile's mark (10^(6 − szDecimals), e.g. 1538.9417) is NOT a
valid order price by itself. Still **[doc]** until D3 observes an accepted order: the rule's text, and whether HyperCore
rounds or rejects (the page says a price that breaks the rule is invalid; the script now never sends one).

## 2026-11-22 · HyperEVM answers a nonce read at a past block

`eth_getTransactionCount(address, <block>)` at `https://rpc.hyperliquid.xyz/evm`, head 51,956,454 (15:35 UTC):
answered at head − 10 and head − 100 with the same value as at the head. The perps dispatcher's replay guard
(`agent/src/perps/dispatcher.ts`, `AUDIT-2026-11-16.md` K-M2) reads the keeper's nonce `actionDelayBlocks` back;
the public endpoint serves that. How far back it serves was not probed beyond 100 blocks.

## 2026-11-29 · HyperEVM's block rate, read for Next up 110

`eth_getBlockByNumber` timestamps at `https://rpc.hyperliquid.xyz/evm` (chain id 999), head 52,592,078 at
1,795,986,983: 1,000 blocks back 1,795,986,000 (983 s), 10,000 back 1,795,977,147 (9,836 s), 100,000 back
1,795,888,622 (98,361 s) — **about 0.98 s per block**, steady over ~27 hours. The perps monitor keeps an account the
venue named in `ShortOpened` hot for `PERPS_OPEN_SETTLE_BLOCKS` (default 120, about two minutes at this rate) before a
"no position" read may send it to the cold rotation: CoreWriter order actions land "a few seconds" later (§ the
CoreWriter row above), so 120 blocks is the keeper's margin over that, not a chain fact.

## 2026-12-06 · Hyperliquid builder fee — facts pass for D30, from the venue's own documentation

Read 2026-12-06 (local; 2026-12-07 ~02:00–02:15 UTC) with `curl`/page fetches against
`hyperliquid.gitbook.io/hyperliquid-docs`. **Facts only; the counsel read is the founder's (CLAUDE.md rule 4).**
No account was created, no key requested, no transaction constructed or signed. The pages read carry **no
"last updated" date** in the served text, so the date below is the read date, not the venue's revision date.

Sources: `/trading/builder-codes`, `/for-developers/api/exchange-endpoint`, `/for-developers/hyperevm/interacting-with-hypercore`,
`/trading/account-abstraction-modes`, `/for-developers/api/nonces-and-api-wallets`, `/referrals` (all on
`hyperliquid.gitbook.io/hyperliquid-docs`).

### 1 · What a builder fee is, and the parameter space

| Fact | Value / text | Source |
|---|---|---|
| Purpose | Builders can "receive a fee on fills that they send on behalf of a user" | builder-codes |
| When set / when charged | Builder codes are "set per-order for maximal flexibility", but the fee is charged **on fills** | builder-codes |
| Order parameter | optional `builder: { "b": address, "f": number, "s"?: [{ "b": address, "s": number }] }` | exchange-endpoint |
| `f` units | "the size of the fee in **tenths of a basis point**"; "if f is 10, 1bp of the order notional will be charged to the user and sent to the builder" | exchange-endpoint |
| Sub-builders | up to **5**; each `s` is "the share of the builder fee in units of 0.001%"; "if s is 50000, half of the builder fee is sent to that address"; shares "must be positive and sum to at most 100%" and "the builder receives the remainder" | exchange-endpoint |
| Maximum rate | "at most **0.1% on perps** and **1% on spot**" | builder-codes |
| Scope | "only apply to fees that are collected in the quote or collateral asset"; "do not apply to the buying side of spot trades but apply to both sides of perp trades" | builder-codes |

So for perps the ceiling is **0.1 % = 10 bps = `f` 100 decibps**; the order-level `f` can be set at or below the
user-approved maximum. The fee is **per fill, on the order notional**, and is described as an "additional fee"
(the exchange-endpoint wording) — the docs do not state explicitly whether it is additive to the venue's own taker
fee, only that it is additional.

### 2 · Who approves, who may be a builder, and how it is collected

| Fact | Value / text | Source |
|---|---|---|
| Approval | "The user must approve a maximum builder fee for each builder"; may "revoke permissions at any time" | builder-codes |
| Approval action | `ApproveBuilderFee`, with `maxFeeRate` "as a percent string; e.g. \"0.001%\"" (exchange path) | exchange-endpoint |
| Who signs approval | `ApproveBuilderFee` "must be signed by the user's **main wallet, not an agent/API wallet**" | builder-codes |
| Builder eligibility | builder needs "at least **100 USDC in perps account value**" and "must use **standard** as the account abstraction mode" | builder-codes |
| Standard mode meaning | "Manual / Standard"; "recommended for market makers, high volume automated users, and deployers/builders"; keeps separate perp/spot/DEX balances; "Standard mode has no such restrictions" (on action limits) | account-abstraction-modes |
| Approval cap | "maximum of **10 active builder code approvals** at a time" per user | builder-codes |
| Collection | fees are "processed onchain"; builders claim them through the "usual referral reward claim process"; referral rewards "accrue for all quote assets and can be claimed once >$1"; "Claimed referral rewards are reflected in your spot balance" | builder-codes; referrals |
| Query | `{"type":"maxBuilderFee","user":"0x…","builder":"0x…"}`; total collected builder fees in the `referral` info response | builder-codes |
| Published fills | `https://stats-data.hyperliquid.xyz/Mainnet/builder_fills/{builder_address}/{YYYYMMDD}.csv.lz4`, address entirely lowercase, URL case-sensitive | builder-codes |

Because a perp's quote/collateral asset is **USDC**, the builder fee is collected in **USDC** and reflected in the
builder's spot balance on claim. The docs name the builder's own address as the fee recipient (`b`); they do not name
a separate custody wallet.

### 3 · Contract-deployed accounts and delegated signing — what is and is not stated

| Question | What the documentation says | What it does **not** say |
|---|---|---|
| Can a contract-owned HyperCore account approve a builder fee? | CoreWriter action **12 "Approve builder fee"** exists, parameters `(maxFeeRate uint64, builder address)`, and "maxFeeRate is in decibps" (0.01 % → 10). The CoreWriter page's example contract can "send an action on behalf of its own contract address on HyperCore", and action 12 has **no user/account parameter**, so the approval is attributable to the **calling contract's own** HyperCore account | That a contract-deployed account satisfies the builder-codes requirement that "the user must approve" and that `ApproveBuilderFee` be "signed by the user's main wallet, not an agent/API wallet". The two paths are described on separate pages and **not reconciled**. Whether the venue accepts action 12 from a contract as the approval is **not publicly established** |
| Can an API wallet / delegated signer use a builder? | API wallets ("agent wallets") are "only used to sign"; a master can approve them to sign for the master or sub-accounts. `ApproveBuilderFee` may **not** be signed by an agent/API wallet | Whether an order signed by an API wallet may carry the `builder` parameter (the order action is a different action from the approval; no restriction is stated) |
| Which order actions can carry the builder? | The optional `builder` field is on the **order action** (action 1 limit order); CoreWriter action 1 is the contract route | Whether a CoreWriter-sent order may include `builder` — the CoreWriter action-1 tuple recorded in §6 above is `(asset, isBuy, limitPx, sz, reduceOnly, encodedTif, cloid)` and has **no builder field** in the published table |

**The D30 question, as facts.** The public docs establish: (a) a per-fill, per-order fee of at most 10 bps on perps,
paid in USDC to the builder's address and claimable via the referral path; (b) a builder must be in standard mode with
≥100 USDC perps value; (c) a user approves a maximum, and the signature for that approval on the **exchange-endpoint
path** must be the main wallet, not an agent/API wallet; (d) a **contract** can send CoreWriter action 12 from its own
HyperCore account, but the docs do not say that this is accepted as the required user approval, and the published
CoreWriter **order** tuple has no builder field. The gap — whether a contract-owned account can both approve and attach
a builder fee end-to-end — is **not settled by the public documentation** and is the item the facts pass leaves for the
founder and counsel.

**Not established / not read:** the venue's response to action 12 from a contract on testnet; whether the order action's
`builder` field survives the CoreWriter encoding (the published tuple omits it); whether the fee is additive to the
venue taker fee (only "additional" is stated); any page revision date. No account was created to test any of these.
