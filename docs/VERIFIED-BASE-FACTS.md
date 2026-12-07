# Verified Base mainnet facts for the Base module (first read 2026-09-05 ~01:00 UTC; top ledger re-read 2026-09-13 at block 51,241,497, 04:05:41 UTC; chain id 8453)

Method: `eth_getCode` / `eth_call` against public Base RPCs from a networked sandbox, selectors computed with
`cast sig`. **Every address below has been confirmed to hold code and to answer the calls stated.** Anything not
listed here is unverified and must be probed before code depends on it — this is the rule that would have caught
the C-2 mainnet-bricking bug (see `AUDIT-FINDINGS-2026-09-03.md`).

**Re-read 2026-09-13 (`scripts/refresh-demo-snapshot.mjs`).** Every number in this top section was read again, read-only, at one
pinned block — **51,241,497** (timestamp 1,789,272,341 = 2026-09-13T04:05:41Z), the block the 2026-09-13 yield sample was
taken at (`services/yield/samples/gauge-emissions-2026-09-13.json`) — with `cast call --block 51241497` (`scripts/ledger-read.sh`) against
`https://mainnet.base.org`, so the demo's market snapshot (`web/lib/demo.ts` `DEMO_MARKET`, the prototypes' `OIL_CHAIN_READ`), its
yield model and its forecast are one read. The 2026-09-12 figures (block 51,226,072) stay in the last column of each table as the drift.
Raw words: `docs/research/ledger-read-51241497.json`; the 2026-09-12 read's are in Addendum 14.

## Tokens (all verified: `symbol()`, `decimals()`, `totalSupply()`)

| Token | Address | Decimals | Total supply (2026-09-13, block 51,241,497) | Total supply (2026-09-12) | Notes |
|---|---|---|---|---|---|
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 6 | 4,276,493,282.04 | 4,279,450,714.61 | native Circle USDC |
| WETH | `0x4200000000000000000000000000000000000006` | 18 | 238,692.78 | 237,550.57 | OP-stack predeploy |
| cbBTC | `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf` | 8 | 45,846.25 | 45,881.88 | plain ERC-20 (code len 3,102) |
| **cbZEC** | `0xB2000000000000000000008501b13360000cb2EC` | 8 | **1,360.59** | 1,311.87 | **B20 precompile: `eth_getCode` returns `0xef`.** `name()` = "Coinbase Wrapped ZEC". `multiplier()` = 1e18 (rebase multiplier present, still 1.0). `owner()` and `paused()` revert (not exposed). |
| AERO | `0x940181a94A35A4569E4529A3CDfB74e38FD98631` | 18 | 1,978,450,301.48 | 1,978,450,301.48 | |

## Aave v3 on Base (verified via PoolAddressesProvider → `getPool()` / `getPoolDataProvider()` / `getPriceOracle()`)

- PoolAddressesProvider `0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D`
- **Pool `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5`**
- PoolDataProvider `0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A` (EIP-55 casing corrected 2026-09-05; the first print of this file had a non-checksum casing of the same hex, which viem's `getAddress` rejects — `packages/shared/src/base.ts` pins this form)
- AaveOracle `0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156`

Reserve configuration (`getReserveConfigurationData`, bps) and rates (`getReserveData`, ray → %) at block 51,241,497
(2026-09-13T04:05:41Z); the last column is the 2026-09-12 read:

| Reserve | LTV | Liq. threshold | Liq. bonus | Collateral | Borrowable | Variable borrow APR | Supply APR | 2026-09-12 (borrow / supply) |
|---|---|---|---|---|---|---|---|---|
| cbBTC | 73.00% | **78.00%** | 7.5% | yes | yes | 0.6742% | 0.0117% | 0.6716% / 0.0115% |
| WETH | 80.00% | **83.00%** | 5.0% | yes | yes | 2.4008% | 1.7638% | 2.3861% / 1.7422% |
| USDC | 75.00% | **78.00%** | 5.0% | yes | yes | **4.5143%** | 3.5122% | 4.5174% / 3.5169% |
| cbZEC | — | — | — | **NOT LISTED** (the config call reverted at this read; it returned zeros on 2026-09-05) | | | | |

The rates are the ray words truncated at 1e-4 % exactly as the yield service's `rayToPct` does (integer division,
`services/yield/src/sources/aave.ts`), so the model, the demo and this table carry the same digits; the ray words
themselves, the reserves' `lastUpdateTimestamp` and the `getPaused` reads (false on all three) are in
`docs/research/ledger-read-51241497.json`.

Product implication: borrowing USDC against cbBTC at Aave costs **4.51%** today (4.5143 %; 4.52 % on 2026-09-12); the
liquidation threshold that drives our health-factor ladder is **0.78 for cbBTC and 0.83 for WETH** (per-asset, read from
chain, never a constant).

## Chainlink price feeds on Base (verified `description()` + `latestRoundData()`)

| Feed | Address | Answer at block 51,241,497 (2026-09-13) | Age at that block | 2026-09-12 answer (age) |
|---|---|---|---|---|
| BTC / USD | `0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F` | 77,186.69 | 454 s | 77,165.17 (226 s) |
| ETH / USD | `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70` | 2,520.58 | 550 s | 2,520.38 (798 s) |
| USDC / USD | `0x7e860098F58bBFC8648a4311b374B1D669a2bc6B` | 1.00 | 55,458 s (heartbeat-driven; raw answer 0.99986476) | 1.00 (24,608 s) |
| cbBTC / USD | `0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D` | 77,173.30 | 346 s | 77,140.83 (234 s) |

Aave's own sources: cbBTC → `0x3a932b286715abc4a86a4acaf68a6cdd89e0d446`, WETH → `0x9da00d23465282005db222a441a663ee7b9dfcc8`,
USDC → `0xf52d010c7d4ecbfda92c2509900593ce34535d86` (these are Aave's adapters, not the raw feeds).
~~**There is no Chainlink ZEC/USD feed on Base.**~~ **Superseded 2026-09-13 (Addendum 16): a
Chainlink `ZEC / USD` proxy IS live on Base at `0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0` — 18
decimals (not 8), a `DualAggregator 1.0.0` behind it, same owner as the four feeds above. It prices
ZEC, not cbZEC.**

## Pyth on Base (verified)

- Pyth contract `0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a`
- `Crypto.ZEC/USD` price id `0xbe9b59d178f0d6a97ab4c343bff2aa69caa1eaae3e9048a65788c529b125bb24`
- `getPriceUnsafe` at block 51,241,497 (2026-09-13): **$1,035.20 ± 0.16** (103,519,851,737 × 1e−8, conf 15,630,582),
  expo −8, `publishTime` 1,788,550,194 = 2026-09-04T19:29:54Z — **722,147 s (8.4 days) old at that block**, the same posted update the 2026-09-12 read saw (then 691,297 s / 192.0 h old): nobody has posted a ZEC/USD update on Base since, and the pool below has moved 9.7 % away from it. Pyth is
  pull-based: the on-chain price is only as fresh as the last update anyone posted. **Any oracle adapter must pull
  a fresh update (Hermes) inside the same transaction and enforce a max age, or it is pricing stale data.**

## Aerodrome (verified)

- Voter `0x16613524e02ad97eDfeF371bC883F2F5d6C480A5`
- **cbZEC/USDC Slipstream pool `0x0Fc47C17AF86078d809358db1b4db2DeBC988566`** (EIP-1167 clone, code len 92):
  token0 = USDC, token1 = cbZEC, fee 2000 (0.2%), tickSpacing 200. At block 51,241,497 (2026-09-13) slot0 tick −24,298 →
  **≈ 1,136 USDC per cbZEC** (100 × 1.0001^24,298 = 1,135.52; the pool is 9.7 % above Pyth's 8.4-day-old $1,035.20), active
  liquidity L = 161,874,864,892. On 2026-09-12: tick −24,205 → ≈ 1,125 USDC per cbZEC, L = 23,138,875,907,679. The depth here is a few ticks wide: the position holding most of it goes
  out of range when the price crosses a spacing boundary (seen an hour after the 2026-09-12 read, Addendum 14).
- **Gauge for that pool: `0x8779e34e5d38358b0cb957c553b40cc1208c81fb` — `rewardRate()` 7,140,520,125,989,201 wei/s
  (≈ 616.9 AERO/day), `periodFinish()` 1,789,603,200 (2026-09-17T00:00:00Z) at block 51,241,497.** On 2026-09-12: `rewardRate()` 7,140,520,125,989,201 wei/s (≈ 616.9 AERO/day), `periodFinish()` 1,789,603,200.
  The first emissions vote landed in the epoch that began 2026-09-10 (Addendum 8, 0.083 % of the Voter's weight).
- The MaxFi/Snuggle engine facts (index-getter `userPositions(address,uint256)`, replace-on-rekey, total-span
  widths, `slot0()` on CL pools) are in `AUDIT-FINDINGS-2026-09-03.md` Part 1 and still hold.

## Other infrastructure (code presence verified)

- Morpho Blue `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` — present (15,623 bytes of code at block 51,241,497; the first print counted the
  31,248 hex characters of `eth_getCode`). Market listing via the
  public GraphQL API failed on schema field names three times on 2026-09-05; the working query (`marketId`, not
  `uniqueKey`/`id`; `OracleFeed` has `address` only) and both chain-verified ids are in the Morpho addendum
  below. No cbZEC market exists (consistent with the research).
- Compound v3 USDC Comet `0xb125E6687d4313864e53df431d5425969c15Eb2F` — present; `baseToken()` = USDC;
  utilization **90.69 %** at block 51,241,497 (90.5253 % on 2026-09-12; above the kink → borrow rate elevated; read the
  live rate before quoting it).
- Permit2 `0x000000000022D473030F116dDEE9F6B43aC78BA3` — present (9,152 bytes).
- CoW Protocol GPv2Settlement `0x9008D19f58AAbD9eD0D60971565AA8510560ab41` — present (16,165 bytes).

## What this settles for the build

1. **v1 collateral = cbBTC and WETH on Aave v3**, with per-asset liquidation thresholds read from chain.
2. **cbZEC collateral is v1.1**: no market anywhere, no Chainlink feed, Pyth stale by default, ~$0.7M DEX depth.
3. **cbZEC LP had no emissions at the 2026-09-05 read** — it has some since the epoch of 2026-09-10 (Addendum 8;
   ≈ 616.9 AERO/day at the 2026-09-12 re-read), one
   vote's worth, re-voted weekly; the engine lists no cbZEC pool and the verified SwapRouter cannot reach the
   pool, so nothing in the product can earn them (`docs/CBZEC-PATH-2026-09.md`).
4. **Every contract path that touches cbZEC must survive a token whose `multiplier()` can change** (never cache
   balances; re-read after every external call).
5. Price feeds for v1 are Chainlink (cbBTC, ETH, USDC); the Pyth adapter with in-tx pull + max-age is v1.1.

## Not verified by this read (probe before use — `AUDIT-SCOPE.md` "Not verified")

> **Two of these were probed on 2026-09-06 and the Morpho ids on 2026-09-07 — see the Addenda below.** The
> Aerodrome Slipstream SwapRouter, Multicall3 and both Morpho market ids are now verified; the rest stands.

- ~~**Aerodrome Slipstream SwapRouter** — address not read; `contracts/script/Deploy.s.sol` requires it from `AERODROME_SWAP_ROUTER` and refuses mainnet without it; `exactInputSingle` shape unprobed.~~ **Read in the 2026-09-06 addendum below (`0xBE6D…18a5`) and Addendum 28; since 2026-12-03 `BaseAddresses.AERODROME_SWAP_ROUTER`, which the deploy requires on Base (RT-20261126-24).**
- **Multicall3** `0xcA11bde05977b3631167028862bE2a173976CA11` — not read; the web uses viem's `base` chain definition with a per-call fallback; the keeper does one `eth_call` per read.
- **Morpho Blue market ids** for cbBTC/USDC and WETH/USDC — ~~not discovered~~ **discovered and chain-verified 2026-09-07, re-read the same day at block 51,003,524 (see the Morpho addendum below)**; `MorphoBlueVenue` is built over them and re-derives each id from `idToMarketParams` at construction.
- ~~**CoW GPv2VaultRelayer** — not read; the web reads `settlement.vaultRelayer()` at runtime.~~ **Read 2026-11-22 (Addendum 19 §6): `0xC92E8bdf79f0507f65a392b0ab4667716BFE0110`.**
- ~~**The engine's live end-of-list revert shape** for `userPositions(address,uint256)`~~ — **recorded 2026-09-10 at block 51,127,409 (Addendum 3): empty `0x`, at index 0 and at the canary index 2^256 − 1.** It is not `Panic(0x32)`, which is what `SnuggleLpVenue.positionsOf` pinned until slice A (2026-09-10) redesigned it for the measured shape — Addendum 4 and `RISKS.md` §12.
- **cbZEC B20 policy state** (blocklist, pause) — `owner()` / `paused()` revert on the precompile; only `multiplier()` was read (1e18).
- ~~**Gauge emissions** for the curated pools other than cbZEC/USDC — the yield model's inputs are the 2026-08-31 words (block 50675328), not this read.~~ **Read live 2026-09-12 at block 51,226,072 (Addendum 12) — the same block as this top ledger.**

## Addendum — probed 2026-09-06 (the "Not verified" items from the first pass)

| Contract | Address | Evidence |
|---|---|---|
| **Aerodrome Slipstream SwapRouter** | `0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5` | code present (9,908 B; the 2026-09-06 figure 19,818 was the hex string's length, re-read 2026-12-03 at block 65,534,159 by `cast codesize`); `factory()` = `0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a`; `WETH9()` = the canonical WETH predeploy |
| Slipstream NonfungiblePositionManager | `0x827922686190790b37229fd06084350E74485b72` | code present (24,542 B; 49,086 was the hex string's length, re-read 2026-12-03 at block 65,534,159); `factory()` = the SAME `0x5e7b…09a`, which is what confirms both belong to one Slipstream deployment |
| Slipstream CLFactory | `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A` | derived from both `factory()` reads above |
| Aerodrome v2 Router (non-CL) | `0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43` | code present (23,581 B; 47,164 was the hex string's length, re-read 2026-12-03 at block 65,534,159); not used by v1 |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | code present (7,618 B); `getCurrentBlockTimestamp()` answers |

**Negative result worth recording:** `0x6Cb442acF35158D5eDa88fe602Ef9Cf89694fFEa`, which circulates as an
Aerodrome "UniversalRouter", returns **`0x` — no code on Base**. Do not use it.

Still unverified and still gated: the CoW vault relayer, and cbZEC's B20 policy state (`owner()`/`paused()`
revert; only `multiplier()` reads — still 1e18 on 2026-09-10). The live engine's out-of-range revert *shape*
was measured on 2026-09-10 (Addendum 3): empty `0x`.

## Addendum — Morpho Blue markets on Base, read 2026-09-07 (block 50,977,561)

Discovered through the Morpho GraphQL API (`api.morpho.org/graphql`, filter `chainId_in:[8453]`,
`collateralAssetAddress_in:[cbBTC, WETH]`, `loanAssetAddress_in:[USDC]` — 50 markets returned, only two
`listed: true`), then **every field re-read from the chain**: `Morpho.idToMarketParams(id)`,
`Morpho.market(id)`, `oracle.price()`, and the oracle's feed getters. Each id was recomputed as
`keccak256(abi.encode(loanToken, collateralToken, oracle, irm, lltv))` and matched.

| | cbBTC / USDC | WETH / USDC |
|---|---|---|
| **Market id** | `0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836` | `0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda` |
| id recomputed from params | matches | matches |
| loanToken | USDC `0x8335…2913` | USDC `0x8335…2913` |
| collateralToken | cbBTC `0xcbB7…33Bf` | WETH `0x4200…0006` |
| LLTV (liquidation loan-to-value) | **86.0 %** (`860000000000000000`) | **86.0 %** |
| IRM (interest-rate model) | `0x46415998764C29aB2a25CbeA6254146D50D22687` | same |
| IRM `MORPHO()` | `0xBBBB…FFCb` (points back at Morpho Blue — it is the AdaptiveCurve IRM wired to this deployment) | same |
| Oracle | `0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9` | `0xFEa2D58cEfCb9fcb597723c6bAE66fFE4193aFE4` |
| Oracle base feed 1 | Chainlink **BTC / USD** `0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F` (`description()` read = "BTC / USD" — NOT the cbBTC/USD feed) | Chainlink ETH / USD `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70` |
| Oracle quote feed 1 | none (USDC taken as exactly $1) | Chainlink USDC / USD `0x7e860098F58bBFC8648a4311b374B1D669a2bc6B` |
| Oracle `price()` (collateral in loan units) | 79,891.55 USDC per cbBTC | 2,502.04 USDC per WETH |
| totalSupplyAssets | 1,545,004,599.67 USDC | 89,379,967.23 USDC |
| totalBorrowAssets | 1,387,104,508.01 USDC | 80,086,694.94 USDC |
| Utilisation | 89.78 % | 89.60 % |
| Available liquidity (supply − borrow) | ≈ 157.9 M USDC | ≈ 9.29 M USDC |
| Borrow APY (API, same read) | 4.783 % | 4.787 % |
| Market fee | 0 | (not read) |
| Supplying MetaMorpho vaults (API) | 13 | 13 |
| Morpho Blue `owner()` | `0xcBa28b38103307Ec8dA98377ffF9816C164f9AFa` | same |

**What this settles.** (1) Both v1 collaterals have a deep, listed Morpho market at the same 86 % LLTV, so
`MorphoBlueVenue` can be enabled against real ids — no market creation, no seeding. (2) Morpho's borrow rate
(4.78 %) is within 5 bps of Aave's (4.828 % on 2026-09-05); the gate's "nothing clears" conclusion is
unchanged by switching venue. (3) The cbBTC market prices cbBTC with the **BTC/USD** feed, i.e. it assumes
cbBTC = BTC exactly; a cbBTC depeg is invisible to that oracle until liquidations already happened. Aave
uses the cbBTC/USD feed. Record this in `docs/RISKS.md` when the venue is enabled. (4) Both markets sit at
the IRM's 90 % utilisation target; the WETH market has only ≈ 9.3 M USDC free, so a large Oilskin borrow
there moves the rate — the venue must read `market()` before quoting.

Not read here: the two oracles' `SCALE_FACTOR()` were read (`0x52b7d2dcc80cd2e4000000` and
`0xd3c21bcecceda1000000`) but not re-derived; per-vault caps.

### Second read, 2026-09-07 15:53 UTC (block 51,003,524 → 51,003,550), before `MorphoBlueVenue` was built

Same discovery path: `api.morpho.org/graphql` `markets(where: {chainId_in:[8453], loanAssetAddress_in:[USDC],
collateralAssetAddress_in:[cbBTC, WETH]})` → 50 markets, the same two `listed: true`, the other 48 unlisted
with ≤ $900 supplied. Then every field re-read with `cast call` against `https://mainnet.base.org`, and each
id recomputed with `cast keccak (cast abi-encode ...)`. Nothing that governs the venue has changed since the
first read; the balances moved as expected for two hours of a live market.

| | cbBTC / USDC | WETH / USDC |
|---|---|---|
| `idToMarketParams(id)` | loan USDC, collateral cbBTC, oracle `0x663B…39B9`, IRM `0x4641…2687`, LLTV `860000000000000000` — **unchanged** | loan USDC, collateral WETH, oracle `0xFEa2…aFE4`, IRM `0x4641…2687`, LLTV `860000000000000000` — **unchanged** |
| id recomputed (`cast keccak`) | `0x9103…1836` matches | `0x8793…1bda` matches |
| `market()` totalSupplyAssets | 1,548,362,695.17 USDC | 89,293,293.39 USDC |
| `market()` totalBorrowAssets | 1,388,245,988.86 USDC | 80,286,890.23 USDC |
| `market()` totalSupplyShares / totalBorrowShares | 1.4019e21 / 1.2413e21 | 8.0131e19 / 7.0987e19 |
| `market()` lastUpdate / fee | 1788796387 (15:53:07 UTC) / 0 | 1788796255 (15:50:55 UTC) / 0 |
| Utilisation | 89.66 % | 89.91 % |
| Available liquidity | ≈ 160.1 M USDC | ≈ 9.0 M USDC |
| Oracle `price()` (1e36-scaled, loan per collateral) | `788119156674200000000000000000000000000` → **78,811.92 USDC per cbBTC** | `2473641698316604294897102882` → **2,473.64 USDC per WETH** |
| IRM `borrowRateView(params, market)` (per-second, WAD) | `1479443146` → 4.666 % APR simple, ≈ 4.776 % APY | `1486379142` → 4.687 % APR simple, ≈ 4.799 % APY |
| API `borrowApy` / `supplyApy` (same minute) | 4.776 % / 4.272 % | 4.799 % / 4.305 % |
| API `creationBlockNumber` | 19,326,981 | 15,504,029 |
| Morpho `isLltvEnabled(0.86e18)` / `isIrmEnabled(IRM)` | true / true | same |
| Morpho `owner()` / `feeRecipient()` | `0xcBa28b38103307Ec8dA98377ffF9816C164f9AFa` / `0x0000…0000` | same |
| IRM `MORPHO()` | `0xBBBB…FFCb` | same |

**What the venue was built on, and how it uses these numbers.** `MorphoBlueVenue` takes the two ids at
construction and reads `idToMarketParams` for each, refusing an id Morpho has no market for, an id whose
params do not hash back to it, an id that lends anything but USDC, or two ids for one collateral. The LLTV
is read from `idToMarketParams` on every call (`liquidationThresholdBps` = `maxLtvBps` = lltv / 1e14 =
**8600**; Morpho has one threshold). Debt is computed the way Morpho's `_accrueInterest` computes it
(`MorphoMath.expectedBorrowTotals`, third-order Taylor on `borrowRateView`), so a full repay approves
exactly what Morpho pulls. The registry's derived offer was min(8600 / 1.55 = 5548, 8600, cap 5000) =
**50 %** under the rule of the day, the same as on Aave (since 2026-09-12 the floor is 1.25 and there is no
cap: min(8600 / 1.25 = 6880, 8600) = **68.8 %**; until 2026-11-28 — since then the floor is 1.13, Next up 89:
min(8600 / 1.13 = 7610 to the whole basis point, 8600) = **76.10 %**). The oracle for the cbBTC market is Chainlink **BTC/USD** with no quote feed
(USDC taken as $1); the WETH market's is Chainlink ETH/USD over USDC/USD. Both are the oracles already on the
markets; the venue does not choose an oracle and uses no Pyth feed. `docs/RISKS.md` §8 carries the
cbBTC = BTC assumption.

**Deploy shape.** `Deploy.s.sol` builds the venue over these two ids and, since the cbZEC lane (D18), the cbZEC/USDC
id too — three markets, one venue (`MORPHO_MARKET_IDS`, defaulting to `defaultMorphoMarketIds()`; corrected
2026-11-29, Next up 118) — and leaves the registry pointing cbBTC and WETH at `AaveV3Venue`. Moving an asset to Morpho is
`proposeVenue` → 2-day `TIMELOCK_DELAY` → `acceptVenue` by the registry owner; the venue refuses a supply for
an asset the registry has not moved to it, and since Next up 126 a borrow in that asset's market too. On Base Sepolia no cbBTC/WETH–USDC market is known (the Morpho
API does not index chain 84532), so the venue deploys with no markets and reports `enabled() == false`.

## Addendum — Base Sepolia (chain id 84532), read 2026-09-07 (block 46,488,145)

Purpose: what exists on the testnet for `contracts/script/Deploy.s.sol`. Addresses were taken from primary
sources (BGD Labs' `aave-address-book` `AaveV3BaseSepolia.sol`, Chainlink's reference-data directory for
`ethereum-testnet-sepolia-base-1`, Pyth's EVM contract-address page) and then **confirmed on chain**; the
Aave data provider and oracle were derived from the pool's own `ADDRESSES_PROVIDER()` rather than typed.

### Aave v3 (exists; parameters differ from mainnet)

| Contract | Address | Evidence |
|---|---|---|
| Pool | `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27` | code 3,708 B; `provider.getPool()` returns it |
| PoolAddressesProvider | `0xE4C23309117Aa30342BFaae6c95c6478e0A4Ad00` | `pool.ADDRESSES_PROVIDER()` |
| PoolDataProvider | `0xBc9f5b7E248451CdD7cA54e717a2BFe1F32b566b` | `provider.getPoolDataProvider()` |
| AaveOracle | `0x943b0dE18d4abf4eF02A85912F8fc07684C141dF` | `provider.getPriceOracle()`; matches the address book |

| Reserve | Token | dec | LTV | LT | bonus | collateral | borrowable | variable borrow rate | oracle price |
|---|---|---|---|---|---|---|---|---|---|
| WETH | `0x4200000000000000000000000000000000000006` | 18 | **8350** | **8500** | 10300 | yes | yes | 23.08 % | $2,504.68 |
| USDC (Aave test token, NOT Circle) | `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f` | 6 | 8250 | 8600 | 10500 | yes | yes | 2.96 % | $0.99989 |
| WBTC (test token) | `0x54114591963CF60EF3aA63bEfD6eC263D98145a4` | 8 | 8150 | 8300 | 10500 | yes | **no** | 0 | $79,927.26 |

Mainnet comparison: WETH is 8000/8300 on mainnet, 8350/8500 here; there is no cbBTC reserve on Sepolia
(WBTC is the nearest stand-in and cannot be borrowed, which is fine — we only supply it). Because
`AaveV3Venue` and `CollateralRegistry` read LT/LTV live, the Sepolia registry will offer
`min(5000, floor(8500/1.55)) = 5000` bps for WETH and `min(5000, floor(8300/1.55)) = 5000` for WBTC under the
rule of the day — same top rung as mainnet; since 2026-09-12 (floor 1.25, no cap) that is `min(floor(8500/1.25) = 6800,
venue LTV)` and `min(floor(8300/1.25) = 6640, venue LTV)`; until 2026-11-28 — since then (floor 1.13, Next up 89)
`min(floor(8500/1.13) = 7522, 8350)` and `min(floor(8300/1.13) = 7345, 8150)`, the floor binding on both. The Sepolia USDC borrow rate (2.96 %) is a test-pool artefact; never quote it.

### Price feeds

| Feed | Address | Latest | Age at read | Heartbeat (RDD) |
|---|---|---|---|---|
| Chainlink BTC / USD | `0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298` | 79,927.26 | 897 s | 1,200 s |
| Chainlink ETH / USD | `0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1` | 2,504.68 | 613 s | 1,200 s |
| Chainlink USDC / USD | `0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165` | 0.99989 | 43,191 s | 86,400 s |
| Pyth (proxy) | `0xA2aa501b19aff244D90cc15a4Cf739D2725B5729` | ZEC/USD `getPriceUnsafe` = 770.62 | **984,543 s (11.4 days)** | pull-based |

The Sepolia Chainlink heartbeats (1,200 s for BTC and ETH) are NOT the mainnet cadences; the keeper's
per-feed staleness must come from each aggregator, never from a constant. Pyth on Sepolia has nobody
pushing ZEC/USD; the in-tx refresh path in `PythOracleAdapter` is the only way it will ever be fresh there.

### Present at the same address as mainnet

| Contract | Address | Code |
|---|---|---|
| Morpho Blue | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` | 15,623 B; `owner()` = `0x937Ce2d6c488b361825D2DB5e8A70e26d48afEd5` (a different owner from mainnet). The Morpho API does **not** index chain 84532, so any Sepolia market must be created by us (permissionless) and discovered from `CreateMarket` logs. |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | 9,152 B |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | 3,808 B |

### Absent on Base Sepolia (code = `0x` at the mainnet address)

Aerodrome Slipstream CLFactory, SwapRouter, NonfungiblePositionManager, Voter; the MaxFi/Snuggle engine
`0x7D27…Fd55`; cbZEC, cbBTC, and Circle USDC at their mainnet addresses. Aerodrome publishes no Base Sepolia
deployment. **Consequence for the testnet plan:** `SnuggleLpVenue` and `AerodromeSwapAdapter` cannot be
exercised on Sepolia against the real engine. **Done in `contracts/script/DeploySepolia.s.sol`**
(2026-09-07): stand-ins behind the same interfaces so the account → factory → registry → `AaveV3Venue`
→ router path runs end to end; see Addendum 2 below for the substitute table and `docs/DEPLOY-SEPOLIA.md`
for the runbook. The LP venue's real-engine behaviour is the job of the 8 mainnet fork tests
when `FORK_URL` is set; first run 2026-09-10 at block 51,127,409, Addendum 3 (`RISKS.md` §11–§12).


## Addendum 2 — Base Sepolia deploy dependencies, re-read 2026-09-07 15:11–15:15 UTC (block 46,512,825)

Purpose: close out every address `contracts/script/Deploy.s.sol` needs before a Base Sepolia
deployment, and record the two things the first Sepolia read did not cover — **how test collateral
is obtained** and **what the substitutes must be priced at**. Method as before: `cast code` /
`cast call` against `https://sepolia.base.org`, nothing typed from a website without a matching
on-chain read.

### Aave v3 wiring re-confirmed (unchanged from the 2026-09-07 09:xx read)

`provider.getPool()` → `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27`,
`provider.getPoolDataProvider()` → `0xBc9f5b7E248451CdD7cA54e717a2BFe1F32b566b`,
`provider.getPriceOracle()` → `0x943b0dE18d4abf4eF02A85912F8fc07684C141dF`, and the round trip
`pool.ADDRESSES_PROVIDER()` → `0xE4C23309117Aa30342BFaae6c95c6478e0A4Ad00`. Code sizes: provider
6,697 B, pool 1,853 B, data provider 7,435 B, oracle 2,662 B.

`getAllReservesTokens()` lists **six** reserves: USDC, USDT, WBTC, WETH, cbETH, LINK. The three the
deploy touches, read live at this block:

| Reserve | LTV | LT | Bonus | Reserve factor | Collateral | Borrowable | Active / frozen | Oracle price | Variable borrow rate |
|---|---|---|---|---|---|---|---|---|---|
| WETH `0x4200…0006` | 8350 | 8500 | 10300 | 1000 | yes | yes | active / not frozen | $2,483.389 | 23.09 % |
| USDC `0xba50…4D5f` | 8250 | 8600 | 10500 | 1000 | yes | yes | active / not frozen | $0.99988 | 2.954 % |
| WBTC `0x5411…45a4` | 8150 | 8300 | 10500 | 1000 | yes | **no** | active / not frozen | $79,092.017 | 0 |

Oracle sources are the Chainlink feeds directly (`getSourceOfAsset`): WETH → ETH/USD
`0x4aDC…7cb1`, USDC → USDC/USD `0xd30e…5165`, WBTC → BTC/USD `0x0FB9…4298`. All three feeds answer
`description()` ("ETH / USD", "USDC / USD", "BTC / USD") with `decimals()` = 8. Ages at read: ETH
456 s, BTC 480 s, USDC 6,180 s.

### How test collateral is obtained (new — this is what makes a Sepolia run possible)

The Aave test USDC and WBTC both answer `owner()` = **`0xD9145b5F45Ad4519c7ACcD6E0A4A82e83bB8A6Dc`**,
which is Aave's faucet (code 9,129 B, `owner()` = `0x956DE559DFc27678FD69d4f49f485196b50BDD0F`).

- **`isPermissioned()` = `false`** — anyone may mint. No allow-list, no key from Aave.
- `mint(address token, address to, uint256 amount)` returns `amount`; confirmed by `eth_call` for
  both tokens.
- **Per-call mint cap, measured by bisection with `eth_call`:** USDC `1_000_000e6` succeeds and
  `10_000_000e6` reverts `"Mint limit transaction exceeded"`; WBTC `1e8` (1 WBTC) succeeds and
  `10e8` reverts. `maxMintAmount()` is not exposed (reverts), so the cap is recorded as measured,
  not as a constant read.

WETH is the OP-stack predeploy: obtained by `deposit()`ing Sepolia ETH, not from the faucet.

### Pyth

`getValidTimePeriod()` = **60 s**. `getPriceUnsafe(Crypto.ZEC/USD)` = **770.62190497 ± 0.83912218**,
expo −8, publishTime 2026-08-26 16:01:32 UTC — **1,033,934 s (12.0 days) stale at read**. Nobody
pushes ZEC/USD on Sepolia. Unchanged conclusion: only `PythOracleAdapter`'s in-transaction refresh
can ever make that price usable, and the adapter is not deployed by default.

### Circle's own Base Sepolia USDC exists but is NOT usable here

`0x036CbD53842c5426634e7929541eC2318f3dCF7e` holds code (1,798 B), `symbol()` = "USDC",
`decimals()` = 6. It is **not an Aave reserve on this chain**, so it cannot be borrowed. The deploy
therefore uses Aave's own test USDC `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f` as the borrow
asset, and that address — not Circle's — is what `StrategyRouter.USDC()` will return on Sepolia.

### Absent, re-confirmed at this block (`eth_getCode` = `0x`)

Aerodrome Slipstream SwapRouter `0xBE6D…18a5`, NonfungiblePositionManager `0x8279…5b72`, CLFactory
`0x5e7B…809A`, Voter `0x1661…80A5`; the MaxFi/Snuggle engine `0x7D27…Fd55`; cbZEC `0xB200…b2EC`,
cbBTC `0xcbB7…33Bf`, Circle mainnet USDC `0x8335…2913`, AERO `0x9401…8631`. Present at their
mainnet addresses: Permit2 (9,152 B, `DOMAIN_SEPARATOR()` =
`0x010f27a92fb9a32622f44f001dc4d15706a85b33499cfc2ce9033113ab26592c`), Multicall3 (3,808 B), Morpho
Blue (15,623 B).

### The one mainnet number the Sepolia substitutes are priced from

Read on **Base mainnet** at block 51,002,395 (2026-09-07 15:15 UTC), cbZEC/USDC Slipstream pool
`0x0Fc47C17AF86078d809358db1b4db2DeBC988566`:

| Field | Value |
|---|---|
| `slot0().sqrtPriceX96` | 23,265,100,781,736,967,362,825,324,275 |
| `slot0().tick` | **−24,509** |
| `tickSpacing()` / `fee()` | 200 / 2000 |

Derived at that tick (token0 = USDC 6 dp, token1 = cbZEC 8 dp): **≈ 1,159.71 USDC per cbZEC**, up
from ≈ 1,020.30 at tick −23,228 on 2026-09-05. **The tick moved 1,281 ticks (≈ +13.7 %) in two
days** — which is exactly why `script/DeploySepolia.s.sol` bakes the tick as one overridable
constant (`CBZEC_USDC_TICK`, env `CBZEC_USDC_TICK`) and derives the mock pool price, its TWAP tick
and both mock swap rates from that single number, rather than typing a price anywhere.

### Substitutes used on Base Sepolia, and why each is honest

`SnuggleLpVenue` and `AerodromeSwapAdapter` have no real counterparty on this chain, so
`contracts/script/DeploySepolia.s.sol` deploys stand-ins **behind the same interfaces the mainnet
contracts are already compiled against** — the Oilskin contracts themselves are deployed by the
unchanged `Deploy.deploy()`, in the order the audit reviewed.

| Missing | Substitute | Fidelity |
|---|---|---|
| cbZEC | `MockB20` | 8 dp, live `multiplier()`, blocklist, pause — the B20 semantics from the mainnet read |
| cbBTC | Aave's **real** test WBTC reserve | a genuine Aave reserve; supply-only (not borrowable), which is how cbBTC is used anyway |
| AERO | `MockERC20` (18 dp) | reward token only; nothing emits it on Sepolia (the mainnet cbZEC gauge read `rewardRate() = 0` when this was written; it has a vote since 2026-09-10, Addendum 8) |
| Slipstream cbZEC/USDC pool | `MockCLPool` at tick −24,509 | verified token order (USDC = token0), spacing 200, fee 2000, `slot0()` + `observe()` |
| MaxFi/Snuggle engine | `MockSnuggleVault` | the chain-verified semantics (index getter that reverts past the end, replace-on-rekey, single-sided mint, 60 s hold) |
| Slipstream SwapRouter | `MockAerodromeSwapRouter` | priced from the same tick, zero fee (the real router charges 0.2 %, so the mock is only ever generous), funded with mock cbZEC and faucet USDC |

**What this does and does not prove.** It exercises wallet → factory → account → registry →
`AaveV3Venue` → borrow → `StrategyRouter` end to end against **real** Aave, real Permit2 and real
Chainlink. It proves nothing about the live engine or the live Slipstream router; that stays the
job of the 8 mainnet fork tests. The mocks keep their public test switches (`setPaused`,
`setGlitch`, `setMultiplier`, …), which **anyone on the testnet can call** — acceptable for a
testnet the founder alone exercises, and one more reason none of these addresses may ever be
referenced by a mainnet artefact.

## Addendum 3 — Base mainnet fork suite, first run, 2026-09-10 (block 51,127,409)

Purpose: run `contracts/test/fork/BaseFork.t.sol` against Base mainnet for the first time from this
tree, record what the chain answered, and reconcile this file with it. Method: Foundry 1.8.1 on the
founder's Mac, `FORK_URL=https://mainnet.base.org` (public RPC, no key), `forge test --match-path
test/fork/BaseFork.t.sol -vvv`, 12:42:43–12:43:02 UTC, every test forked at **block 51,127,409**
(chain id 8453); the Aave flow was re-run pinned with `FORK_BLOCK=51127409` after the one assertion
edit below. Every number here that the suite did not print was read with `cast call` / raw
`eth_call` against the same RPC between 12:42 and 12:58 UTC (blocks 51,127,412 → ≈ 51,127,9xx).
Nothing was signed or broadcast; `contracts/.env` was not written. The founder's own run on
2026-09-07 at block 51,001,138 produced the same 4 passes and the same 4 failures.

### Scorecard (4 passed / 4 failed / 0 skipped)

| Test | 2026-09-10 @ 51,127,409 | 2026-09-07 @ 51,001,138 | What the chain said |
|---|---|---|---|
| `test_fork_aaveProviderResolvesToVerifiedAddresses` | **PASS** | pass | `getPool` / `getPoolDataProvider` / `getPriceOracle` still resolve to the addresses in the Aave section above |
| `test_fork_reserveParamsAreLiveAndListed` | **PASS** | pass | cbBTC LT / LTV **7800 / 7300**, WETH **8300 / 8000** (unchanged since 2026-09-05); USDC variable borrow rate `46325731791087027683310557` ray = **4.633 % APR** (was 4.828 %); cbZEC LT = 0 (still not listed) |
| `test_fork_cbzecUsdcPoolSlot0` | **PASS** | pass | token0 USDC, token1 cbZEC, tickSpacing 200; `sqrtPriceX96` = `22706376861671914261124686885`, tick **−24,995** → **≈ 1,217.49 USDC per cbZEC** (−24,509 / ≈ 1,159.74 on 2026-09-07 15:15 UTC; −23,228 / ≈ 1,020.30 on 2026-09-05); `liquidity()` = `21992736132521` (was 15,382,171,343,960 on 2026-09-05) |
| `test_fork_permit2Present` | **PASS** | pass | Permit2, Morpho Blue and Pyth all hold code |
| `test_fork_cbzecIsAB20WithLiveMultiplier` | **FAIL** — `EvmError: Revert`; the first external call, `cbZEC.decimals()`, dies with `OpcodeNotFound` | fail (same) | **A fork EVM cannot execute the B20 native contract.** `eth_getCode` returns the single byte `0xef`, which Base's node routes to a native implementation and which revm treats as an invalid opcode. Not chain drift: read live with `cast` at ≈ block 51,127,412 — `decimals()` 8, `symbol()` "cbZEC", `name()` "Coinbase Wrapped ZEC", `multiplier()` `0x…0de0b6b3a7640000` = **1e18 (unchanged)**, `totalSupply()` `110768465960` = **1,107.68 cbZEC** (603.25 on 2026-09-05). This test can only ever pass outside a fork; the harness limitation is recorded in `TESTING.md`. **2026-09-12 (slice I): the test is retired; the same four assertions are `scripts/check-cbzec-b20.sh`, run with `cast` by the CI fork job at the suite's pinned block — OK at block 51,222,568, `multiplier()` still 1e18** |
| `test_fork_engineIndexGetterShape` | **FAIL** — `EnumerationFailed(0x)` from `SnuggleLpVenue.positionsOf` | fail (same) | The three shape assertions passed: `userPositions(address)` (`0x613cf420`) reverts, `userPositions(fresh, 0)` reverts, `poolIdsCount()` = **214**. **The live end-of-list revert is EMPTY — `0x`, zero bytes of data** — at index 0 and at the venue's canary index 2^256 − 1, through the proxy and at the unchanged implementation `0x359F90EE4c2e21Cbf6e32c5a062Eeef306822D28` (EIP-1967 slot re-read). A raw `eth_call` at "latest" returns `{"code":3,"message":"execution reverted"}` with no `data` field for both indices. It is not `Panic(0x32)`, which `positionsOf` pins, so the venue's enumeration fails closed against the live engine for **every** account. See `RISKS.md` §12 for what that means; no constant was changed |
| `test_fork_lpOpenCloseOnLiveEngine` | **FAIL** — custom error `0xd6234725` = `NotImplemented()` | fail (same) | The test's "first active WETH/USDC pool" is engine index 0, poolId `0x0ab2ff805defbd1a92e572facf1308c26e6365fcd8af3270a492f482ac0e65e2` → pool `0xd0b53D9277642d899DF5C87A3966A349A798F224`, which is the **Uniswap v3** WETH/USDC pool (`factory()` = `0x33128a8fC17869897dcE68Ed026d694621f6FDfD`, `fee()` 500, `tickSpacing()` 10), registered with an engine fee field of **9999** and position adapter `0xCCBfBA207D424c4711708c260Eba9C87f02cCED2` (3,697 B). Inside `depositSingleSided` the engine's library `0xf84b575E4E6D9fc07a3F2B863Cb6A23CC11DCDDc` calls `adapter.getTWAPTick(pool, 300)`, which reverts `NotImplemented()`; reproduced live with `cast call` → "execution reverted: NotImplemented". The open never reached the mint, so nothing about our venue was proved or disproved; the test's pool selection is what landed here (details below) |
| `test_fork_supplyBorrowRepayWithdrawUnderTheAccount` | **FAIL** — first `assertion failed: 99999999 != 100000000` at the collateral read; after the ±1 tolerance, `ERC20: transfer amount exceeds balance` inside `Pool.repay` | fail (`99999999 != 100000000`) | **Aave rounding dust, both directions.** Supply of 1e8 cbBTC → aToken `mint` scaled `99797385` at liquidityIndex `1002030255356308190911377929`, `Transfer` amount **99,999,999**; `PoolDataProvider.getUserReserveData(cbBTC, acct)` → currentATokenBalance **99,999,999**. Borrow of 10,000 USDC landed (balance `10000000000`), HF `6023489203404262689` wad = 6.02; `debt()` = **10,000,000,001** in the same block. `AaveV3Venue.repay(USDC, max)` approved 10,000,000,001 and Aave's `repay` pulled 10,000,000,001 from an account holding 10,000,000,000 → `ERC20: transfer amount exceeds balance`. The test fixture funds exactly the borrow; that fixture, and the `withdraw`/allowance assertions after it, were not reached and were left as written |

**What was changed in the test, and only that.** `assertEq(collateral, 1e8)` → `assertApproxEqAbs(collateral, 1e8, 1)` with the call and block quoted in the comment. No venue, router, keeper or web code was touched to make any test green; the three remaining failures are recorded here and in `RISKS.md`, not patched.

### The engine's registry, enumerated (`poolIdsCount()` = 214, read at "latest" 12:44–12:58 UTC)

All 214 `poolIds(i)` and their `approvedPools(id)` tuples were read with `cast call` (the full table is not reproduced; the rows that matter to the product are). **All 214** entries are flagged `active`. Four position adapters appear: `0xca4cF963C71234a4F7D44a750B4D3847B4deBabd` (55 entries), `0x0AedeEd5Ad8d45D3D928Fb872161EFaA559794D1` (63), `0xCCBfBA207D424c4711708c260Eba9C87f02cCED2` (81), `0xaD35ec92507566FC19581ab43a8EC9C6Edbf0a71` (15).

- **Eighty-one of the 214 entries name the same Uniswap v3 pool `0xd0b5…F224` under eighty-one different token pairs** (indices 0–16, 67–113 and eighteen more between 157 and 211: WETH/USDC, USDC/cbBTC, WETH/cbBTC, …), every one flagged active, with fee field 9999 and the `0xCCBf…CED2` adapter whose `getTWAPTick` reverts `NotImplemented()`. `depositSingleSided` into any of them reverts. Our `SnuggleLpVenue.poolTokens(poolId)` repeats whatever `approvedPools` says, so a user-typed id from this set would get the engine's `NotImplemented()` bubbled unchanged.
- The WETH/USDC entries that can mint: index 17 (`0x12fc2fd0…`, the same Uniswap v3 pool, fee 500, adapter `0xca4c…`), index 18 (`0x022308ba…`, Uniswap v3 `0x6c561B44…` fee 3000 / spacing 60, adapter `0xca4c…`), **index 24 (`0x0ea72f44…`, Aerodrome Slipstream CL100 `0xb2cc224c…`, adapter `0x0Aed…94D1`, reward adapter `0xBB8ea00a…`)**, index 28 (`0x4e58a13c…`, `0x72AB388E…` spacing 1, adapter `0xaD35…`, reward adapter `0x346CB3db…`). The Aerodrome cbBTC/USDC CL100 pool `0x4e962BB3…` is index 25 (`0xb1830be2…`, adapter `0x0Aed…`).
- **All twelve curated `enginePoolId`s in `packages/shared/src/pools.ts` are present in the registry** (indices 17, 18, 20, 22, 24, 25, 26, 27, 41, 62, 114, 179) **and every one points at a minting adapter** — `0xca4c…` for the four Uniswap v3 entries, `0x0Aed…94D1` (with the `0xBB8e…375a` reward adapter on the gauged ones) for the eight Aerodrome entries — none at the eighty-one stubs.
- **No entry of the 214 names cbZEC as token0 or token1.** The engine does not list the cbZEC/USDC pool `0x0Fc4…8566` at all, so cbZEC LP through the engine is not possible today regardless of the gauge (which still has no emissions vote, section "Aerodrome" above).

The fork test picks the first *active* entry whose tokens are WETH and USDC — index 0 — and so proves nothing about the Aerodrome path the product ships. Tightening that selection (to an entry whose pool's `factory()` is the Slipstream CLFactory, or whose adapter answers `getTWAPTick`) is a test-logic change and was not made in this pass; the proposal is in `TESTING.md`.

### One more thing the probes turned up: two Slipstream factories

The cbZEC/USDC pool `0x0Fc47C17AF86078d809358db1b4db2DeBC988566` answers `factory()` = **`0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef`** (10,473 B of code; `voter()` = the Aerodrome Voter `0x1661…80A5`; `poolImplementation()` = `0xc770898522D2A9c8Da7A10D63989b6b58305B665`; `getPool(USDC, cbZEC, 200)` = the pool). The CLFactory this file derived on 2026-09-06, `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A`, answers `getPool(USDC, cbZEC, 200)` = **`0x0`**, while the Slipstream SwapRouter `0xBE6D…18a5` and the WETH/USDC CL100 pool `0xb2cc…DC59` both still report `factory()` = `0x5e7B…809A`. `Voter.gauges(pool)` = `0x8779E34E5d38358B0cB957c553B40cC1208C81FB`, `isGauge` = true — the gauge linkage in the Aerodrome section above holds. So the cbZEC/USDC pool was created by a second CL factory that shares the Voter, not by the one the SwapRouter is bound to. **Unverified consequence, gated:** a Slipstream router derives pool addresses from *its* factory, so whether `0xBE6D…18a5` can route USDC ↔ cbZEC at tickSpacing 200 through this pool is not known and must be probed before `AerodromeSwapAdapter` is pointed at that pair. Added to the "Not verified" list in spirit; nothing in code depends on it today (v1 swaps are WETH ↔ USDC).

### Drift summary against the earlier reads in this file

| Fact | Earlier read | 2026-09-10 | Drifted? |
|---|---|---|---|
| Aave provider → pool / data provider / oracle | 2026-09-05 | same | no |
| cbBTC / WETH LT & LTV | 7800/7300, 8300/8000 | same | no |
| USDC variable borrow APR | 4.828 % (09-05) | 4.633 % | rate, as expected |
| cbZEC `multiplier()` | 1e18 | 1e18 | no |
| cbZEC `totalSupply()` | 603.25 (09-05) | 1,107.68 | supply grew |
| cbZEC/USDC tick / price | −24,509 / ≈ 1,159.74 (09-07) | −24,995 / ≈ 1,217.49 | price moved |
| Engine implementation | `0x359f…2d28` (09-03) | same | no |
| Engine end-of-list revert shape | never recorded | empty `0x` | **first measurement; contradicted the venue's `Panic(0x32)` pin — redesigned in slice A, Addendum 4** |
| Engine `poolIdsCount()` | not recorded | 214 | first measurement |
| Engine WETH/USDC entry the test lands on | assumed mintable | stub adapter, `NotImplemented()` | **first measurement** |
| Aave aToken / debt rounding | not recorded | −1 / +1 unit | **first measurement** |
| cbZEC/USDC pool `factory()` | assumed `0x5e7B…809A` | `0xf8f2…61Ef` | **first measurement; SwapRouter routing to this pool unverified** |

## Addendum 4 — slice A, 2026-09-10: the engine's index getter, measured for the redesign

Purpose: give `SnuggleLpVenue.positionsOf` the numbers its redesign depends on (`RISKS.md` §12
"Design"). Method: the fork test `test_fork_engineIndexGetterShape`, re-run pinned at **block
51,127,409** (Foundry 1.8.1, `FORK_URL=https://mainnet.base.org`, `FORK_BLOCK=51127409`,
2026-09-10), meters each probe under the venue's own 200,000-gas stipend; `cast` reads against the
same RPC at **block 51,143,322** (2026-09-10, later the same day); and the implementation's verified
source on Blockscout. Nothing was signed or broadcast; `contracts/.env` was not written.

### The implementation, as verified (Blockscout, read 2026-09-10)

- Proxy `0x7D27…Fd55`: EIP-1967 implementation slot → `0x359f90ee4c2e21cbf6e32c5a062eeef306822d28`
  (unchanged since 2026-09-03); admin slot → `0x7885d796eeb6862dc798afa69dce8a0b25f486cb`. The
  source names `TransparentUpgradeableProxy` as the intended proxy.
- Implementation `0x359F…2D28`: `SnuggleVaultUpgradeable`, solc **0.8.33**, via-IR, optimizer runs 1,
  EVM cancun, linked library `SnuggleRebalanceLib` `0xf84b575E4E6D9fc07a3F2B863Cb6A23CC11DCDDc` (the
  library Addendum 3 saw calling `getTWAPTick`); Sourcify partial match.
- `mapping(address => uint256[]) public userPositions;` — the index getter IS the compiler-generated
  one. `_removePosition` swap-and-pops the owner's list, `_replacePositionId` replaces in place, and
  `positionIndexInUser[tokenId]` tracks each id's index, so every listed id is owned by the lister.
  Also public: `allPositionIds(uint256)`, `positionIndexInUser(uint256)`, `maxPositionsPerUser()`,
  `paused()`.

### Live reads (`cast`, block 51,143,322)

| Read | Answer |
|---|---|
| `maxPositionsPerUser()` | **500** (the venue's `MAX_ENUMERATION` = 512 sits above it) |
| `paused()` | false (the getters carry no `whenNotPaused`; a pause does not change enumeration) |
| `userPositions(0x…dEaD, 0)` under a 30,000 gas limit | `-32003 out of gas: gas required exceeds: 30000` — the end-of-list needs more than the ≈ 8.6k gas left after the intrinsic cost |
| the same under 100,000 | `execution reverted`, no data — a `REVERT`, not an `INVALID` |
| selector `0xdeadbeef` on the proxy | `execution reverted`, no data — the same shape as the end of a list |

### Gas per probe, metered on the fork (block 51,127,409, cold, through the proxy)

| Probe | Result | Gas used | Share of the 200,000 stipend |
|---|---|---|---|
| `userPositions(fresh, 0)` — end of an empty list | revert, `0x` | **12,660** | 1 / 15.8 |
| `userPositions(fresh, 2^256 − 1)` — the canary | revert, `0x` | **12,660** | 1 / 15.8 |
| `0xdeadbeef` — a selector the engine lacks | revert, `0x` | **11,127** | 1 / 18.0 |
| `userPositions(holder, 0)` — a successful index read | ok, 32 bytes | **15,275** | 1 / 13.1 |
| `positions(id)` — the 17-word struct | ok, 544 bytes | **24,463** | 1 / 8.2 |

The live holder was found from `allPositionIds(0)` → `positions(id).owner` =
`0xf4b4eF5bD7EcDC1d121604C14e43a6d369071b1f`, who held **42** ids at that block; the redesigned
`positionsOf` returned all 42, each owner-corroborated, with the id the global list named among
them, and an empty list for a fresh address. **What this settles:** the empty end-of-list is a cheap
`REVERT` that hands its gas back, so a probe that consumes the whole stipend is an out-of-gas and
nothing else; a selector miss (an implementation without the getter) costs within 1.6k gas of a real
end and is NOT told apart by gas — `RISKS.md` §12 residual (b). `PROBE_GAS = 200_000` is ≥ 8× the
dearest probe and must be re-measured on any change to the implementation slot.

### Fork scorecard after slice A (block 51,127,409): 5 passed / 3 failed / 0 skipped

`test_fork_engineIndexGetterShape` now PASSES (it also asserts the empty shape, the canary
agreement and the gas bounds above). Still failing, unchanged, for slices B and C:
`test_fork_lpOpenCloseOnLiveEngine` (`NotImplemented()` from the stub adapter at engine index 0),
`test_fork_supplyBorrowRepayWithdrawUnderTheAccount` (`ERC20: transfer amount exceeds balance` at
the repay — the +1 unit), and `test_fork_cbzecIsAB20WithLiveMultiplier` (harness limitation,
`OpcodeNotFound`; retired on 2026-09-12 for `scripts/check-cbzec-b20.sh`, Addendum 10).

## Addendum 5 — slice B, 2026-09-10: open → close on the engine's real Aerodrome entry, and the shapes the mocks now reproduce

Purpose: make `test_fork_lpOpenCloseOnLiveEngine` prove the product's path (the Aerodrome Slipstream
entry, not the stub the first run landed on), and measure every engine revert the mocks model.
Method: `contracts/test/fork/BaseFork.t.sol` pinned at **block 51,127,409** (Foundry 1.8.1,
`FORK_URL=https://mainnet.base.org`, `FORK_BLOCK=51127409`, 2026-09-10); entries selected by
PROPERTY (active, WETH/USDC, a position adapter that answers `getTWAPTick(pool, 300)`, then the pool's
`factory()` and whether a reward adapter is set), never by index — the index is only logged; `cast`
reads at block 51,145,283–51,145,333 for the live entry table; the verified sources of the
implementation and of `SnuggleRebalanceLib` (Sourcify, 33 files) for the mechanism. Nothing signed
or broadcast; `contracts/.env` not written.

### The two entries the tests select (engine `poolIdsCount()` = 214)

| | Aerodrome (gauged) — `test_fork_lpOpenCloseOnLiveEngine` | Un-gauged — `test_fork_engineRefusalShapesOnUnstakedEntry` |
|---|---|---|
| index (logged) | **24** | **17** |
| poolId | `0x0ea72f44ccaf524e3fda5e4a6682fda7a79e42dc2858ee27be311e9337aa72a8` | `0x12fc2fd09d3d3bfeca3b2a731167f3740c3a543755afa8d0d93fd95889e41796` |
| pool | `0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59` — `factory()` = **`0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A`** (the CLFactory the SwapRouter is bound to), token0 WETH, token1 USDC, `tickSpacing()` 100, `fee()` 803 (dynamic, 0.0803 %), `gauge()` `0xF33a96b5932D9E9B9A0eDA447AbD8C9d48d2e0c8` | `0xd0b53D9277642d899DF5C87A3966A349A798F224` — the Uniswap v3 WETH/USDC 0.05 % pool (Addendum 3) |
| engine fee field / tickSpacing | 100 / 100 | 500 / 10 |
| position adapter | `0x0AedeEd5Ad8d45D3D928Fb872161EFaA559794D1` — `getTWAPTick(address,uint32)(int24)` answers (**−198,283** at block 51,145,333); the `(address,uint256)` spelling reverts | `0xca4cF963C71234a4F7D44a750B4D3847B4deBabd` — answers |
| reward adapter | `0xBB8ea00aEa2f9D0643E5c0f80C177aa4A264375a` — `isStaked(id)` = **true** right after the deposit (auto-staked) | none (`address(0)`) |
| gauge (`cast`, block 51,145,333) | `rewardRate()` **395,705,710,963,192,131** wei AERO/s ≈ 0.3957 AERO/s ≈ 34,189 AERO/day across the pool's staked in-range liquidity; `periodFinish()` **1,789,603,200** (2026-09-17 00:00 UTC); `rewardToken()` AERO | — |
| pool `slot0()` at block 51,145,283 | sqrtPriceX96 `3920167856124431975155485`, tick **−198,289**, cardinality 3010, `liquidity()` `10667942621563466123` | — |

The stub adapter `0xCCBfBA207D424c4711708c260Eba9C87f02cCED2` still reverts `NotImplemented` on
`getTWAPTick(0xd0b5…F224, 300)` (re-read with `cast`, block 51,145,333), so the property filter
excludes all 81 stub entries without naming any of them.

### What the open → close proved (Aerodrome entry, block 51,127,409)

| Step | Measured |
|---|---|
| `open` — 1,000 USDC single-sided (amount1), width 1500, band ±10 % of `poolSqrtPriceX96` = `3911693647682676357029293` | id **76,585,495** minted to the account; `positionsOf(account)` = [76,585,495] (slice A on the live engine); account holds 0 USDC and 0 WETH after (nothing bounced) |
| where the engine put it | `positions(id)` ticks **[−199,900, −198,400]** (a 1,500-tick span, the requested width) with the pool at tick **−198,333** at open: the whole range sits BELOW the price, 67 ticks under the upper bound — **out of range at open**, holding only USDC, as the verified library's `calculateSnuggleRange` builds it for a token1 deposit |
| `close` inside the 60 s hold (bubbled untouched through the venue) | `0xb586467e` = **`MinimumHoldTimeNotMet()`**, 4 bytes |
| raw `harvest(id)` on the fresh staked id | `0x59c0b75c` = **`UseClaimStakingRewards()`** |
| raw `claimStakingRewards(id)` on the fresh staked id | **no revert**, `earned` = 0 (the venue's `_claimOne` first try succeeds with nothing to pay) |
| `closeMany([never minted, ours, 1])` inside the hold | `failed` = all three (two the venue refuses as not ours, ours as the engine's hold), the position untouched |
| `close` at hold + 2 min | **out0 (WETH) = 0, out1 (USDC) = 999,999,999, rewards = 0**; both paid to the account; `positionsOf` = []; the venue holds 0 USDC / 0 WETH / 0 AERO |
| round trip | 999.999999 of 1,000 USDC back at the pool price after the close = **9,999 bps**; the test's bound is 98 % |

**The single-sided deposit is NOT swapped to ratio** — the correction of FACT 4 in
`ISnuggleVault.sol`. The verified `SnuggleRebalanceLib.executeMint` (linked library
`0xf84b…DCDDc`) takes the `singleSided` branch: `SnuggleLogic.selectConservativeTick` picks, for a
token1 (USDC) deposit, the LOWER of the adapter's TWAP tick and spot tick, and
`TickMath.calculateSnuggleRange` → `_buildDirectionalRange` builds the range on that token's side
of the price — BELOW it for USDC — with no swap; only the dual-token `deposit` uses
`calculateCenteredRange`. The position therefore holds only USDC until the price falls into the
range, earns no trading fees and no gauge emissions while it sits there (Slipstream gauges pay
staked liquidity that is in range), and converts into WETH as the price descends through it. That
is the mechanism the Snuggle name describes and the mock already modelled (a single-sided deposit
is kept in the deposited token); it is NOT what the interface header claimed and NOT what the yield
model's in-range assumption prices. `RISKS.md` §12 carries it; the memo (slice E) and the
founder's questions carry the product consequence.

### The engine's refusal shapes (un-gauged entry, block 51,127,409; id 5,967,878 minted for 500 USDC)

Raw calls from the account, every reason exactly 4 bytes:

| Call | Revert | Selector |
|---|---|---|
| `withdraw(foreign id, false)` (the global list's first id, owned by `0xf4b4…1b1f`) | `NotPositionOwner()` | `0x70d645e3` |
| `withdraw(never-minted id, false)` | `NotPositionOwner()` | `0x70d645e3` |
| `harvest(foreign id)` | `NotPositionOwner()` | `0x70d645e3` |
| `claimStakingRewards(foreign id)` | `NotPositionOwner()` | `0x70d645e3` |
| `harvest(own fresh id)` | `NoFeesToHarvest()` | `0xcee1c2c5` |
| `claimStakingRewards(own id, entry without a reward adapter)` | `NoRewardAdapter()` | `0x6d21e668` |
| the venue's `claim([foreign id])` | reported in `failed`, no revert, position untouched | — |
| `close` at hold + 2 min | out0 = 0, out1 = **499,999,999** (one unit of CL rounding), list empty | — |

From the verified source, not exercisable on demand here: `NotStaked()` `0x039f2e18`
(`claimStakingRewards` on a gauged entry whose id is not staked), `DeadlineExpired()` `0x1ab7da6b`,
`PoolNotApproved()` `0xdb30f2ac`, `TokenNotInPool()` `0x07326195`; the pause is OZ 4.x
`whenNotPaused` on `deposit` / `depositSingleSided` / the rebalance paths only — `withdraw`,
`harvest` and `claimStakingRewards` carry none. `MockSnuggleVault` now declares these errors by the
engine's names and arities, reverts them under the same conditions, keeps its own test switches
(`WithdrawRefused`, `ClaimRefused`, `setUnreachable`) labelled as such, and no longer pauses views
or exits; the header says which is which.

### Fork scorecard after slice B (block 51,127,409): 7 passed / 2 failed / 0 skipped of 9

`test_fork_lpOpenCloseOnLiveEngine` and the new `test_fork_engineRefusalShapesOnUnstakedEntry` PASS.
Still failing, unchanged, for slice C and the harness limit:
`test_fork_supplyBorrowRepayWithdrawUnderTheAccount` (the +1 unit at the repay) and
`test_fork_cbzecIsAB20WithLiveMultiplier` (`OpcodeNotFound`; retired on 2026-09-12 for
`scripts/check-cbzec-b20.sh`, Addendum 10).

## Addendum 6 — slice C, 2026-09-10: the Aave round trip, funded as a user would be, and the dust it leaves

Purpose: make `test_fork_supplyBorrowRepayWithdrawUnderTheAccount` green against the real pool and
record the rounding the dust policy (`RISKS.md` §8, `packages/shared/src/dust.ts`) is built on.
Pinned at **block 51,127,409** (Foundry 1.8.1, public RPC, 2026-09-10); the account is funded by
the borrow and by nothing else until the venue's own `debt()` says what is missing. Nothing signed
or broadcast.

| Call (through `OilskinAccount.execWithCallback` → `AaveV3Venue`) | Result |
|---|---|
| `deal(cbBTC, account, 1e8)`; `supply(cbBTC, 1e8)` | `collateral()` reads **99,999,999** (one unit under: the aToken is a scaled balance) |
| `borrow(USDC, 10,000e6)` | the account holds exactly **10,000,000,000** USDC; `healthFactor()` 6.02; `debt()` reads **10,000,000,001** in the same block |
| `repay(USDC, max)` holding exactly the borrow | **repaid 10,000,000,000** (everything held — the venue now clamps to the balance instead of dying in Aave's `transferFrom`); `debt()` after = **2** units (the unit Aave read over, plus one more from the burn's own rounding); ≤ `LOAN_DUST_UNITS` = 100; allowance 0 |
| `withdraw(cbBTC, max)` with those 2 units outstanding | **reverts `0x6679996d` = `HealthFactorLowerThanLiquidationThreshold()`** — Aave v3's custom error (the Base deployment reverts with typed errors, not the older `"35"` string); collateral untouched |
| `deal(USDC, account, 2)`; `repay(USDC, max)` | repaid **2**; `debt()` = 0; `healthFactor()` = `type(uint256).max` |
| `withdraw(cbBTC, max)` | **withdrawn 99,999,999** — the aToken balance, one unit under what was supplied; `collateral()` = 0; both allowances 0 |

**What this settles.** (1) The residual after an exact-balance `repay(max)` is 2 units here, not 1:
one from the debt read, one from the repay's own rounding — the threshold must not be "1". (2) The
venues do not forgive dust: Aave refuses to release the last of the collateral while 2 units
(0.000002 USDC) are owed. The app's Close must ask the user for the full `debt()` the venue reports,
never for the borrow, and the threshold governs only what the app says and which book the router
and keeper act on. (3) One unit of cbBTC (≈ $0.0008 at this block) is lost to the aToken's
rounding on a supply-then-withdraw; it is not recoverable and is now stated in `RISKS.md` §8.

## Addendum 7 — slice D, 2026-09-10: the two-book withdraw leg, metered on the fork

Purpose: put numbers on the two options for the two-book Close (`RISKS.md` §8). Pinned at **block
51,127,409**; a `MorphoBlueVenue` deployed in the test over the two verified Morpho markets
(`0x9103…1836`, `0x8793…1bda`) against the fork's own registry; cbBTC moved from the fork's
`AaveV3Venue` to it by `proposeVenue` → `vm.warp(2 days)` → `acceptVenue` (the test contract is
that registry's owner); a book on each venue (0.5 cbBTC + 5,000 USDC borrowed on Aave first, the
same on Morpho after the switch); everything metered raw through `OilskinAccount.execWithCallback`.
Nothing signed or broadcast.

| Measured | Value |
|---|---|
| debt after the two-day warp, Aave / Morpho | 5,001,269,399 / 5,000,000,001 USDC units (Aave accrued ≈ 1.27 USDC of interest across the timelock; Morpho's read is the +1 `toAssetsUp`) |
| the router's views per venue (`debt` + `collateral`), Aave / Morpho | **158,648** / **63,987** gas |
| `withdraw(cbBTC, max)` through the account, Morpho / Aave | **125,152** / **203,462** gas |
| cbBTC back after both legs | 100,000,037 (Morpho's 0.5 exactly; Aave's aToken balance grown by two days of supply interest, 37 units) |

Gas price context, read at block 51,146,494 the same day: `eth_gasPrice` 6,000,000 wei (0.006 gwei),
base fee 5,000,000 wei (0.005 gwei); Chainlink ETH/USD `latestRoundData` = 2,437.27 (updated
1789082053); cbBTC/USD = 76,623.97. The L1 data fee Base charges per transaction is not in these
figures and was not read.

The keeper gate's per-venue reads (`healthFactor` and `debt`, cold and warm, on the deploy's three Morpho markets and
on Aave with one and two collaterals) were measured on 2026-12-02 at block 62,668,608: Addendum 37 §3.

## Addendum 8 — slice E, 2026-09-10: the cbZEC path, probed read-only

Purpose: the numbers behind `docs/CBZEC-PATH-2026-09.md` and the B20 probe (`RISKS.md` §4).
Method: `cast call` / raw `eth_call` against `https://mainnet.base.org`, blocks **51,146,494 →
51,146,674** (2026-09-10, 17:5x–18:1x UTC); `eth_call` state overrides (`--override-state`) on USDC
for the routing test, with the storage slot verified first. Nothing signed or broadcast.

### Does the verified SwapRouter route USDC → cbZEC?

| Step | Result |
|---|---|
| USDC `balances` slot: `keccak256(abi.encode(pool 0x0Fc4…8566, 9))` read with `cast storage` | `0x9b1437fdde` = 666,059,144,670 = `balanceOf(pool)` at the same moment — **slot 9 is `balances`**; `allowed` is slot 10 (FiatTokenV2 layout) |
| `exactInputSingle((USDC, cbZEC, tickSpacing 200, sender, deadline, 1,000e6, 0, 0))` on `0xBE6D…18a5`, `--from 0x1111…1111`, with that sender's USDC balance and allowance to the router overridden to 1,000e6 | **`execution reverted`, no data** |
| the same at tickSpacing 100 | **`execution reverted`, no data** |
| control: `exactInputSingle((WETH, USDC, 100, sender, deadline, 0.01e18, 0, 0))` with the sender's WETH balance (slot 3) and allowance (slot 4) overridden | **`0x1749615` = 24,417,813** = 24.417813 USDC for 0.01 WETH (≈ 2,441.78 USDC/WETH) — the method and the router both work; the router cannot reach a pool it did not create |

### The second factory and its deployment

| Read | Value | Block |
|---|---|---|
| `0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef` `owner()` = `swapFeeManager()` = `unstakedFeeManager()` | `0xE6A41fE61E7a1996B59d508661e3f524d6A32075` | 51,146,581 |
| `poolImplementation()` / `voter()` / `swapFeeModule()` / `factoryRegistry()` | `0xc770898522D2A9c8Da7A10D63989b6b58305B665` / `0x16613524e02ad97eDfeF371bC883F2F5d6C480A5` / `0x87D8f999BBa9343E8099552426775B51C338E8CB` / `0x5C3F18F06CC09CA1910767A34a20F771039E37C0` | 51,146,581 |
| `allPoolsLength()` / `tickSpacings()` / `getPool(USDC, cbZEC, 200)` | **1,414** / [1, 50, 100, 200, 2000, 500, 10] / `0x0Fc47C17AF86078d809358db1b4db2DeBC988566` | 51,146,581 |
| FactoryRegistry `poolFactories()` | `0x420DD381b31aEf6683db6B902084cB0FFECe40Da`, `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A`, `0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a`, `0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef` — both CL factories approved; `factoriesToPoolFactory(0xf8f2…)` = votingRewardsFactory `0x45cA74858C579E717ee29A86042E0d53B252B504`, gaugeFactory `0x385293CaE378C813F16f0C1334d774AdDDf56AbB` | 51,146,674 |
| the pool's `nft()` | **`0xe1f8cd9AC4e4A65F54f38a5CdAfCA44f6dD68b53`** (49,087 B), `factory()` = `0xf8f2…61Ef` — the NPM that mints into this pool; the NPM recorded on 2026-09-06 (`0x8279…5b72`) has `factory()` = `0x5e7B…809A` | 51,146,674 |
| The second factory names no router. | | |

### Gauge, Voter, pool, prices

| Read | Value | Block |
|---|---|---|
| gauge `0x8779…81FB` `rewardRate()` / `rewardRateByEpoch(1788998400)` | **7,140,520,125,989,201** wei AERO/s (both) ≈ 616.94 AERO/day | 51,146,581 |
| gauge `periodFinish()` / `rewardToken()` / `pool()` / `isPool()` | 1,789,603,200 (2026-09-17 00:00 UTC) / AERO / the pool / true; `totalSupply()` and `stakedLiquidity()` revert on this gauge | 51,146,581 |
| Voter `isAlive(gauge)` / `weights(pool)` / `totalWeight()` / `epochNext(now)` | true / 845,426,815,777,204,089,704,683 / 1,016,840,058,877,742,097,218,633,380 (**0.0831 %**) / 1,789,603,200 | 51,146,581 |
| pool `slot0` / `liquidity()` / `stakedLiquidity()` | tick **−23,756**, sqrtPriceX96 24,158,478,068,572,882,064,475,621,010 (≈ **1,075.5 USDC/cbZEC**) / 21,276,159,996,193 / **18,217,498,697** (0.086 % of active liquidity is staked) | 51,146,581–674 |
| pool balances | USDC **666,059,144,670** (666,059 USDC), cbZEC **20,606,032,105** (206.06) → TVL ≈ $887.7k | 51,146,581 |
| Chainlink AERO / USD `0x4EC5970fC728C5f65ba413992CD5fF6FD70fcfF0` (`description()` = "AERO / USD") | **0.54485438**, updated 1789082529 | 51,146,674 |
| base fee / `eth_gasPrice` / ETH / USD / cbBTC / USD | 0.005 gwei / 0.006 gwei / 2,437.27 / 76,623.97 | 51,146,494 |

**What this settles.** (1) The SwapRouter this repo verified cannot route to the cbZEC/USDC pool;
`AerodromeSwapAdapter` must never be pointed at that pair. (2) The pool lives on a second, sanctioned
Slipstream deployment (factory `0xf8f2…61Ef`, NPM `0xe1f8…8b53`, gauge factory `0x3852…6AbB`) with its
own fee manager `0xE6A4…2075`; a direct integration would bind to THOSE, not to the 2026-09-06
addresses. (3) The gauge has one epoch's vote worth ≈ $336/day of AERO at the read, paid to
almost nobody (0.086 % of the liquidity is staked) — a number that is re-voted on 2026-09-17 and
must never be baked in. (4) Nothing in the product can earn it today.

## Addendum 9 — slice F, 2026-09-10/11: the second Slipstream deployment, read for the direct venue

Purpose: the pointers and shapes `SlipstreamLpVenue` and `SlipstreamPoolSwapAdapter` bind to
(`docs/CBZEC-PATH-2026-09.md` option 1, decided 2026-09-10). Method: `cast call` against
`https://mainnet.base.org` between blocks **51,149,609 and 51,149,744** (2026-09-10, ≈ 19:0x UTC),
and the verified sources from Sourcify (`/server/v2/contract/8453/<addr>?fields=all`). Nothing signed
or broadcast. Abbreviations: NPM = NonfungiblePositionManager (the ERC-721 that mints Slipstream
positions); CL = concentrated liquidity.

### Pointers (all at blocks 51,149,609–625)

| Read | Value |
|---|---|
| CLFactory `0xf8f2…61Ef` `isPool(0x0Fc4…8566)` | true |
| Voter `0x1661…80A5` `gauges(0x0Fc4…8566)` | `0x8779E34E5d38358B0cB957c553B40cC1208C81FB` — the gauge Addendum 8 recorded |
| pool `gauge()` / `nft()` / `factory()` | `0x8779…81FB` / `0xe1f8cd9AC4e4A65F54f38a5CdAfCA44f6dD68b53` / `0xf8f2…61Ef` — **this deployment's pools answer `gauge()`** (the 2026-09-06 pool `0xb2cc…DC59` reverts on it) |
| gauge `nft()` / `rewardToken()` | `0xe1f8…8b53` / AERO `0x9401…8631` |
| gauge `stakedValues(0x…01)` | `[]` (answers; an empty list for a fresh address) |
| NPM `name()` / `supportsInterface(0x780e9d63)` / `totalSupply()` | "Slipstream Position NFT v1" / **true — ERC-721 Enumerable** / 1,557,619 |
| CLFactory `getPool(WETH, USDC, 100)` / `(cbBTC, USDC, 100)` / `(WETH, USDC, 200)` | zero, zero, zero — the majors' pools are on the OLD factory; this one has no WETH/USDC at 100 or 200 |
| gauge factory `0x3852…6AbB` `implementation()` / `nft()` | `0x434BCcaB043311a20b16021C137EA81702790f7B` / `0xe1f8…8b53` |

### Verified sources (Sourcify, all `exact_match`, solc 0.7.6+commit.7338295f)

| Contract | Source | What the venue relies on |
|---|---|---|
| NPM `0xe1f8…8b53` | `NonfungiblePositionManager.sol` (59 files) | `mint(MintParams)` pulls both tokens from `msg.sender` (`PeripheryPayments.pay` → `transferFrom`) and mints to `recipient` with a plain `_mint`; `MintParams` carries `tickSpacing` and a `sqrtPriceX96` that creates the pool when non-zero (Oilskin passes 0); `decreaseLiquidity`, `collect`, `burn` require `msg.sender` to own or be approved for the id; `burn` requires liquidity and both `tokensOwed` at zero ("NC"); `positions(id)` is the 12-field tuple |
| CLFactory `0xf8f2…61Ef` | `CLFactory.sol` + `CLPool.sol` (37 files) | `swap(recipient, zeroForOne, amountSpecified, sqrtPriceLimitX96, data)`: exact input when positive; the limit must sit strictly between the price and the tick bound ("SPL"); the output is sent to `recipient` BEFORE `ICLSwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data)`, after which the pool checks its own balance ("IIA") |
| CLGauge implementation `0x434B…0f7B` (the pool's gauge is an EIP-1167 clone of it, per Blockscout) and gauge factory `0x3852…6AbB` | `CLGauge.sol`, `CLGaugeFactory.sol` (37 / 39 files) | `deposit(tokenId)`: `nft.ownerOf(tokenId) == msg.sender` ("NA"), `voter.isAlive(gauge)` ("GK"), the position's tokens and spacing must be the pool's ("PM"); it calls `nft.collect(→ msg.sender)` and `nft.safeTransferFrom(msg.sender, gauge, tokenId)` — so the depositor must `approve(gauge, tokenId)` first. `withdraw(tokenId)`: collects, pays the reward to `msg.sender` (`_getReward`, less `gaugeFactory.penaltyRate()` while `block.timestamp < depositTimestamp + minStakeTimes(pool)`), unstakes and `safeTransferFrom`s the NFT back (the receiver needs `onERC721Received` — the account has it). `getReward(tokenId)` pays without unstaking. `stakedValues(depositor)`, `stakedContains(depositor, tokenId)`, `stakedLength` are the only depositor views: there is **no id → depositor view**, which is why `ILpVenue.ownedPool(id, account)` exists |

### A sibling pool for the fork test (block 51,149,744)

`CLFactory.allPools(0)` = **`0x493E74Eda2720e127BAcCC1A19B2D567Bc14aB43`**: token0 WETH, token1
USDC, tickSpacing **10**, gauge `0xBb43264000215f475EB6b456cF1Bbf0EF5a726FA` (via `voter.gauges`),
`liquidity()` 1,008,288,662,761,661. Ordinary ERC-20s on both sides, so a fork EVM can run the
venue end to end on this deployment's live NPM and gauge
(`test_fork_directVenueOpenCloseOnTheSecondDeployment`); the cbZEC pool itself cannot be exercised
in a fork EVM (Addendum 3) and is proved by its pointers only
(`test_fork_directVenueBindsToTheCbzecPool`). The next entries: `allPools(1..4)` are WETH or USDC
against `0x9d0E…d083`, `0x6985…71cd`, `0xacfE…21bf`, `0x9126…86Eb` (all gauged); `allPools(5..7)` have
no gauge (zero) and two of them zero liquidity.

**What this settles.** (1) The venue's four constructor cross-checks (`pool.nft`, `pool.gauge`,
`gauge.nft`, `gauge.pool`, `gauge.rewardToken`, and the adapter's `POOL()`) hold on the live
cbZEC/USDC pointers. (2) A staked position is the gauge's on the NFT's books and the account's on
the gauge's; enumeration is `stakedValues` plus the NPM's `tokenOfOwnerByIndex` filtered by pool.
(3) The pool-direct swap pays the pool inside the callback, from the account, exactly the positive
delta the pool reports. (4) Read 2026-09-11 at block **51,193,797** (W3-LOW-5): gauge factory `0x3852…6AbB`
`penaltyRate()` = **10,000 bps** and `minStakeTimes(0x0Fc4…8566)` = **10 seconds**; the gauge's
`gaugeFactory()` = `0x3852…6AbB`, `minter()` = `0xeB018363F0a9Af8f91F06FEe6613a751b2A33FE5`,
`depositTimestamp(1)` = 0 (no such stake). So `_applyPenalty` forfeits **all** of a position's AERO
to the minter when it is unstaked (`withdraw` or `getReward`) within ten seconds of its
`deposit`, and nothing after that; `SlipstreamLpVenue.earlyWithdrawPenalty(id, account)` reads
these live and the position card and the Close plan show the window while it is open.

## Addendum 10 — slice I, 2026-09-12: the fork suite at block 51,222,568, all green, and the B20 read done with `cast`

Purpose: the first all-green run of `contracts/test/fork/BaseFork.t.sol`, at a block CI now pins
(`FORK_BLOCK` in `.github/workflows/ci.yml`), and the words the chain answered. Method: Foundry
1.8.1 on the founder's Mac, `FORK_URL=https://mainnet.base.org` (public RPC, no key),
`FORK_BLOCK=51222568` (the tip at 17:34:39 UTC), 17:35–17:41 UTC; `scripts/check-cbzec-b20.sh`
at the same block with `cast`. Nothing was signed or broadcast. Every derived figure below is
computed from the raw word beside it.

### Re-read on the CI runner, 2026-09-13 (12 tests, all green)

The same block, proved a second time and by a second machine: GitHub Actions run `34768905298`
(`workflow_dispatch`, head `16cf235`, job `103754763916`, 16:32:50 UTC) with `BASE_RPC_URL` set to an
archive-capable Base endpoint. The job's summary line and the B20 step, verbatim:

```
fork: 12 passed / 0 failed / 0 skipped of 12 at block 51222568 (chain tip at run time: 51264012)
check-cbzec-b20: OK at block 51222568 (pinned), chain 8453
  code(cbZEC)   = 0xef  (B20 native contract; no fork EVM can execute it)
  decimals()    = 8
  symbol()      = cbZEC
  multiplier()  = 1000000000000000000  (1.000000000000000000 × — a rebase factor, printed not pinned)
```

Twelve tests, not the eleven below: A5.1 added `test_fork_cctpV2_theAccountsBurnLegBurnsNativeUsdcToASolanaRecipient`
(2026-09-13). The chain tip had moved to 51,264,012 by then — about 41,400 blocks past `FORK_BLOCK` — which is why
the endpoint must keep ARCHIVE state: a pruned node serves the tip and answers
`state at block #51222569 is pruned` for the pin (`docs/TESTING.md` "CI" records the three secret values it took).
The suite itself was also walked cold on the founder's Mac the same day against `https://mainnet.base.org`
(`--no-storage-caching`, no warm `~/.foundry/cache`): 12 / 12 in 85.6 s, the same block, the same B20 words.

### Scorecard, first run (founder's Mac, 2026-09-12): 11 passed / 0 failed / 0 skipped (12 → 11 tests)

`test_fork_cbzecIsAB20WithLiveMultiplier` is retired — its first external call died
`OpcodeNotFound` at every block it was ever run (Addendum 3) because cbZEC's code is the single B20
byte `0xef` that no fork EVM executes — and its four assertions are `scripts/check-cbzec-b20.sh`:
**OK at 51,222,568** — `eth_getCode` `0xef`, `decimals()` **8**, `symbol()` **cbZEC**,
`multiplier()` `1000000000000000000` = **1e18, unchanged** since 2026-09-05.

`test_fork_directVenueOpenCloseOnTheSecondDeployment` ran against Base for the first time. It
failed `NotOwner()` on the first run: the close's `PriceBand` was computed inline *after*
`vm.prank(alice)`, and `_forkBand`'s `slot0()` staticcall consumed the prank, so the close reached
the account from the test contract. Harness defect; the band is now read before the prank; no
product code changed. Everything else passed unchanged.

### What the chain said (block 51,222,568 unless noted)

| Read | Word | Derived / note |
|---|---|---|
| Aave cbBTC LT / LTV | 7800 / 7300 | unchanged since 2026-09-05 |
| Aave WETH LT / LTV | 8300 / 8000 | unchanged |
| Aave USDC variable borrow rate | `45204616058225984156951817` ray | **4.5205 % APR** (4.633 % on 2026-09-10 at 51,127,409; 4.828 % on 2026-09-05) |
| cbZEC LT on Aave | 0 | still not listed |
| cbZEC/USDC pool `slot0` | `sqrtPriceX96 23465594535294725364452820347`, tick **−24,338** | ≈ **1,140.07 USDC per cbZEC** (1.0001^tick, 6 vs 8 decimals); −24,995 / ≈ 1,217.49 on 2026-09-10 |
| cbZEC/USDC pool `liquidity()` | `17633782327660` | 21,992,736,132,521 on 2026-09-10 |
| cbZEC/USDC gauge `0x8779…81FB` `rewardRate()` / `periodFinish()` | `7140520125989201` / `1789603200` | **≈ 616.94 AERO / day, epoch ending 2026-09-17 00:00 UTC — the gauge now has an emissions vote** (it had none on 2026-09-10, Addendum 8; the yield sample of slice K reads it live); Voter `isAlive` true |
| Engine `poolIds(i)` past the end / canary / unknown selector / live index / `positions(id)` | 12,660 / 12,660 / 11,127 / 15,275 / 24,463 gas | identical to Addendum 4; live holder `0xf4b4…1b1f` now enumerates **44** ids (42 on 2026-09-10) |
| Aave round trip under the account | collateral read 99,999,999 after 1e8; HF 6.026 after 10,000 USDC; debt `10000000001`; `repay(max)` leaves 2 units; `withdraw(max)` refused `0x6679996d` while owed; +2 repaid; withdrawn 99,999,999 | Addendum 6's shape, unchanged |
| Second-deployment WETH/USDC ts-10 pool `0x493E…aB43` | gauge **`0xBb43264000215f475EB6b456cF1Bbf0EF5a726FA`**, `isAlive` true, `rewardRate()` `621935145009867` (≈ 53.74 AERO / day), `fee()` 500 pips, tick **−197,891** (≈ 2,547.61 USDC per WETH) | first read of this gauge |
| Direct venue open on that pool, 400 USDC single-sided, width 1500, through the account | **1,276,935 gas** (whole tx); left idle after open: 0 USDC, `15990198080511094` WETH (0.0160) | the to-ratio swap bought slightly more WETH than the mint used; the venue and the adapter hold nothing; no allowance survives |
| Direct venue close after 1 h | **534,277 gas**; paid `62856322894720550` WETH (0.0629) + `199837790` USDC + 0 AERO (net) | round trip **400.724285 USDC-equivalent** back of 400 (WETH at the pool's own price) — within the 3 % the test allows, above par because of the fee tier and the price moving inside the hour; position burnt; `positionsOf` empty |
| Permit2 / Morpho Blue / Pyth | code present | unchanged |

Not verified here, still gated: everything Addendum 9 lists — the cbZEC/USDC pool's own mint has
never executed anywhere (the B20 precompile), and the gauge factory's early-withdraw penalty for
the cbZEC pool was not read.

## Addendum 11 — slice J, 2026-09-12: the Base Sepolia feeds re-measured, and the bounds the keeper derives from them

Purpose: the per-feed staleness bounds the observe-only keeper will enforce on Base Sepolia,
computed by the keeper's own `buildFeedPolicies` (`agent/src/engine/feeds.ts`) against the live
aggregators, before any deployment exists there (`scripts/sepolia-feed-policy.mjs`). Method:
`https://sepolia.base.org`, read-only, 18:20–18:24 UTC, blocks 46,734,469 → 46,734,590; ten
historical rounds per feed read with `cast` first (`getRoundData`), then the keeper's six-round
window through its own code. Nothing was signed.

> **The probe changed on 2026-09-13 (finding FEED-MED-1): the bound is measured over a 24-hour
> WINDOW of rounds, capped at 120 reads, not over six rounds.** Six rounds sampled in an active
> market contain only deviation-driven gaps, so the bound could land under a feed's own heartbeat.
> The measurement below stands as a record of that day; the bounds it derives are superseded.
> Re-read 2026-09-13 at block 46,782,519: **cbBTC/USD and WETH/USD 2,464 s** (a 1,232 s heartbeat
> inside the window, 101 and 113 rounds read), **USDC/USD 172,824 s** (86,412 s, two rounds) — every
> row `probe`, none `probe-short`.

| Feed (keeper symbol) | Address | Latest at the read | Gaps between the last 10 rounds (s, newest first) | Keeper's 6-round window: max gap → bound (× 2, floor 300) |
|---|---|---|---|---|
| BTC / USD (cbBTC) | `0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298` | 77,172.94 at 18:05:32 UTC | 1222, 1230, 542, 1230, 1222, 1220, 1222, 1230, 1212, 1220 | 1,230 → **2,460 s** |
| ETH / USD (WETH) | `0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1` | 2,524.98 at 18:13:36 UTC | 1202, 1230, 770, 1222, 1220, 1222, 1222, 1230, 68, 1230 | 1,230 → **2,460 s** |
| USDC / USD (USDC) | `0xd30e2101a97dcbAeBCBC04F14C3f624E67A35165` | 0.99981758 at 13:32:04 UTC | 86416, 86416, 86424, 86404, 86418, 86402, 86422, 86420, 86414, 86408 | 86,424 → **172,848 s** |

The 1,200-second heartbeat recorded from Chainlink's reference data on 2026-09-07 is what the
chain shows: consecutive rounds 1,212–1,230 s apart, with deviation-triggered rounds inside the
window (542 s, 770 s, 68 s). USDC/USD publishes once a day (86,402–86,424 s). None of the three was
stale against its own bound at the read (ages 1,136 / 652 / 17,544 s). The bounds move a little
from read to read because the largest gap in the window does; the rule (`max gap × slack`,
floored) does not. `docs/SEPOLIA-REHEARSAL.md` carries the same table as the rehearsal's
reference; the keeper logs its own at startup for comparison.

## Addendum 12 — slice K, 2026-09-12: the yield sample read live (gauges, Aave rates, prices) at block 51,226,072

Purpose: the inputs `docs/MODEL-NUMBERS-2026-09-12.md` was generated from — the first live gauge
sample since 2026-08-31 — recorded with their block and time. Method: `npm run backfill -w
@zyo/yield -- sample` against `https://base-rpc.publicnode.com` (public, no key; `mainnet.base.org`
refused the batched burst with `over rate limit`), token prices from GeckoTerminal at the same
instant, `GECKO_MIN_INTERVAL_MS=15000` between the nine pool requests. Output:
`services/yield/samples/gauge-emissions-2026-09-12.json`. Nothing was signed.

- **Sampled at 2026-09-12T19:31:30.077Z, block 51,226,072**; AERO $0.5634 ($0.4782 on 2026-08-31).
- **Aave v3 (PoolDataProvider, live):** USDC variable borrow **4.5174 %** (4.828 % on 2026-09-05, 4.633 % on 2026-09-10 at 51,127,409, 4.5205 % at 51,222,568 earlier this day), USDC supply 3.5169 %; cbBTC supply **0.0115 %**, LT 7800 / LTV 7300; WETH supply **1.7422 %**, LT 8300 / LTV 8000. Thresholds unchanged since 2026-09-05; every rate moved.
- **Gauges (Voter `0x16613524e02ad97edfef371bc883f2f5d6c480a5`), one reading each** — the service withholds a marginal APR until three readings corroborate the staked anchor, so the sample carries the raw words and the model computes the APR from them:

| Pool | Gauge | rewardRate (wei / s) | periodFinish | Epoch at the sample | stakedLiquidity | fee (bps) | Gross marginal APR at sheltered / steady / working (model) |
|---|---|---|---|---|---|---|---|
| `aero-cbbtc-usdc` | `0x6399ed6725cc163d019aa64ff55b22149d7179a8` | `113025843134787251` (≈ 9,765.4 AERO / day) | 1789603200 (2026-09-17) | live | `4866057281767` | 4.48 | 6.15 % / 19.41 % / 98.69 % |
| `aero-usdc-weth-5` | `0xf33a96b5932d9e9b9a0eda447abd8c9d48d2e0c8` | `395705710963192131` (≈ 34,189.0 AERO / day) | 1789603200 (2026-09-17) | live | `14724958676260069756` | 5.94 | 3.93 % / 12.42 % / 63.13 % |
| `aero-weth-cbbtc` | `0x41b2126661c673c2bedd208cc72e85dc51a5320a` | `97932138830729886` (≈ 8,461.3 AERO / day) | 1789603200 (2026-09-17) | live | `236247594590505401` | 25.05 | 4.33 % / 13.32 % / 70.21 % |
| `aero-weth-link` | `0xd66c27ec3c0dfcd20678ff5f5c3cbb6ede033b92` | `8919467888046610` (≈ 770.6 AERO / day) | 1789603200 (2026-09-17) | live | `14560466473061927093701` | 25 | 26.39 % / 83.35 % / 423.69 % |
| `aero-usdt-usdc` | `0xbd85d45f1636fceb2359d9dcf839f12b3cf5af3f` | `240675878787964` (≈ 20.8 AERO / day) | 1789603200 (2026-09-17) | live | `4057662150871269` | 0.09 | 0.00 % / 0.00 % / 0.01 % |
| `cbeth-weth` | `0xf5550f8f0331b8caa165046667f4e6628e9e3aac` | `5390865703388402` (≈ 465.8 AERO / day) | 1789603200 (2026-09-17) | live | `10158957826336983034926643` | 0.65 | 0.00 % / 0.01 % / 0.05 % |
| `aero-aero-weth` | `0xde8ff0d3e8ab225110b088a250b546015c567e27` | `151916281777765901` (≈ 13,125.6 AERO / day) | 1779926400 (2026-05-28) | LAPSED | `3010492983052584166390` | 30 | 0.00 % / 0.00 % / 0.00 % |
| `aero-aero-cbbtc` | `0x2b74b62c564456c48055bd515a62594742b3f545` | `37554462218874000` (≈ 3,244.7 AERO / day) | 1789603200 (2026-09-17) | live | `1132942732640778303` | 7.5 | 11.67 % / 36.85 % / 187.32 % |
| `aero-cbzec-usdc` | `0x8779e34e5d38358b0cb957c553b40cc1208c81fb` | `7140520125989201` (≈ 616.9 AERO / day) | 1789603200 (2026-09-17) | live | `14816700185765` | 20 | 1.06 % / 3.34 % / 16.99 % |

What moved since the 2026-08-31 words the previous model used: the AERO price rose 18 %, but the
gauges of the three calibrated pools pay far less to a marginal staker — cbBTC/USDC sheltered
14.13 → **6.15 %** gross, WETH/USDC sheltered 7.63 → **3.93 %** (now below the borrow before any
drag), WETH/cbBTC steady 8.32 → 13.32 % — and **the cbZEC/USDC gauge has an emissions vote for the
first time** (none on 2026-09-10, Addendum 8): 1.06 / 3.34 / 16.99 % gross at the three widths on
about $0.97 M of pool TVL, refused below the borrow at the two wider widths and for lack of a σ at
the narrowest. AERO/WETH's epoch is still the one that ended 2026-05-28. The model's verdict on
these words is `RISKS.md` §14.

## Addendum 13 — slice A3, 2026-09-12: the USDC borrow curve and pool liquidity on Aave v3 Base, read live at block 51,227,701 (20:25:49 UTC)

Read with `cast` against `https://base-rpc.publicnode.com`, for the forecast's two new numbers — the
borrow rate AFTER a borrow of a given size, and the "cannot fund" hard-refusal (BUILD-PLAN-2026-09-12
§2 item 2, step A3). Raw words are in `services/yield/samples/aave-usdc-reserve-2026-09-12.json`; the
live service reads the same calls every sample (`services/yield/src/sources/aave.ts`) and the demo
forecast (`samples/demo-forecast.json`) is evaluated on this file. Abbreviations: APR = annual
percentage rate; bps = basis points (0.01 %).

| Read | Value |
|---|---|
| `PoolDataProvider.getInterestRateStrategyAddress(USDC)` | `0x86AB1C62A8bf868E1b3E1ab87d587Aba6fbCbDC5` — `DefaultReserveInterestRateStrategyV2`, code 4,038 bytes; the address is read every sample, never pinned |
| `strategy.getInterestRateDataBps(USDC)` | optimal usage **9000** bps, base **0**, slope 1 **470** bps (4.70 %), slope 2 **1000** bps (10 %); the ray getters agree (`getOptimalUsageRatio` 9e26, slopes 4.7e25 / 1e26) |
| `getReserveData(USDC)` — totalAToken / totalVariableDebt | **182,806,571.520498** / **158,038,067.327137** USDC (words 2 and 4); stable debt 0; accrued to treasury 1,025.51 (scaled) |
| `getReserveData(USDC)` — variableBorrowRate / liquidityRate | **4.5146 %** / 3.5126 % (ray words 45146359479383945382496577 / 35126312304323992397609966) |
| `getReserveConfigurationData(USDC)` | decimals 6, LTV 7500, LT 7800, bonus 10500, reserve factor **1000** bps |
| `getReserveTokensAddresses(USDC)` aToken; its USDC balance | `0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB`; **24,769,842.218084** USDC available |

**What the curve says, checked against the live word.** Utilisation U = debt ÷ supplied =
158,038,067.33 ÷ 182,806,571.52 = 86.45 %, under the 90 % kink, so the rate is
0 + 4.70 % × 0.8645 ÷ 0.90 = **4.5147 %** against the live **4.5146 %** — the 0.0001-point gap is the
denominator: the strategy uses the virtual balance + debt (24,769,842.22 + 158,038,067.33 =
182,807,909.55), which is `totalAToken` plus the treasury accrual, 0.0007 %. Above the kink the rate is
4.70 % + 10 % × (U − 0.90) ÷ 0.10: 14.70 % at 100 %. A $1 M borrow moves utilisation by 0.55 points and
the rate by ≈ 0.03 points; a $100 M borrow (more than the pool's cap for this product by orders of
magnitude) would land at 97.2 % and ≈ 11.9 %. Available to lend from the totals: 24,768,504.19 USDC
(the aToken balance less the accrual); the forecast refuses a borrow above it as `pool_cannot_fund`.

Not read here, probe before use: the Morpho Blue markets' `AdaptiveCurveIRM` rate after a borrow (the
forecast's "after" rate is Aave-only in A3; `MorphoBlueVenue` positions get today's rate with the
basis named), and whether Aave's `reserveFactor` applies to the borrow side (it does not — it is the
protocol's share of the supply-side interest, and the borrow rate above is what the borrower pays).

## Addendum 14 — the top ledger re-read at block 51,226,072, 2026-09-12 (19:31:31 UTC), read-only

**Why.** After slice K the demo carried two dated reads: the market snapshot from 2026-09-05 (4.828 % borrow,
0.012 % / 1.843 % supply, the 2026-09-05 prices) and the yield gate from the 2026-09-12 sample (4.5174 %). The
snapshot is now the sample's own block, so the web demo, the prototypes and the model quote one set of digits.

**How.** `scripts/ledger-read.sh <rpc> <block>` (committed the same evening) — `cast call --block 51226072` /
`cast code` calls, one per line and paced 0.4 s, against
`https://mainnet.base.org` (`https://base-rpc.publicnode.com` refuses pinned-block calls without a token — HTTP 403
"Archive requests require a personal token" — and `mainnet.base.org` rate-limits bursts, hence the pacing). No key,
nothing signed. A first pass at the tip (block 51,227,849, 20:30:45Z) is kept only for one observation: an hour after
the pinned read the cbZEC/USDC pool's tick was −24,181 and `liquidity()` 149,697,093,831 — the price had crossed the
−24,200 spacing boundary and the position holding most of the depth (L = 23,138,875,907,679 at the pinned block) was
out of range; the depth there is a few ticks wide. (Since 2026-09-13 the top section is generated by
`scripts/refresh-demo-snapshot.mjs` from `docs/research/ledger-read-<block>.json` and points here for it.)

**Raw words (block 51,226,072, chain 8453, timestamp 1,789,241,491).**

- Aave `getReserveData` liquidityRate / variableBorrowRate (ray, 1e27 = 100 %): cbBTC
  115,298,540,067,590,828,029,797 / 6,716,616,420,500,513,381,718,706 (`lastUpdateTimestamp` 1,789,241,353); WETH
  17,422,849,858,127,856,469,344,578 / 23,861,562,954,708,311,602,665,542 (1,789,241,361); USDC
  35,169,783,164,602,044,799,521,966 / 45,174,286,468,906,891,751,289,102 (1,789,241,465). Percent = ray × 100 / 1e27
  truncated at 1e-4 (`rayToPct`), the digits the table, the model and the demo carry. `getReserveConfigurationData`:
  cbBTC (decimals 8, LTV 7300, LT 7800, bonus 10750, reserve factor 5000), WETH (18, 8000, 8300, 10500, 1500), USDC
  (6, 7500, 7800, 10500, 1000), each collateral-enabled, borrowing-enabled, active, not frozen; `getPaused` false ×3;
  cbZEC: the call reverts.
- Chainlink `latestRoundData` (answer, `updatedAt`): BTC/USD 7,716,516,740,235 (1,789,241,265); ETH/USD
  252,038,469,819 (1,789,240,693); USDC/USD 99,986,476 (1,789,216,883); cbBTC/USD 7,714,083,271,370 (1,789,241,257).
  Answers are × 1e−8.
- Pyth `getPriceUnsafe(ZEC/USD)`: (103,519,851,737, 15,630,582, −8, 1,788,550,194).
- cbZEC/USDC pool: `slot0` sqrtPriceX96 23,621,847,466,826,436,891,048,482,815, tick −24,205, observation index 899,
  cardinality 2048 / 2048, unlocked; `liquidity()` 23,138,875,907,679; `fee()` 2000. Gauge `rewardRate()`
  7,140,520,125,989,201, `periodFinish()` 1,789,603,200.
- Compound USDC Comet `getUtilization()` 905,253,049,459,064,184 (90.53 %).
- `totalSupply()`: USDC 4,279,450,714,608,620; WETH 237,550,568,132,051,277,367,037; cbBTC 4,588,188,005,686; cbZEC
  131,186,968,779 (`multiplier()` 1,000,000,000,000,000,000); AERO 1,978,450,301,483,024,928,860,547,401.
- Code sizes (bytes): Morpho Blue 15,623; Permit2 9,152; GPv2Settlement 16,165; Pyth 680; cbZEC `0xef`.

**Where the digits went (same commit).** `web/lib/demo.ts` (`DEMO_SNAPSHOT_AT` 2026-09-12T19:31:31Z,
`DEMO_SNAPSHOT_BLOCK`, `DEMO_MARKET`, and the pool price the demo spot quote uses for cbZEC), `web/lib/copy.ts` (the
demo banner's date), `prototype/index.html` and `prototype/simple.html` `OIL_CHAIN_READ` (byte-equal), and the tests
that had typed the old digits (`web/test/wizard.test.ts`, `model-numbers.test.ts`, `e2e/demo-flow.spec.ts`,
`prototype/test/verify-*.mjs`), which now derive them from the snapshot object instead.

## Addendum 15 — CCTP V2 on Base, 2026-09-13: where the facts live, and the fork run that used them

Circle's Cross-Chain Transfer Protocol (CCTP) V2 contracts on Base are recorded in `docs/VERIFIED-SOLANA-FACTS.md`
because the loop they serve is the Solana module's (BUILD-PLAN D6): **Addendum 1** (2026-09-12 20:10 UTC, block
51,227,239) for the three proxies, the fee API and the domain ids, **Addendum 3** (2026-09-13 03:11–03:16 UTC,
blocks 51,239,874 / 51,239,965) for the implementations behind the proxies, the verified ABIs, the message
byte layout and the Solana side. `script/Deploy.s.sol::BaseAddresses` mirrors four of them — TokenMessengerV2
`0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d`, MessageTransmitterV2 `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64`,
domain 6 (Base), domain 5 (Solana) — pinned by `test/Deploy.t.sol`.

**Fork run, block 51,222,568 (the suite's pin), `mainnet.base.org`, 2026-09-13:** `test/fork/BaseFork.t.sol`
`test_fork_cctpV2_theAccountsBurnLegBurnsNativeUsdcToASolanaRecipient` — the messenger's
`localMessageTransmitter()` is the recorded transmitter, whose `localDomain()` is 6 and `version()` 1;
`messageBodyVersion()` 1; `remoteTokenMessengers(5)` is Solana's TokenMessengerMinterV2 as bytes32; an
`OilskinAccount`'s approve → `depositForBurn(1,000 USDC, 5, recipient, USDC, 0, maxFee 2 USDC, 1000)` → approve-zero
burned 1,000 native USDC (FiatToken `totalSupply()` fell by exactly 1,000,000,000 base units) and emitted Circle's
`DepositForBurn` with our recipient and domain. Note for the next runner: `base-rpc.publicnode.com` does not
serve state at that block (the whole fork suite's `setUp` reverts there); `mainnet.base.org` does.

## Addendum 16 — a Chainlink ZEC/USD feed EXISTS on Base, read live 2026-09-13 at block 51,260,504 (14:39:15 UTC)

**This supersedes "There is no Chainlink ZEC/USD feed on Base" in the Chainlink section above and every
claim built on it** (`BASE-PIVOT-2026-09.md` §3b, `CBZEC-2026-09.md`, `docs/research/*`,
`packages/shared/src/base.ts` `CHAINLINK_ZEC_USD = null`). The founder supplied the proxy address on
2026-09-13; every line below was read read-only with `cast call` against `https://mainnet.base.org`.
No code depends on it yet — this addendum is the prerequisite, not the change.

| | Value |
|---|---|
| **Proxy (the address to integrate)** | `0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0` |
| `description()` | **"ZEC / USD"** — ZEC, **not** cbZEC (see the peg note below) |
| `decimals()` | **18** — every other Chainlink feed on Base in this file is **8** |
| `version()` | 6 |
| `phaseId()` | 1 |
| Underlying `aggregator()` | `0xb00e68fb3754EE8CC7B5F61348a2f09d53fB2e0e` (23,186 B) |
| Aggregator `typeAndVersion()` | **"DualAggregator 1.0.0"** — not the classic `AccessControlledOffchainAggregator` |
| Aggregator `minAnswer()` / `maxAnswer()` | 1 / 95,780,971,304,118,053,647,396,689,196,894,323,976,171,195,136,475,135 (≈9.578e52) — **effectively unbounded; the aggregator provides no usable circuit breaker** |
| `owner()` (proxy and aggregator) | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` |
| Live `latestRoundData()` | roundId 18446744073709552619 (phase 1, round 1003), answer **1,097,340,468,259,499,400,000** = **$1,097.3405** at 18 dp, `updatedAt` 1,789,310,019 → **336 s old** at the tip read (block 51,260,504, ts 1,789,310,355) |

**Provenance.** `owner()` on this proxy is the SAME address that owns all four Chainlink feeds this
file already verified (BTC/USD, ETH/USD, USDC/USD, cbBTC/USD — each re-read 2026-09-13 and each
`decimals() == 8`). The answer also matches the market price of ZEC at read time (~$1,096–1,102 from
two independent token trackers). That is the evidence it is genuinely Chainlink's, not a look-alike.

**Measured update cadence (rounds 996 → 1003, read one by one).** Gaps between `updatedAt`, newest first:
**1,350 s · 1,052 s · 1,110 s · 270 s · 270 s · 242 s · 3,090 s**. Prices across that window ran
$1,077.35 → $1,102.97, about a 2.4 % range, so the short gaps are deviation-driven and the long ones are
the quiet-market floor. **Largest gap observed: 3,090 s (51.5 min).** The heartbeat and deviation
threshold are NOT published by any getter on this contract and have NOT been read from a primary
source — do not type one.

**Correction, same day.** A first pass here proposed 6,180 s as a max-age bound, from the keeper's
`buildFeedPolicies` rule (`max(ceil(max gap × 2), 300 s)`) over that eight-round sample. The fork test
added in the same commit disproves it: at the pinned fork block 51,222,568 (2026-09-12T17:34:43Z) the
feed's latest round was round 967 at `updatedAt` 1,789,226,255, answer $1,142.3308 — **8,228 s old**,
longer than the largest gap the sample contained. The sample was drawn from an active window and does
not bound the quiet-market cadence. No max-age is pinned anywhere in the tree as a result: it is a
deploy-time parameter of `ChainlinkOracleAdapter`, and choosing it needs either Chainlink's published
heartbeat or a measurement over a much longer window.

**Three things that must be true of any integration.**

1. **18 decimals, not 8.** Every existing consumer here assumes 8 (`packages/shared/src/base.ts`
   `CHAINLINK_FEEDS` entries carry `decimals: 8`; the web's base-unit helpers; the Aave oracle path).
   The keeper's valuation already reads `decimals` from the feed and calls `normaliseTo8` on it, so it
   is safe by construction, but anything that assumes 8 is off by 10^10. This is the Moonwell cbETH
   failure class recorded in `docs/research/CAPITAL-AND-VENUES-2026-09.md` ($1.78 M of bad debt from an
   integrator using the wrong price basis).
2. **It prices ZEC, not cbZEC.** The wrapper peg and the B20 `multiplier()` are separate risks, exactly
   as they were under Pyth. The existing `PythOracleAdapter` design — price source plus an Aerodrome
   cbZEC/USDC TWAP cross-check plus a max-age bound, failing closed — carries over unchanged; only the
   price source would swap. `RISKS.md` §5 and `BASE-PIVOT-2026-09.md` §3b state the requirement.
3. **No circuit breaker from the aggregator.** `minAnswer`/`maxAnswer` are effectively unbounded, so the
   TWAP breaker and the staleness bound are the only protections. Do not rely on the feed to bound itself.

**Not yet known** (do not invent): the official heartbeat and deviation threshold; whether Chainlink lists
this feed in its public reference directory (the Base directory JSON did **not** contain any ZEC entry
when fetched on 2026-09-13, and a Blockscout contract search on Base surfaced only tokens); whether a
cbZEC/USD feed, as opposed to this ZEC/USD one, exists or is planned.

**Partly answered the same day — see Addendum 17.** A full-history read (1,000 rounds, 10.61 days)
measures the **deviation threshold at 0.5 %** and shows the feed publishes on deviation *only*: not one
heartbeat publication appears anywhere in that window, so the **heartbeat is longer than 17,920 s and
remains unmeasurable from history**. The eight-round sample above is superseded as a cadence estimate —
its 3,090 s "largest gap" was one draw from an unbounded quantity — while every other fact in this
addendum stands. The official heartbeat is still not known, and no max-age is pinned anywhere.


---

## Addendum 17 — what the Base Chainlink feeds' own history says about staleness (2026-09-13)

Read read-only on 2026-09-13 with `scripts/feed-cadence.mjs` (one `latestRoundData` plus one
`getRoundData` per round, batched, against `https://base-rpc.publicnode.com`; the script refuses to
report a distribution if any round in the range failed to read, because a gap measured across a
missing round is a fiction). Addendum 16 left one question open — the ZEC/USD feed's max-age — and
answering it properly meant reading whole histories rather than the eight rounds sampled there.
**Nothing here is taken from a document; every number is a `getRoundData` answer.**

A Chainlink feed publishes on **two** triggers: a **deviation threshold** (the price moved by more
than X % since the last on-chain answer) and a **heartbeat** (this long has passed regardless).
Only the heartbeat is a liveness bound. Neither is exposed by a getter on these contracts.

| Feed | Rounds read | Span | Median gap | p99 gap | Largest gap | Heartbeat visible? |
|---|---|---|---|---|---|---|
| **ZEC / USD** `0x69e5…6ec0` | 1,000 (10–1009) | 10.61 days | 480 s | 5,408 s | **17,920 s (4.98 h)** | **No — none at all** |
| **ETH / USD** `0x7104…Bb70` | 600 (2270–2869) | 3.79 days | 360 s | 1,232 s | 1,232 s | **Yes — 1,232 s** |
| **cbBTC / USD** `0x07DA…f9D` | 600 (14115–14714) | 7.79 days | 1,230 s | 1,232 s | 1,236 s | **Yes — ~1,232 s** |

**How a heartbeat is told from a deviation publication:** by the price move that *ended* the gap. A
long gap closed by a near-zero move is the heartbeat firing; one closed by a threshold-sized move is
deviation-driven. ETH/USD has 459 publications of 599 under a 0.2 % move, cbBTC/USD 460 of 599, and
the longest gaps on both are the quiet ones — a clean heartbeat at **1,232 s (20 min 32 s)**.

### ZEC / USD publishes on deviation only, at 0.5 %, and has never shown a heartbeat

Of 999 consecutive publications, **999 moved the price by at least 0.333 %, and 998 by at least
0.50 %**. The single exception (round 38→39, +0.3332 % over 390 s) is what a threshold measured
continuously off-chain looks like when the price spikes past it and retraces before the round is
written. There is **no** near-zero-move publication anywhere in 10.61 days. Every one of the ten
longest gaps — up to 4.98 hours — ends on a move of about ±0.5 %.

Two things follow, and the second is the one that matters:

1. **The deviation threshold is 0.5 %.** Measured, not declared.
2. **The heartbeat was never reached, so it is strictly longer than 17,920 s — and its actual value
   cannot be obtained from this history at all.** The largest observed gap is a **lower bound** on
   the heartbeat, never an estimate of it. Addendum 16's largest-gap figure (3,090 s from eight
   rounds) and the 8,228 s round age seen at fork block 51,222,568 were both samples of the same
   unbounded quantity; this 17,920 s figure is a third, and a longer quiet market would produce a
   fourth.

### What this means for `ChainlinkOracleAdapter.maxAge` — still a decision, not a measurement

`maxAge` is an **immutable constructor parameter**; it cannot be changed after deployment, and the
contract cannot be deployed without it. Three ways to get a number, and **only the founder may pick
one** (rule 4 — this is a risk decision, not an engineering one):

1. **Chainlink's published heartbeat for this feed**, if it can be obtained. It is not in the Base
   reference-data directory (checked again 2026-09-13: still no ZEC entry) and not on any getter.
   The feed's `owner()` is the same address that owns the four Chainlink feeds this file already
   verifies, so an inquiry has somewhere to go.
2. **A longer measurement.** Re-run `scripts/feed-cadence.mjs` over a genuinely quiet market. The
   script says explicitly when no heartbeat publication appears in the sample, so it cannot
   accidentally hand back a volatility figure dressed as a cadence.
3. **A deliberate risk bound**, chosen and written down as such: how stale a ZEC price may be before
   `price()` should fail closed and freeze the cbZEC market, argued from the liquidation math rather
   than from the feed's behaviour. Note which way the error cuts: **too tight and `price()` reverts
   in a quiet market, freezing borrows and liquidations on a healthy market; too loose and a
   genuinely stalled feed is trusted.** The Aerodrome cbZEC/USDC TWAP cross-check bounds the second
   failure but not the first.

**No number is written anywhere in the tree.** `ChainlinkOracleAdapter` is deployed by no script and
referenced by no deployment; cbZEC stays registered-disabled (D3), so nothing is blocked by the gap
except the adapter's own deployment.

### The keeper's staleness probe was measuring the wrong thing (finding FEED-MED-1)

The keeper derives each feed's bound as `max(largest gap in the last 6 rounds) × 2`
(`agent/src/engine/feeds.ts`). Six rounds sampled while a market is moving contain **only**
deviation-driven gaps, so the bound lands under the feed's own heartbeat and every heartbeat
publication then reads stale. Replaying the rule over the histories above, at every possible
start-up point:

| Feed | Probe | Bound below the feed's heartbeat | Share of wall clock reading STALE (median / p90) |
|---|---|---|---|
| ETH / USD | 6 rounds | **34.7 %** of start-ups | 0.00 % / **59.04 %** |
| ETH / USD | 24 h window, cap 120 | 1.7 % | 0.00 % / **0.00 %** |
| cbBTC / USD | 6 rounds | 1.8 % | 0.00 % / 0.00 % |
| cbBTC / USD | 24 h window, cap 120 | 0.0 % | 0.00 % / 0.00 % |
| ZEC / USD | 6 rounds | 98.0 % (of its largest real gap) | **15.10 %** / **49.86 %** |
| ZEC / USD | 24 h window, cap 120 | — | 1.28 % / 4.48 % |

cbBTC/USD is nearly immune only because its median gap (1,230 s) is already its heartbeat — the
asset moves enough to publish on deviation at almost exactly the heartbeat's pace. ETH/USD, whose
median gap is 360 s, is not. The fix and its regression test are in `docs/AUDIT-2026-09-13.md`
Part 2; ETH/USD is a **wired, live** feed, so this was a real defect, not a forward-looking one.

### The bounds the fixed keeper actually derives on Base, run live

`CHAIN_ID=8453 node scripts/sepolia-feed-policy.mjs` — the keeper's own `buildFeedPolicies`, against
the live aggregators at **block 51,264,996 (2026-09-13T17:08:59Z)**, window 86,400 s, cap 120,
slack ×2, floor 300 s, fallback 10,800 s:

| symbol | max gap (s) | window covered (s) | rounds read | bound enforced (s) | source | round age at read | stale now |
|---|---|---|---|---|---|---|---|
| cbBTC | 1,232 | 86,748 | 72 | **2,464** | probe | 1,178 s | no |
| WETH | 1,232 | 86,628 | 101 | **2,464** | probe | 62 s | no |
| USDC | 86,418 | 86,418 | 2 | **172,836** | probe | 16,038 s | no |

Every row is a full `probe` — none fell to `probe-short` — and the whole startup costs **175
`getRoundData` reads** across the three feeds. Both movers now bound at 2,464 s (twice the measured
1,232 s heartbeat) rather than at twice whatever the last five minutes happened to look like, and the
pegged feed keeps its 172,836 s, which is what C-HIGH-2 was about.

## Addendum 18 — 2026-11-16: Aerodrome became Aero and its old gauges are dead; the engine did not follow; a Morpho market lists cbZEC

Read-only, `cast call` at "latest" against `https://mainnet.base.org`, blocks **58,212,481 → 58,213,735**
(2026-11-16 12:41–12:45 UTC), plus the two primary pages named below. Nothing in this addendum has been
built on yet; it records what the chain says now so that nothing is built on the September picture.

### 1 · Aerodrome's emissions stopped on 2026-10-22 00:00 UTC

Source: Aero's own upgrade hub, `https://aero.xyz/aero-upgrade/` (read 2026-11-16): "Aero launched
2026-10-22T00:00:00Z … Aerodrome and Velodrome emissions stop at epoch flip. New AERO emissions start",
"All gauges are deactivated and emissions have stopped", "Aerodrome and Velodrome pools stay live but
stopped receiving emissions at launch", and no deadline is given for moving liquidity.

The chain agrees. Aerodrome's Voter `0x16613524e02ad97eDfeF371bC883F2F5d6C480A5` at block 58,212,481:

| Pool | Gauge (`gauges(pool)`) | `isAlive(gauge)` | `periodFinish()` | `rewardRate()` (stale) |
|---|---|---|---|---|
| WETH/USDC `0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59` | `0xF33a96b5932D9E9B9A0eDA447AbD8C9d48d2e0c8` | **false** | 1,792,627,200 = 2026-10-22 00:00:00 UTC | 144,862,790,194,691,137 wei/s |
| cbZEC/USDC `0x0Fc47C17AF86078d809358db1b4db2DeBC988566` | `0x8779E34E5d38358B0cB957c553B40cC1208C81FB` | **false** | 1,792,627,200 | 87,603,976,614,180,049 wei/s |

`rewardRate()` still answers a non-zero number on both; it is the last epoch's rate and nothing is
streaming. Any reader that takes `rewardRate()` without `periodFinish() > now` overstates emissions by
the whole amount. The yield service already applies that test at sample time and again at serve time
(`services/yield/src/sources/gauges.ts`, `forecast.ts`, `server.ts`), so a live forecast prices these
pools at zero emissions; the recorded demo snapshot of 2026-09-13 predates the change and does not.

### 2 · Aero's contracts on Base (a separate deployment, a different gauge interface)

Addresses from Aero's docs, `https://app.aero.xyz/docs/security/` (read 2026-11-16), each probed:

| Contract | Address | Probe |
|---|---|---|
| AERO (new token) | `0x3f5bF3EdAc59d650D8fDf9657a71F2f904A3a4Ee` | code 3,513 B; `symbol()` = "AERO"; `totalSupply()` 2,143,136,240.76 |
| Voter | `0x49d7d4f17Ec56Ef8fA04E464AF5D1A4942CC31e6` | code 22,914 B |
| CLFactory (Base) | `0x9CB220581b91b0C83223012FE69688b92aD07a76` | code 9,547 B; `allPoolsLength()` 640; `tickSpacings()` = 1, 10, 50, 100, 150, 200, 250 |
| NonfungiblePositionManager | `0x4857DB576eE0e45F10525eC59527BfD10beeC60b` | code 24,516 B; `factory()` = the CLFactory above |
| SwapRouter | `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418` | code 10,060 B; `factory()` = the CLFactory above |
| CLGauge implementation | `0x89E91A960154b1ed6c093039a8F0725ab67D14E0` | Sourcify exact match, solc 0.7.6 |
| CLPool implementation | `0x1642634C8CB1C9f1B84c9a1a08534F8c3F4E89f8` | Sourcify match, solc 0.7.6 |

Pools found with `CLFactory.getPool(tokenA, tokenB, tickSpacing)` and each pool's own `gauge()`:

| Pair | Spacing | Pool | Gauge | `liquidity()` / `stakedLiquidity()` |
|---|---|---|---|---|
| WETH/USDC | 50 | `0x4A7af46bC8aBc00048c6c7920a1488DAF568366c` | `0x46a9dCa72D78366571bE583aa69C1DC16E6889fB` | 4.416e18 / 6.335e18 |
| WETH/USDC | 100 | `0x2A430bEbD2082d8e05D56d64DEDE8944279bbC24` | `0x14018f5AFaeCA44BB49d5036267d836723B57c91` | 1.158e18 / 1.067e18 |
| USDC/cbBTC | 50 | `0x42609aA1E58C5dD7E5a012DC74118fFf975F0Eac` | `0x74a30B3357121a822aDB91A539F4B11b5fb7cb3F` | 4.062e12 / 3.846e12 |
| USDC/cbBTC | 100 | `0x784E539F15Ca2D19449a6311c5dAb6cF37d8f1ba` | `0x4262b2d1415345b98E656a56c2f12cDBb1118539` | 1.418e13 / 1.414e13 |
| WETH/cbBTC | 1 | `0xeC3c3755b9DED4a2960ef50C9b48C1694CE274C2` | `0xAbb3fb6659e05847631896cB87A6D1b8bc0c6D8C` | 4.067e17 / 4.502e17 |
| WETH/cbBTC | 10 | `0xbB5507DaaE822ba89C4dA61BbfDf4b49a1666BAc` | `0x5b14d6D194E49330647eB4717010aDe1B1B3f8B5` | 2.588e18 / 2.232e18 |
| **USDC/cbZEC** | 200 | `0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C` | `0xCBa7452690663D6789C0115fe889C9da85Bf8c56` | 2.582e13 / 2.581e13 |

**The new gauge is not the old gauge.** `rewardRate()`, `periodFinish()` and `rewardToken()` all revert on
every gauge above. The verified CLGauge ABI has `deposit(uint256)`, `withdraw(uint256)`,
`emergencyWithdraw(uint256)`, `earned(address)`, `earned(address,uint256[])`,
`claimEmissions(address,address)`, `claimEmissions(address,address,uint256[])`, `settleGauge()`,
`stakedValues(address)`; the pool adds `rewardGrowthGlobalX128()`, `rollover()`, `settleToBlock()`,
`unstakedFee()` and has no `rewardRate()` either. So three things in this repository do not speak to
Aero as written: the yield service's emissions read (`SEL.rewardRate` / `SEL.periodFinish`), the
direct venue `SlipstreamLpVenue` (built against the Aerodrome gauge), and `AerodromeSwapAdapter`
(bound to the old SwapRouter `0xBE6D…18a5`, whose factory is the old `0x5e7B…809A`). How Aero's
per-pool emission rate is to be read is **not established** here — it needs the CLGauge and CLPool
sources read, not guessed.

### 3 · The MaxFi/Snuggle engine has not moved to Aero

Engine `0x7D27CDfBFcC878F7E7349e216d44204BFd2AFd55` at block 58,213,334: `poolIdsCount()` = **230**
(214 on 2026-09-07). All sixteen new entries (indices 214–229) answer `factory()` =
`0x33128a8fC17869897dcE68Ed026d694621f6FDfD` (Uniswap v3) with no reward adapter; several pair USDC or
WETH with **cbZEC** (`0xB200…b2EC`), e.g. index 215 pool `0x97F35d1E92795327614BE000cd18cba1Be2c1931`
(fee 3000) and index 229 pool `0x60661b315553EB81872deEA9a66d567Cf0CCd33B` (fee 3000). None names a pool
of Aero's CLFactory `0x9CB2…7a76`.

The three curated Aerodrome entries the product ships (`packages/shared/src/pools.ts`) are unchanged and
still `active`: `0xb1830be2…37e6` → pool `0x4e962BB3889Bf030368F56810A9c96B83CB3E778`, `0x0ea72f44…72a8`
→ `0xb2cc…DC59`, `0xc97cb5ca…c35f` → `0x70aCDF2Ad0bf2402C957154f944c19Ef4e1cbAE1`; all three pools answer
`factory()` = the old `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A`. **Consequence:** a deposit through
the engine into any curated Aerodrome pool is staked in a dead gauge — no emissions, and a staked
Slipstream position does not collect swap fees either. Until the engine lists Aero pools (or the
product integrates Aero directly), the only engine pools that can earn anything are the Uniswap v3
ones, which earn swap fees and have no emissions to price.

### 4 · A Morpho Blue market lists cbZEC as collateral

Morpho Blue `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb`, block 58,213,735, market id
`0xe458a501c1103ca3b256f2bcb45d223263fb34b6349d82675494ce3a94ce1327`:

| Field | Value |
|---|---|
| `idToMarketParams` loanToken / collateralToken | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` / cbZEC `0xB2000000000000000000008501b13360000cb2EC` |
| oracle | `0xa3CB2d7204F47a468B82C6fAb1CA9675e9F7A272` (code 2,598 B) |
| irm | `0x46415998764C29aB2a25CbeA6254146D50D22687` |
| lltv | 625000000000000000 = **62.5 %** |
| `market()` totalSupplyAssets / totalBorrowAssets | 3,936,805.64 USDC / 3,423,059.02 USDC (utilisation ≈ 86.9 %) |
| fee | 0 |
| oracle `price()` | 8.6796358e36; `BASE_FEED_1()` = `0xC4a161651546983083AeDDDEc5878A2eAf604890`; `BASE_FEED_2`, `QUOTE_FEED_1`, `QUOTE_FEED_2`, `BASE_VAULT` = zero; `SCALE_FACTOR()` = 1e16 |

Morpho's public API (`https://api.morpho.org/graphql`, read 2026-11-16 12:45 UTC) reports the same market
as `listed: true`, created at block 51,057,568, borrow APY 6.55 %. It also lists two small cbZEC markets:
`0x3b82e29f…bc10` (USDC loan, lltv 77 %, ≈ $13.7k supplied) and `0xce88294a…1c4f` (WETH loan, lltv 77 %,
≈ $1k supplied). Base's own page `https://www.base.org/markets/lending/usdc` shows cbZEC as collateral at
62.50 %.

**Not established:** who curates the market and which vaults supply it; what `BASE_FEED_1` is (it was
not probed — whether it is the Chainlink ZEC/USD feed of Addendum 16 or something else decides whether
the peg caveat there applies); the size a borrow can take before the 86.9 % utilisation moves the rate.
**What it changes:** BUILD-PLAN decision D3 keeps cbZEC disabled "until a Base lending market lists it".
One now does. Enabling cbZEC is still a registry decision for the founder and needs the oracle question
above answered first; the statement "no Morpho Blue market exists for it" is no longer true and the
product must stop saying it.

## Addendum 19 — 2026-11-22: how Aero's gauges pay, what they cost to leave, and how much the lending venues can lend today

Read-only. Source: Sourcify's verified sources for CLGauge `0x89E9…14E0` (exact match), CLPool
`0x1642…89f8`, NonfungiblePositionManager `0x4857…C60b` and SwapRouter `0x9Ee3…D418` (fetched
2026-11-22), and `cast call` at "latest" against `https://mainnet.base.org`, blocks
**60,630,835 → 60,632,701** (2026-11-22 03:02–03:08 UTC).

### 1 · Aero's concentrated-liquidity gauge, from its source

- **Licence.** Every Aero source file read is headed `LicenseRef-Dromos-Restricted-Use-1.0`, not an
  open licence. Calling the contracts is one thing; copying their source or interface files into this
  repository is another. Nothing was copied. Whether hand-written interfaces derived from the public
  ABI are within that licence is a question for the lawyer, not answered here.
- **Staking.** `deposit(tokenId)` (caller must own the NFT and have approved the gauge; the stake is
  credited to the caller) and `depositFor(tokenId, owner)`. The gauge takes the NFT, collects the
  position's fees to the owner, and calls `pool.stake`.
- **Leaving.** `withdraw(tokenId)` — collects, claims or defers the position's emissions, unstakes
  and returns the NFT to the caller. `emergencyWithdraw(tokenId)` exists and is gated by the factory's
  `emergencyWithdrawEnabled()`, which reads **false**.
- **Emissions are minted on claim, not streamed from a balance.** `claimEmissions(account, recipient)`
  and `claimEmissions(account, recipient, tokenIds[])`; the gauge settles the pool, computes each
  position's share from `rewardGrowthInside`, and asks the LeafVoter to mint. There is no
  `rewardRate()`, `periodFinish()`, `rewardToken()`, `getReward(uint256)`, `earned(address,uint256)`,
  `depositTimestamp()` — the six gauge calls `contracts/src/interfaces/ISlipstream.sol` declares and
  `SlipstreamLpVenue` uses. `earned(address)` and `earned(address, uint256[])` replace the last.
- **Early-exit penalty, in blocks.** A claim or withdrawal within `minStakeBlocks` of the position's
  `depositBlock` forfeits `penaltyRate / 1,000,000` of the pending emissions. Read from the
  CLGaugeFactory `0xf437f62053ACB121665b8fDBfeA8F214FB8E589d`: `effectivePenaltyConfig(gauge)` =
  **(70 blocks, 1,000,000)** on all four gauges below — the whole pending amount, for about 14 s (first written here as 140 s at a 2 s block; corrected in Addendum 26)
  after each stake. `penaltyConfig()` = (75, 1,000,000); `maxMinStakeBlocks()` = 90,000. Every
  re-stake resets the clock, so a strategy that rebalances often forfeits what accrued in each window.
- **Referral cut.** `referralConfig(gauge)` = (zero address, 0) on all four: none today; it is an
  admin-settable share of every claim.
- **Emission cap.** `emissionCap(gauge)` is a per-gauge ceiling; a gauge whose cap is 0 also collects
  no fees for voters.

### 2 · The four pools, and how fast each is emitting

`gauge.voter()` = LeafVoter `0x382409fad8503FbCdbB27A4211551fa03e884078` on each;
`isActivated(gauge)` = true; `isGauge` = true. Pace measured as the change in
`LeafVoter.projectedCumulativeRewardShare(gauge)` over 65–107 s of wall clock:

| Pool (spacing) | Gauge | `emissionCap` (wei/s) | Measured pace (wei/s) | `fee()` / `unstakedFee()` (pips) | `stakedLiquidity` ÷ `liquidity` |
|---|---|---|---|---|---|
| WETH/USDC (100) `0x2A43…bC24` | `0x1401…7c91` | 244,472,104,361,815,674 | 244,472 e12 | 928 / 50,000 | 78 % |
| USDC/cbBTC (100) `0x784E…f1ba` | `0x4262…8539` | 269,665,049,324,978,899 | 228,453 e12 | 628 / 50,000 | 99.9 % |
| WETH/cbBTC (10) `0xbB55…6BAc` | `0x5b14…f8B5` | 463,509,138,202,568,067 | 463,509 e12 | 823 / 50,000 | 99.3 % |
| USDC/cbZEC (200) `0xE703…BD3C` | `0xCBa7…8c56` | 87,991,451,886,830,879 | 87,991 e12 | 2,084 / 50,000 | 99.9 % |

Three of four sit exactly at their cap; the cbBTC pool is under it. So a pool's emission rate can be
read on chain two ways — the cap, as an upper bound, and two reads of the projected cumulative share
a known time apart, as the measurement. **Inferred, not established:** that the share is denominated
in AERO wei (it is what `mintEmissions` is later asked to mint, and the caps read as plausible
per-second AERO amounts — 0.24 AERO/s ≈ 21,100 a day on WETH/USDC); and how the rate moves at an
epoch boundary under Aero's "Predictive Allocation". `fee()` is dynamic (928 pips = 0.0928 % at the
read), unlike Aerodrome's fixed per-pool fee.

### 3 · Call shapes that did not change

`NonfungiblePositionManager.mint` takes the same twelve-field tuple `ISlipstream.MintParams` declares
(`tickSpacing`, trailing `sqrtPriceX96`), `positions(tokenId)` returns the same twelve fields in the
same order, and `SwapRouter.exactInputSingle` takes the same eight-field tuple
`IAerodromeSwapRouter` declares. Only the addresses differ.

### 4 · The engine, again

`poolIdsCount()` = **251** (230 on 2026-11-16). Entries 230–250 pair USDC, WETH or cbBTC with further
`0xb2000…` tokens and all use the engine's two Uniswap position adapters (`0xCCBf…CED2`,
`0xca4c…Babd`) with no reward adapter; their pools' `factory()` was not read. Still nothing on Aero.
Aerodrome's WETH/USDC gauge still reads `isAlive = false`.

### 5 · How much the lending venues can lend, right now

| Venue | Collateral | Supplied | Borrowed | **Left to borrow** | Borrow rate | Read |
|---|---|---|---|---|---|---|
| Kamino ZCASH market (Solana) | bridged ZEC, 3,116.06 ZEC ≈ $2.37 M, max LTV 40 % | 942,300 USDC | 879,412 USDC | **≈ 62,900 USDC** | 14.89 % | Kamino API `/kamino-market/GBJ3…Eowd/reserves/metrics`, 03:08 UTC |
| Morpho Blue cbZEC/USDC (Base) | cbZEC, LLTV 62.5 % | 3,551,185 USDC | 2,925,173 USDC | **≈ 626,000 USDC** | not re-read | `market(id)`, block 60,632,701 |
| Aave v3 USDC (Base) | cbBTC, WETH | 179,783,059 USDC | — | **≈ 13,208,000 USDC** held by the aToken | not re-read | `getReserveData`, `balanceOf(aToken)`, same block |

The reserve addresses Kamino's API returns for this market (ZEC `6e8X…ezbH`, USDC `EW9v…wUZd`) are
the ones pinned in `packages/shared/src/solana.ts`. What limits a ZEC holder's borrow today is the
USDC other people have supplied to these two ZEC markets — about 690,000 USDC across both — not the
bridge and not Zcash's market value.

### 6 · CoW's vault relayer, read so that it can be pinned

`GPv2Settlement(0x9008D19f58AAbD9eD0D60971565AA8510560ab41).vaultRelayer()` =
**`0xC92E8bdf79f0507f65a392b0ab4667716BFE0110`** (code 4,590 B), the same answer from
`https://mainnet.base.org` at block 60,635,432 and `https://base-rpc.publicnode.com` at block
60,635,438 (2026-11-22 03:17 UTC). This is the spender of the spot page's approve. Until now the web
took it from whichever RPC it was talking to at the time, so a lying RPC chose the spender
(`AUDIT-2026-11-22.md` RT-6); with the address here it can be pinned and the runtime read kept only
as a cross-check that refuses on a mismatch.

## Addendum 20 — 2026-11-22: the cbZEC Morpho market's oracle, read for decision D18 (`MASTER-PLAN.md`)

Read-only `cast call` against `https://base-rpc.publicnode.com`, all at block **60,856,431** (timestamp
1795361661, 2026-11-22 ~15:34 UTC), plus Sourcify and Morpho's public API. This answers the "not
established" item in Addendum 18 §4. Nothing in code depends on it yet; cbZEC is still disabled.

| Subject | What was read |
|---|---|
| Market `0xe458a501…1327` on Morpho Blue | `idToMarketParams` unchanged from Addendum 18: USDC loan, cbZEC collateral, oracle `0xa3CB2d72…A272`, irm `0x46415998…2687`, lltv 62.5 %. `market()`: 3,516,395.88 USDC supplied, 2,927,466.00 borrowed, fee 0 |
| The oracle `0xa3CB2d7204F47a468B82C6fAb1CA9675e9F7A272` | Sourcify **exact match**: `MorphoChainlinkOracleV2`, solc 0.8.21. No `owner()` (the call reverts); every parameter is an immutable. `BASE_FEED_1` = `0xC4a16165…4890`; `BASE_FEED_2`, `QUOTE_FEED_1`, `QUOTE_FEED_2`, `BASE_VAULT`, `QUOTE_VAULT` = zero; both conversion samples 1; `SCALE_FACTOR` 1e16 |
| **The oracle does not check staleness** | Its source reads `(, int256 answer,,,) = feed.latestRoundData()` and requires only `answer >= 0`. `updatedAt` is ignored. A stalled feed is trusted at its last price |
| `BASE_FEED_1` `0xC4a161651546983083AeDDDEc5878A2eAf604890` | Sourcify: `EACAggregatorProxy` (solc 0.6.6), 9,571 bytes. `description()` "ZEC / USD", `decimals()` 18, `phaseId()` 2, `aggregator()` = `0xb00e68fb3754EE8CC7B5F61348a2f09d53fB2e0e` |
| Same aggregator as Addendum 16's proxy | `0x69e5BC49…6ec0` (Addendum 16) also returns `aggregator()` = `0xb00e68fb…2e0e`, the same answer (797.9534 USD) and the same `updatedAt` (1795361015, 646 s before the block). They are two proxies onto one aggregator; the round ids differ only in the phase prefix |
| The aggregator | `typeAndVersion()` "DualAggregator 1.0.0", `description()` "ZEC / USD". Not verified on Sourcify |
| Who can repoint the feed | Both proxies and the aggregator have `owner()` = `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b`, a 171-byte proxy answering `getOwners()` with 9 addresses and `getThreshold()` = 4. `proposedAggregator()` on the feed is zero |
| `price()` | 7.979534e36 = 797.9534 × 1e16 × 1e18: the feed's ZEC/USD answer scaled for 8-decimal collateral and 6-decimal USDC, nothing else |
| Who supplies the market | Morpho API (`markets(where:{uniqueKey_in, chainId_in})`): `listed: true`, no warnings, utilisation 83.3 %, borrow APY 6.50 %, one supplying vault: "Steakhouse High Yield USDC v1.1" `0xBEEFA7B88064FeEF0cEe02AAeBBd95D30df3878F` |

**What this means for D18, as engineering.**

1. The market prices **ZEC, not cbZEC**. There is no cbZEC leg and no peg check: if cbZEC traded below
   ZEC, or Coinbase paused it, the market would still value it at the ZEC price. Addendum 16's peg
   note applies in full.
2. The market's own oracle has **no staleness guard**. Addendum 17 found this feed publishes on a
   0.5 % deviation with no observed heartbeat. Oilskin's keeper and `ChainlinkOracleAdapter` can apply
   their own age bound to what they act on, but they cannot change what Morpho liquidates against.
3. The oracle is immutable; the feed behind it can be repointed by a 4-of-9 owner.
4. One vault supplies the market. If it withdraws, borrow liquidity goes with it (the "pool cannot
   fund" refusal covers the open; it does not cover a rate spike on an open loan).

**Not established:** who the nine feed owners are; whether `DualAggregator` changes how or when the
answer is published compared with the feeds in Addendum 17; the vault's allocation cap for this market;
the two small 77 % cbZEC markets of Addendum 18 were not re-read.

## Addendum 21 — 2026-11-22: which price sources exist for ZEC and cbZEC on Base

Read 2026-11-22 for the founder's question "what oracle gives a fresh price and a check on cbZEC".

| Source | What was read | How |
|---|---|---|
| Chainlink's Base feed directory | 197 feeds. One has ZEC in its name: **ZEC / USD**, proxy `0x69e5BC49…6ec0`, aggregator `0xb00e68fb…2e0e`, 18 decimals, deviation threshold **0.5 %**, heartbeat **86,400 s (24 h)**, category "medium". **There is no cbZEC feed.** The Morpho market's proxy `0xC4a16165…4890` (Addendum 20) is not in the directory | `https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json` |
| That feed's age when read | `updatedAt` was 646 s old at block 60,856,431 (15:34 UTC) and 405 s old at 21:39 UTC | `latestRoundData()` |
| Pyth's feed list | One feed matches ZEC: `Crypto.ZEC/USD`, id `0xbe9b59d1…bb24` (the id already in `packages/shared/src/base.ts`). **There is no cbZEC feed.** Its current price age was not measured today (the Hermes "latest" read returned no body) | `https://hermes.pyth.network/v2/price_feeds?query=ZEC` |
| cbZEC's own price | No oracle network publishes one. The only on-chain read of what cbZEC trades at is a pool: USDC/cbZEC on Aero `0xE703…BD3C` (Addendum 19) or the older Aerodrome pool | — |

**What follows.** A cbZEC price check has to be built from two reads: a ZEC/USD feed for the level,
and a cbZEC/USDC pool average for the peg. `ChainlinkOracleAdapter` (in the tree since 2026-09-13)
does exactly that and adds a maximum age. Chainlink's feed is pushed and can be up to its heartbeat
old in a flat market; Pyth's is pulled, so a transaction can carry a price seconds old, at the cost
of posting it (`PythOracleAdapter`). Neither prices cbZEC by itself.

## Addendum 22 — 2026-11-22/23: Base's L2 sequencer uptime feed, for `ChainlinkOracleAdapter`

Source: Chainlink's own list, <https://docs.chain.link/data-feeds/l2-sequencer-feeds>, the "BASE Mainnet" entry,
read 2026-11-22: proxy **`0xBCF85224fc0756B9Fa45aA7892530B47e10b6433`**. Chainlink documents the semantics:
`answer` 0 = the sequencer is up, 1 = down; `startedAt` = when the status last changed; `startedAt == 0` = a feed
not yet initialised (documented for Arbitrum only; the adapter refuses it anywhere).

Probed read-only at `https://mainnet.base.org`, block **61,101,561** (timestamp 1795410687): `cast code` non-empty;
`description()` = "L2 Sequencer Uptime Status Feed"; `decimals()` = 0; `latestRoundData()` = (roundId
18446744073709551636, **answer 0**, **startedAt 1782491507** (2026-06-26), updatedAt 1795368617, answeredInRound
18446744073709551636). A second independent read at block 61,100,424 agrees. The fork test
`test_fork_chainlinkSequencerUptimeFeedIsLive` read status 0, 12,922,610 s since the last change, on 2026-11-23.

`ChainlinkOracleAdapter` takes the feed and a grace period as immutable constructor parameters and refuses a price
while the sequencer is down, not initialised, or back up for less than the grace period. **The grace period has no
chosen value**: Chainlink's 3,600 s appears only as a worked example in their docs and is used only in tests. It is
a deploy-time choice beside `maxAge` (`BACKLOG.md` D-1).

## Addendum 23 — 2026-11-23: Pyth on Base after its August 2026 upgrade, read for decision D20

Read for the founder's choice of 2026-11-23 ("Pyth, posted per use" as the cbZEC entry guard's price,
`MASTER-PLAN.md` D20). Chain reads are read-only `cast` against `https://mainnet.base.org`; documentation
was read the same day by a fetch agent that returned the page for each claim.

| Subject | What was read | Source |
|---|---|---|
| Pyth Core on Base `0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a` | Proxy, 680 bytes; implementation slot → `0x30dc7D7cE20D5fE2b365cF23901eA327eB28a86f` (24,067 bytes, not verified on Sourcify); `version()` "1.4.6"; `singleUpdateFeeInWei()` **0**; `getValidTimePeriod()` 60 | chain, block 61,366,476 |
| Its ZEC/USD price on chain | `getPriceUnsafe(0xbe9b…bb24)` = 888.49063887 USD, publish time 1795121994 — **about 3.95 days old** at the read. No log from the contract in the 2,000 blocks before block 61,367,190 (about 67 minutes): nobody is posting prices to it on Base | chain |
| "Pyth Core Compatible" on Base `0xbC16aee6…72F5` | 177-byte proxy; its ZEC/USD price was published at 1787307805, about 94 days before the read; no log in the same 2,000 blocks | chain; address from `docs.pyth.network/pro/contract-addresses` |
| Pyth Pro on Base `0xACeA761c…F481` | 183-byte proxy; `getPriceUnsafe` with the 32-byte ZEC id reverts (Pyth Pro uses numeric feed ids, a different interface) | chain; same docs page |
| The August upgrade | "Pyth Network upgraded Pyth Core on August 26, 2026 at 16:00 UTC"; "Integrations kept their address"; "The Hermes API and the contract interface did not change"; for readers of Pyth Core on EVM, the action is "Nothing" | `docs.pyth.network/pro/pyth-core-upgrade` |
| Fees on chain | Governance proposal OP-PIP-128 (passed) set the update fee to zero on every EVM chain; "Passing `0` as `msg.value` to `updatePriceFeeds` is sufficient on every network" | forum OP-PIP-128; `docs.pyth.network/pro/on-chain-fees` |
| **Signed prices now need a key** | "Add an API Key to Hermes … Required for everyone who calls Hermes … Without it, requests fail with authentication errors." `hermes.pyth.network` and `pyth.dourolabs.app/hermes` serve the same API, key in an `Authorization: Bearer` header. Confirmed: `GET hermes.pyth.network/v2/updates/price/latest?ids[]=<ZEC id>` answered **HTTP 401 "unauthorized"** on 2026-11-22 and 2026-11-23; the feed list (`/v2/price_feeds`) still answers 200 | `docs.pyth.network/pro/pyth-core-upgrade`; direct read |
| **What a key costs** | Free plan: "No Pyth API access". Starter: **$500/month**, "Pyth API access with API Key", up to 1 s updates. Pro: "Starting at $2,500/month". A "no-credit-card API trial" exists; its length is not stated. `pyth.network/pricing` redirects to this page | `app.pyth.com/plans` |
| Governance | OP-PIP-132 ("Pyth Core Deprecation (EVM)", passed) repointed 33 EVM deployments at the upgraded data source and a Wormhole receiver with a 3-of-5 guardian set; "Legacy Pythnet updates stop verifying". Whether Base is among the 33 is not stated | forum OP-PIP-132 |

**Not established:** whether ZEC/USD is offered under a Starter key (the feed table did not render; the
plans page says "Access to all crypto symbols" without naming ZEC); the trial's length; whether a key's
terms allow serving signed prices to an app's end users.

**What follows for the guard.** Pyth can give a price seconds old, and the on-chain cost is zero, but
every entry needs a signed price fetched from Pyth's paid service by the web app (or a relay Oilskin
runs), so Oilskin would hold a subscription from the first user. The contract never sees the key.

## Addendum 24 — 2026-11-23: what the cbZEC guard's numbers rest on (Base block time, the pool's history, a month of peg readings)

Read-only `cast` calls on 2026-11-23, for the guard's proposed numbers in `MASTER-PLAN.md` §6.

### 1 · Base now makes a block every 0.2 seconds

| Read | Value |
|---|---|
| block 61,381,659 / 61,281,659 / 60,381,659 | timestamps 1795466707 / 1795446707 / 1795266707 — **0.2 s per block** over the last 1,000,000 blocks |
| block 51,260,504 (Addendum 16, 2026-09-13) to 61,381,968 | 10,121,464 blocks in 6,156,414 s — a 0.61 s average, so the change came between those dates (not pinned down) |

**Anything in this repository that converts blocks to time at 2 s per block is now ten times too long.**
Corrected in the same commit: `AERO-MIGRATION-2026-11-22.md` §2 item 4 (Aero's 70-block early-exit
window is about **14 seconds**, its 90,000-block maximum about **5 hours**).

### 2 · How far back the Aero USDC/cbZEC pool's price history reaches

Pool `0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C`, block 61,381,968 (timestamp 1795466769): `token0` USDC,
`token1` cbZEC; `slot0` observation index 458, **cardinality 900** (next 900). The oldest stored observation
(slot 459) is stamped 1795460919 — **5,850 s (about 97 minutes) of history**. `observe([300,0])`,
`observe([1800,0])` and `observe([3600,0])` answer; `observe([7200,0])` reverts `OLD`. A pool writes at most
one observation per block, so in the worst case (a trade in every block) 900 observations cover only
**180 s** at 0.2 s blocks; covering 1,800 s whatever the trading needs **9,000** observations
(`increaseObservationCardinalityNext`, callable by anyone, paid in gas once).

### 3 · A month of the pool against the ZEC/USD feed

At blocks 216,000 apart from 53,173,912 (2026-10-27 21:39 UTC) to 61,381,912 (2026-11-23 20:45 UTC) — 39
samples, unevenly spaced in time because the block time changed during the month — each sample read the
feed proxy `0x69e5…6ec0` `latestRoundData()`, the pool's `slot0()` and `observe([1800,0])`, and was kept
only when two providers (`base.drpc.org`, `mainnet.base.org`, `base-mainnet.public.blastapi.io`) returned
identical values. ZEC/USD ranged **723 to 1,336** over the month.

| Measure | Median | 90th pct | 95th pct | Largest |
|---|---|---|---|---|
| 30-minute pool average vs feed | 26 bps | 66 bps | 94 bps | **118 bps** (2026-10-27, feed 1,314.30, average 1,298.73) |
| pool spot price vs feed | 18 bps | 26 bps | 35 bps | **38 bps** |
| feed age at the sample | 718 s | 3,933 s | — | 5,634 s |

The average sat both above and below the feed (−118 to +94 bps): the spread is the 30-minute average
trailing a moving price, not cbZEC trading away from ZEC; spot never left 0.38 %.

**A reading to distrust.** One `latestRoundData()` from `mainnet.base.org` at block 61,165,394 returned all
zeros; three providers, and the same one on a second try, returned 792.9945 USD for that block. A scan that
takes one provider's answer can record a zero price that never existed.

## Addendum 25 — 2026-11-26: every curated pool's tick spacing, pinned for the web's swap route

Read for Next up 8 (RT-20261124-22, web half): the web builds the unwind's `routeData` from the pool's tick
spacing, so the spacing is now pinned in `packages/shared/src/pools.ts` and the web refuses a read RPC that
answers otherwise. Read-only `eth_call` of `tickSpacing()`, `token0()`, `token1()` and `factory()` on each
`CURATED_POOLS` address, all at **Base block 62,654,381** (2026-11-26 19:27 UTC), `https://mainnet.base.org`.
WETH, USDC and cbBTC are the `BASE_TOKENS` addresses; the others are shortened here.

| Pool id | Pool | tickSpacing | token0 | token1 | factory |
|---|---|---|---|---|---|
| uni-weth-usdc-5 | `0xd0b53d9277642d899df5c87a3966a349a798f224` | 10 | WETH | USDC | Uniswap v3 `0x3312…fdfd` |
| aero-cbbtc-usdc | `0x4e962bb3889bf030368f56810a9c96b83cb3e778` | 100 | USDC | cbBTC | Slipstream `0x5e7B…809A` |
| aero-usdc-weth-5 | `0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59` | 100 | WETH | USDC | Slipstream `0x5e7B…809A` |
| uni-cbbtc-weth-30 | `0x8c7080564b5a792a33ef2fd473fba6364d5495e5` | 60 | WETH | cbBTC | Uniswap v3 `0x3312…fdfd` |
| uni-usdc-weth-30 | `0x6c561b446416e1a00e8e93e221854d6ea4171372` | 60 | WETH | USDC | Uniswap v3 `0x3312…fdfd` |
| uni-usdc-cbbtc-30 | `0xec558e484cc9f2210714e345298fdc53b253c27d` | 60 | USDC | cbBTC | Uniswap v3 `0x3312…fdfd` |
| aero-weth-cbbtc | `0x70acdf2ad0bf2402c957154f944c19ef4e1cbae1` | 100 | WETH | cbBTC | Slipstream `0x5e7B…809A` |
| aero-weth-link | `0x72be417afb0abea66913141c605d313bb389b59c` | 100 | WETH | LINK `0x88fb…e196` | Slipstream `0x5e7B…809A` |
| aero-usdt-usdc | `0xa41bc0affba7fd420d186b84899d7ab2ac57fcd1` | 1 | USDC | USDT `0xfde4…9bb2` | Slipstream `0x5e7B…809A` |
| cbeth-weth | `0x47ca96ea59c13f72745928887f84c9f52c3d7348` | 1 | cbETH `0x2ae3…ec22` | WETH | Slipstream `0x5e7B…809A` |
| aero-aero-weth | `0x82321f3beb69f503380d6b233857d5c43562e2d0` | 200 | WETH | AERO `0x9401…8631` | Slipstream `0x5e7B…809A` |
| aero-aero-cbbtc | `0xdfe5f275020def30993f042174fc2d335678b626` | 200 | AERO `0x9401…8631` | cbBTC | Slipstream `0x5e7B…809A` |
| aero-cbzec-usdc | `0x0Fc47C17AF86078d809358db1b4db2DeBC988566` | 200 | USDC | cbZEC `0xb200…b2ec` | second CL factory `0xf8f2…61Ef` |

Every pair matches its entry's `token0` / `token1` symbols. The three `uni-*` pools with a 0.30 % fee answer
60 and the 0.05 % one answers 10, as Uniswap v3 fixes per fee tier; the Slipstream pools answer the spacing
they were created with (Slipstream fees are dynamic, the spacing is not). `pools.test.ts` ties every pin to
this table.

## Addendum 26 — 2026-11-26: the rest of Aero's step-1 facts (who can change what, which token a claim pays, the USDC/cbZEC pool's price history)

Read for Next up item 7 (stage 2, D23–D25), `AERO-MIGRATION-2026-11-22.md` §4 step 1. Read-only. Sources:
Sourcify's verified sources (fetched 2026-11-26) for LeafVoter `0x3824…4078` (match), CLGaugeFactory
`0xf437…589d` (exact match, which carries `CLGauge.sol`), CLPool `0x1642…89f8` (match), CLFactory
`0x9CB2…7a76`, `DynamicSwapFeeHook` `0xC0ed…e434`, `ReceiptToken` `0x6CdD…EceE7`, `RootEmissionsHandler`
`0x8C37…22C3`, `LeafMessageOrchestrator` `0x7EA1…14fe`, `RootLocalAdapter` `0x8Daa…eE90` and
`RootMessageOrchestrator` `0x4F34…6194`; and `cast call` against `https://mainnet.base.org` at blocks
**62,656,465 → 62,659,585** (2026-11-26 19:34–19:45 UTC). Nothing was copied into this repository; every
source file read is headed `LicenseRef-Dromos-Restricted-Use-1.0` (D23).

**Correction to Addendum 19 §1.** Its "70 blocks … about 140 s" used a 2 s block. Base makes a block every
0.2 s (Addendum 24 §1), so the early-exit window is about **14 s**, and the factory's 90,000-block ceiling
about **5 hours**.

### 1 · The pool and gauge are clones of the verified code

`cast code` of the USDC/cbZEC pool `0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C` and its gauge
`0xCBa7452690663D6789C0115fe889C9da85Bf8c56` is the 45-byte EIP-1167 (minimal proxy) stub, pointing at CLPool
`0x1642634C8CB1C9f1B84c9a1a08534F8c3F4E89f8` and CLGauge `0x89E91A960154b1ed6c093039a8F0725ab67D14E0`. The
pool reads `token0` USDC, `token1` cbZEC (`decimals()` 8), `tickSpacing` 200, `gauge()` the gauge above,
`factory()` **CLFactory `0x9CB220581b91b0C83223012FE69688b92aD07a76`**. (Addendum 25's `aero-cbzec-usdc`
row is a different pool, `0x0Fc4…8566`, on the second Aerodrome-era factory; it is not this one.)

### 2 · Who can change what, and how fast

There is **no timelock** in front of any setter below: each takes effect in the transaction that calls it.
The holders are Safe v1.5.0 multisigs (`VERSION()`, `getThreshold()`, `getOwners()`); none has a module
(`getModulesPaginated` empty) or a transaction guard (guard slot zero), so nothing delays them either.

| Contract | Power | Holder |
|---|---|---|
| CLGaugeFactory `0xf437…589d` | `setPenaltyConfig` / `setMinStakeBlocks` (the early-exit window, up to the immutable `maxMinStakeBlocks` = 90,000 blocks ≈ 5 h; penalty rate up to 100 %) | **Safe A** `0x42255e3C2d0b71a0b006243148fdF1a71d054cE0`, 3 of 7 |
| | `setReferralConfig` (a share of every claim to a referral address, up to `maxShareCap` = 50,000 pips = 5 %, and the admin can raise that cap to 100 %) | Safe A |
| | `setDefaultCap`, `setEmissionCap(s)`, `setOperatorCapRange` | Safe A (`CAP_ADMIN_ROLE`) |
| | `setEmissionCap` within [`operatorMinCap` 1e14, `operatorMaxCap` 7.5e18] wei/s on a gauge whose cap is not 0 | `CAP_OPERATOR_ROLE`: Safe B `0xEC76fE4133d1CCe8b9194ed9F219De1Ba11576a0` (3 of 7, the same seven owners as Safe A) and `0x2Aa22bC3F8F77853aF0471baF2f1F1e339cac6C2`, an account whose code is an EIP-7702 delegation (`0xef0100…`) to a verified contract named `KeeperDelegate` `0x3ddc…bc8e` — an automated key |
| | `setEmergencyWithdrawEnabled` (opens `emergencyWithdraw`, which returns the position NFT — the non-fungible token that is the LP position — and pays **no** emissions) | Safe C `0x15Ad691083b3D31Ee0ad8664E606Febd62CD8892`, 4 of 7 (different owners) |
| LeafVoter `0x3824…4078` | `clearEmissionCap` (a gauge's cap to 0: it stops emitting, and its `collectFees` returns nothing), `setChainStatus` (Paused / Suspended / Sunset, below), adapter and registry config | Safe A (`EMERGENCY_COUNCIL_ROLE`, `CHAIN_STATUS_ROLE`, `GOVERNANCE_ROLE`, `ADAPTER_CONFIG_ROLE`, `FACTORY_REGISTRY_ADMIN_ROLE`; one member each) |
| CLFactory `0x9CB2…7a76` | `setPoolSwapHook`, `setDefaultSwapHook` (which contract sets every swap's fee, §4), unstaked fee | Safe A (`owner`, `swapFeeManager`, `unstakedFeeManager`) |

Read at block 62,656,465: `emergencyWithdrawEnabled()` false; `penaltyConfig()` (75, 1,000,000) and
`effectivePenaltyConfig(cbZEC gauge)` (70, 1,000,000); `referralConfig(cbZEC gauge)` (zero address, 0);
`maxShareCap()` 50,000; `DEFAULT_ADMIN_ROLE` has no member on either the gauge factory or the LeafVoter.

**What this means for a staked Oilskin position:** one 3-of-7 group can, without notice, stretch the window
in which leaving forfeits the pending emissions to about five hours, take up to 5 % (or, after raising the
cap, all) of every claim as a referral share, stop the gauge's emissions, change every swap's fee, or pause
claiming (§3). None of these touches the position's liquidity: the NFT and the tokens it holds always come
back on `withdraw`.

### 3 · What a claim pays, and when it can fail

- **The unit is AERO wei.** The gauge accrues a share from `LeafVoter.projectedCumulativeRewardShare`;
  `mintEmissions` mints that amount of `ReceiptToken` `0x6CdDa0E730744DC6fF67654B35350Adad05EceE7` to the
  `RootEmissionsHandler` `0x8C37F30F3c8fd48bEddb14086fa5148291D422C3`, which in the same transaction calls
  `LeafVoter.redeem` per recipient; that burns the receipt and, through `RootLocalAdapter` →
  `RootMessageOrchestrator` → root Voter `0x49d7d4f17Ec56Ef8fA04E464AF5D1A4942CC31e6` `processRedeem`, pays
  the same amount of the Voter's `TOKEN()` = **AERO `0x3f5bF3EdAc59d650D8fDf9657a71F2f904A3a4Ee`** ("Aero",
  18 decimals; not Aerodrome's AERO `0x9401…8631`), minted through Minter `0x5926…9C97`. Addendum 19's
  "inferred" unit is now read from source. Below `MIN_REDEEM_AMOUNT` (1,000,000 wei) a recipient's amount
  waits in the handler's `pendingRedeems` until its total reaches it.
- **A claim can revert; a withdrawal cannot be blocked by the mint.** `processRedeem` reverts
  `CeilingExceeded` when the root's mint headroom and the chain's donated buffer cannot cover the payout, and
  reverts while the chain is `Suspended`; `LeafVoter.mintEmissions` and `redeem` run only while the chain is
  `Active` (read: status 1) or `Sunset`. On Base the "transport" is the same-transaction local adapter, so
  the revert reaches the gauge. `claimEmissions` then reverts. `withdraw` wraps the mint in `try/catch`
  (`_claimOrDeferPositionEmissions`): on failure the emissions move to `deferredEmissions[account]`, claimable
  later by `claimEmissions`, and the NFT still comes back. A keeper or user close that withdraws first is
  never stopped by the reward side. One revert remains on every settle: the gauge factory relays each settle
  to a "gauge tape" in a gas-capped call (`clGaugeTapeGasLimit()` = 200,000) and requires `gasleft()` above
  that cap, so a transaction sent with too little gas reverts; an estimate-based gas limit covers it.
- **The rate.** A gauge accrues, per second, the lesser of what voters' allocations give it and its
  `emissionCap`. Allocations decay on a slope schedule walked in weekly segments (`WEEK`), and the cap applies
  per segment; a vote changes the rate when it lands, not only at the week boundary.
- **Staked liquidity earns emissions, not swap fees.** `CLPool.splitFees`: the staked share of each swap's
  fee, plus `unstakedFee` (50,000 pips = 5 %) of the unstaked share, goes to the gauge for voters
  (`collectFees`); an unstaked position keeps 95 % of its share. Emissions accrue to a position only while the
  pool's current tick is inside its range (`rewardGrowthInside`); while no staked liquidity is in range they
  roll over and are forfeited back to the LeafVoter.

### 4 · Every swap's fee comes from a hook Safe A chooses

`CLPool.swap` asks the factory's `getPoolSwapHook(pool)` (the pool's own hook, else `defaultSwapHook`) for the
fee before the swap and may charge a second fee after it (`SwapHookLib`; each capped at `_SWAP_FEE_CEIL` =
100,000 pips = **10 %**). The hook is an external call on every swap, so a hook that reverts stops swaps
through the pool. Read at block 62,658,363: `poolSwapHook(USDC/cbZEC)` zero, `defaultSwapHook()` =
**`DynamicSwapFeeHook` `0xC0ed888AfE87ed1AcF01D9f19bB850159e3ce434`** (code 15,623 B, verified). Its own
bounds: base fee and per-pool fee cap at most 50,000 pips (5 %) each, plus an "MEV tax" module (MEV = maximal extractable value)
(`mevTaxModule()` = `0x29F1…99a4a`) whose fee is added after the swap; every setter is `swapFeeManager`-only
(Safe A). For this pool: `customFee` 1,384 pips (0.1384 %, the same as the pool's `fee()`), `secondsAgo()` 120,
`defaultScalingFactor()` 0 (no dynamic surcharge by default), `defaultFeeCap()` 50,000. `tickSpacingToFee(200)`
= 20,000 pips is the factory's fallback when no hook answers. **For the venue and the keeper:** a close that
swaps through this pool can be charged up to 10 % by a change Safe A makes with no notice, so the venue's
slippage floor, not the fee read at quote time, is what bounds a close (relevant to Next up item 9).

### 5 · How fast the USDC/cbZEC gauge pays now

| Read | Value |
|---|---|
| `emissionCap(gauge)` | 885,609,942,315,678,143 wei/s at block 62,656,465; **894,015,359,026,374,996** at 62,657,278 and 62,659,585 (the cap moved between reads; the 2026-11-22 value was 87,991,451,886,830,879) |
| `projectedCumulativeRewardShare(gauge)` | 323,203,329,170,773,605,303,071 at block 62,657,278 (ts 1795721831); 323,248,552,732,951,385,704,670 at 62,658,778 (ts 1795722131); 323,272,823,728,956,861,925,029 at 62,659,585 (ts 1795722292) |
| Measured pace | **1.5075 × 10¹⁷ wei/s** over both windows (300 s and 161 s) — about 0.151 AERO a second, ≈ 13,000 AERO a day — **below** the cap, so allocations, not the cap, set the rate today (on 2026-11-22 it sat at its cap, 0.088 AERO/s) |
| `stakedLiquidity()` / `liquidity()` | 11,375,842,453,838 / 11,381,174,282,617 at block 62,658,778 (99.95 % staked) |

A forecast must take this rate as a reading that moves: the cap has changed at least twice since 2026-11-22 (once by about
10×), and an automated key holds the power to move it within the operator range (§2).

### 6 · The USDC/cbZEC pool's price history, for D24's preset widths

The pool keeps only minutes of its own history (Addendum 24 §2), so the series was rebuilt from pinned-block
reads: `slot0()` at 874 blocks about one hour of chain time apart, from block 52,886,771 (2026-10-21 06:08 UTC)
to 62,658,000 (2026-11-26 19:39 UTC), **36.56 days**, back to the pool's first hours (it has no code at block
52,884,971). Each sample's own block timestamp is kept; the spacing is 3,600 s except one 14,628 s gap where
the block time changed from 2 s to 0.2 s. Fifteen random samples re-read on `https://base.drpc.org` returned
identical values. Raw series: `docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json`. cbZEC ranged
**682.64 to 1,380.97 USDC** (first sample 1,259.47, last 715.99).

**Method.** A width of ±w means a range from p₀ ÷ (1 + w) to p₀ × (1 + w) around the price p₀ at the start
(symmetric in ticks: |tick − tick₀| ≤ ln(1 + w) ÷ ln(1.0001)). For each sample as a start, the share of the
following horizon the price sat inside, weighted by the real time between samples; "never left" is the share
of starts whose price stayed inside at every sample of the horizon. Hourly samples miss moves inside an hour,
so "never left" is an upper bound. Bounds snap to multiples of 200 ticks (about 2 %) on this pool.

| Width | 1 day: mean in range | 1 day: never left | 7 days: mean in range | 7 days: median | 7 days: worst | 7 days: never left |
|---|---|---|---|---|---|---|
| ±2 % | 48.0 % | 2.1 % | 21.6 % | 19.0 % | 0.6 % | 0.0 % |
| ±5 % | 79.3 % | 35.9 % | 46.7 % | 48.2 % | 0.6 % | 0.0 % |
| ±10 % | 95.2 % | 79.6 % | 69.6 % | 80.5 % | 1.2 % | 3.0 % |
| ±15 % | 99.1 % | 95.3 % | 79.4 % | 95.0 % | 7.1 % | 35.7 % |
| ±20 % | 99.9 % | 98.5 % | 85.2 % | 100.0 % | 22.6 % | 54.4 % |
| ±30 % | 100.0 % | 100.0 % | 93.9 % | 100.0 % | 53.0 % | 62.6 % |
| ±50 % | 100.0 % | 100.0 % | 99.9 % | 100.0 % | 97.0 % | 96.0 % |

850 starts for the 1-day horizon, 706 for 7 days. This is one month in which ZEC fell by almost half; it is a
reading of that month, not a forecast (D4). The widths are the ones read, not the presets: choosing those is
the venue item's, with this table as its input.

## Addendum 27 — 2026-11-26: what the Aero venue (Next up 7b-1) calls, read before the code depends on it

Read-only, for the plan approved 2026-11-26 (`MASTER-PLAN.md` 7b, D37). Sourcify's ABI JSON for CLGauge
`0x89E91A960154b1ed6c093039a8F0725ab67D14E0` (the ABI, not the source, per D23) and the sources named in
Addendum 26; `cast call` against `https://mainnet.base.org` at **block 62,668,608** (timestamp 1795724097,
2026-11-26 20:14:57 UTC) unless another block is named. **This block is the Aero fork tests' pinned block.**

### 1 · The gauge calls `SlipstreamLpVenue` will make (from the ABI)

| Function | Shape |
|---|---|
| `deposit(uint256)` / `withdraw(uint256)` | nonpayable; `withdraw` also collects the NFT's fees and claims or defers its emissions (Addendum 26 §3) |
| `claimEmissions(address account, address recipient, uint256[] tokenIds)` | nonpayable; caller must be `account` or approved by it; every id must be staked by `account`; also pays `deferredEmissions[account]`; with an empty list it needs `deferredEmissions[account] > 0` |
| `earned(address account, uint256[] tokenIds)` | view → `uint256` |
| `stakedContains(address, uint256)` / `stakedValues(address)` / `stakedLength(address)` | view (present on Aero's gauge, as on Aerodrome's) |
| `depositBlock(uint256)` | view → `uint256`, the block of the stake |
| `deferredEmissions(address)` | view → `uint256` |
| `nft()`, `pool()`, `voter()`, `gaugeFactory()` | view → `address` |

Absent: `getReward`, `rewardToken`, `rewardRate`, `periodFinish`, `depositTimestamp`, `earned(address,uint256)`.
The 40-function ABI also carries `emergencyWithdraw`, `depositFor`, `withdrawFrom` and claim approvals, which
the venue does not call.

Gauge factory `0xf437…589d`: `effectivePenaltyConfig(address)` → `(uint256 minStakeBlocks, uint256 penaltyRate)`
(rate in pips, 1,000,000 = 100 %), `emissionCap(address)` → `uint128`, `isGauge(address)` → `bool`. LeafVoter
`0x3824…4078`: `isActivated(address)` → `bool`; it has **no `isAlive`** (its ABI's function names were listed),
so the venue's old liveness read would answer "not alive" by reverting and never stake. No path in the
LeafVoter's source or its allocation library sets a registered gauge back to unregistered, and the LeafVoter is
not a proxy (Sourcify `proxyResolution.isProxy` false), so `forfeitEmissions` (which reverts only for an
unregistered gauge) cannot start blocking an existing gauge's `withdraw`.

### 2 · The pool, NPM and router agree

`CLPool.swap` calls `ICLSwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data)` (source lines
712, 718), so `SlipstreamPoolSwapAdapter` is unchanged; `slot0()` returns the same six fields
`IAerodromeCLPool` declares. NonfungiblePositionManager `0x4857DB576eE0e45F10525eC59527BfD10beeC60b` and
SwapRouter `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418` both answer `factory()` =
**`0x9CB220581b91b0C83223012FE69688b92aD07a76`**, the USDC/cbZEC pool's factory.

### 3 · The gauges, at the pinned block

| Pool (spacing) | Gauge | `isActivated` | `isGauge` | `emissionCap` (wei/s) | `effectivePenaltyConfig` | `nft()` |
|---|---|---|---|---|---|---|
| USDC/cbZEC (200) `0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C` | `0xCBa7452690663D6789C0115fe889C9da85Bf8c56` | true | true | 844,982,743,618,119,306 | (70, 1,000,000) | NPM above |
| WETH/USDC (100) `0x2A430bEbD2082d8e05D56d64DEDE8944279bbC24` | `0x14018f5AFaeCA44BB49d5036267d836723B57c91` | true | true | 135,111,297,343,367,338 | (70, 1,000,000) | NPM above |

`getPool(WETH, USDC, 50)` is a second WETH/USDC pool `0x4A7af46bC8aBc00048c6c7920a1488DAF568366c` (gauge
`0x46a9…89fB`). The fork tests use the spacing-100 pool: both tokens are ordinary ERC-20s, which a fork EVM can
move (cbZEC cannot be moved on a fork, Addendum 18's B20 note). The cbZEC gauge's cap has now read three
different values on this one day.

### 4 · The reward token, through the chain the deploy script will walk

`LeafVoter.ORCHESTRATOR()` `0x7EA1…14fe` → `adapter()` `0x8Daa…eE90` → `ROOT_MESSAGE_ORCHESTRATOR()`
`0x4F34…6194` → `VOTER()` `0x49d7d4f17Ec56Ef8fA04E464AF5D1A4942CC31e6` → `TOKEN()` =
**`0x3f5bF3EdAc59d650D8fDf9657a71F2f904A3a4Ee`** (AERO, "Aero", 18 decimals).

### 5 · Where AERO can be sold for USDC on Aero (read 2026-11-26, block ≈ 62,657,000)

`CLFactory.getPool(AERO, USDC, spacing)`: spacing 1 `0xb274…f863` (26 USDC, 2,668 AERO held), spacing 100
`0x422d…A1cF` (111,178 USDC, 1,618,498 AERO; `fee()` 163 pips), spacing 200 `0xD0Ac…6816` (3,141,712 USDC,
1,536,644 AERO; `fee()` 10,500 pips = 1.05 %); no AERO/USDC pool at 10, 50 or 2,000; one AERO/WETH pool, at
spacing 200 `0xc85D…C9B3`. The venue does not sell AERO (the owner's claim sweeps it to the wallet); this is
recorded for the forecast's AERO price and any later sale route.

## Addendum 28 — 2026-11-26: how the Slipstream SwapRouter refuses a fill under the minimum

Read for Next up 9 (the keeper keeps a leg a thin pool cannot absorb): the router must tell a PRICE refusal
from every other swap failure, so the verified SwapRouter's own minimum check was read, not assumed.
Read-only `eth_call` from `0x1111…1111` with a state override (WETH9 balance slot 3 and allowance slot 4 for
that sender, nothing sent), `https://mainnet.base.org`, Base block **62,681,992** (2026-11-26 20:59 UTC).

| Call on SwapRouter `0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5` | Answer |
|---|---|
| `exactInputSingle(WETH → USDC, tickSpacing 100, amountIn 1e18, amountOutMinimum 1e15)` | reverts `Error(string)` **"Too little received"**: data `0x08c379a0` · `…20` · `…13` · `546f6f206c6974746c652072656365697665640…` |
| the same with `amountOutMinimum` 0 (control, same block) | fills: **1,701.730724 USDC** for 1 WETH |

So the router's refusal is a plain `require` string, not a custom error. `StrategyRouter._isSlippageRefusal`
matches those revert bytes exactly (with the adapters' own `InsufficientOutput` and the direct adapter's
`PartialFill`); `KeeperThinPoolLeg.t.sol` pins the bytes, and the test mock reproduces them
(`MockAerodromeSwapRouter.setRealRevert`).


## Addendum 29 — 2026-11-27: the Aero USDC/cbZEC pool as the shared registry pins it, and each range preset's time in range

Read for MASTER-PLAN 7b-2 (D24, D37): the pool entry `aero-xyz-usdc-cbzec` in `packages/shared/src/pools.ts` and
the `AERO_DEX` block in `base.ts`. `cast call` against `https://mainnet.base.org` at **block 62,992,677**
(timestamp 1795788911, 2026-11-27 14:15:11 UTC). Read-only.

| id | pool | tickSpacing | token0 | token1 | factory |
|---|---|---|---|---|---|
| aero-xyz-usdc-cbzec | `0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C` | 200 | USDC `0x8335…2913` | cbZEC `0xB200…b2EC` | Aero CLFactory `0x9CB2…7a76` |

Same block: `fee()` = **1,384 pips** (0.1384 %, the hook's `customFee`, Addendum 26 §4; dynamic, so the yield
service reads it live), `gauge()` = `0xCBa7452690663D6789C0115fe889C9da85Bf8c56`, `nft()` =
`0x4857DB576eE0e45F10525eC59527BfD10beeC60b`, the values `Deploy.s.sol` pins (`packages/shared/test/base.test.ts`
checks the shared constants against that file).

### Time in range at the four presets

The presets are total tick spans of 976, 1,906 and 3,647 (`bpsFromHalfWidth` of 5, 10 and 20 %) and 5,000 (the
venue's cap, kept by the founder on 2026-11-26, D37). Measured by `services/yield/scripts/aero-time-in-range.mjs`
over Addendum 26 §6's series (874 hourly `slot0()` reads, blocks 52,886,771 → 62,658,000, 36.56 days) with the
range `SlipstreamLpVenue._centredTicks` would open around each start's tick: lower = floor(tick₀ − ⌊span/2⌋, 200),
upper = ceil(tick₀ + span − ⌊span/2⌋, 200), in range while lower ≤ tick < upper. The script first re-measures the
symmetric ±10 % row of Addendum 26 §6 and stops unless it matches it exactly (it does: 850 / 706 starts, 95.2 / 79.6
and 69.6 / 80.5 / 1.2 / 3.0). Output: `services/yield/samples/aero-time-in-range.json`.

| Preset (span) | 1 day: mean | 1 day: never left | 7 days: mean | 7 days: median | 7 days: worst | 7 days: never left |
|---|---|---|---|---|---|---|
| Narrow ±5.0 % (976) | 85.3 % | 47.5 % | 53.4 % | 58.3 % | 1.2 % | 0.0 % |
| Medium ±10.0 % (1,906) | 96.6 % | 85.4 % | 72.5 % | 86.9 % | 1.8 % | 11.5 % |
| Wide ±20.0 % (3,647) | 100.0 % | 98.8 % | 86.4 % | 100.0 % | 22.6 % | 55.1 % |
| Widest ±28.4 % (5,000) | 100.0 % | 100.0 % | 93.8 % | 100.0 % | 51.8 % | 64.4 % |

Higher than Addendum 26 §6's symmetric rows at the same nominal width because the venue snaps both bounds
outward, by up to 200 ticks (about 2 %) a side. "Never left" is an upper bound (hourly samples miss moves inside an
hour). One month in which ZEC fell by almost half: a reading of that month, not a forecast (D4).

### The gauge's pace, its cap, and the two prices the forecast reads (block 62,994,550)

`cast call` at **block 62,994,550** (timestamp 1795789285, 2026-11-27 14:21:25 UTC), and the share again at block
62,993,050 (timestamp 1795788985, 300 s earlier). Raw words: `services/yield/samples/aero-gauge-2026-11-27.json`,
which `services/yield/test/aero-gauge.test.ts` replays.

| Read | Value |
|---|---|
| LeafVoter `projectedCumulativeRewardShare(gauge)` (`0x768cb01a`) | 334,020,095,446,011,618,542,579 → 334,060,095,759,791,661,528,079 over 300 s: **133,334,379,266,809,951 wei/s** |
| CLGaugeFactory `emissionCap(gauge)` (`0x27a0100a`) | **133,327,707,844,190,255** wei/s, below the measured pace by 0.005 %, so the cap is the rate now (it read 894,015,359,026,374,996 on 2026-11-26, Addendum 26 §5: cut to about a seventh within a day) |
| LeafVoter `isActivated(gauge)` (`0xc9faa7c5`) | true |
| CLGaugeFactory `referralConfig(gauge)` (`0xab302544`) | (zero address, 0): no referral share |
| pool `fee()` | **1,409** pips (1,384 at block 62,992,677, six minutes earlier: the hook moves it) |
| pool `stakedLiquidity()` | 11,992,609,637,149 (of `liquidity()` 12,027,787,216,450) |
| pool `observe([1800, 0])` | mean tick −20,220.08 → **−20,221** rounded toward −∞: **755.34 USDC per cbZEC** (900 observations) |
| Aero's AERO/USDC pool `0xD0Acf293547457Fb4fE9eE32CA93e89497626816` (`CLFactory.getPool(AERO, USDC, 200)`; token0 AERO, token1 USDC) `observe([1800, 0])` | mean tick **−285,393**: **0.4038 USDC per AERO** (1,801 observations; `slot0` spot tick the same) |

The forecast source (`services/yield/src/sources/aeroGauge.ts`) takes the rate as min(pace, cap) less the referral
share, prices AERO and cbZEC from these two 30-minute means, and serves the gross in-range emissions APR per preset.
From these words with the anchor corroborated: **104.0 %** (±5 %), **52.6 %** (±10 %), **26.7 %** (±20 %), **18.9 %**
(±28.4 %), before the price-move drag the forecast subtracts (σ) and before Oilskin's fee — a reading of one block,
moved since by every vote, cap change and price move, not a forecast.

### σ, and a year with the range never re-centred (`services/yield/samples/aero-mc-calibration.json`)

`services/yield/scripts/aero-mc.py` over the same 874-sample series. **σ = 1.2923** a year: the zero-mean,
time-weighted estimate √(Σ r² ÷ Σ Δt) of the pool's log price between consecutive samples (1.1542 over samples a
day or more apart, the check against hourly noise). Zero-mean because the simulation is zero-drift: ZEC fell by almost
half in the month and that fall is not carried forward. Then the engine simulator's own core (`lpsim_core.simulate`,
moved out of `lp-sim.py` unchanged; `lp-sim.py`'s three outputs were re-run before and after the move and are identical
but for their timestamps), 6,000 paths, seed 7, one year hourly, the range kept as opened (D25):

| Preset (span) | Share of the year in range | Year-end LP value against holding the two tokens: mean | p10 | p90 |
|---|---|---|---|---|
| Narrow ±5.0 % (976) | 5.7 % | -47.8 % | -85.6 % | -9.2 % |
| Medium ±10.0 % (1,906) | 11.0 % | -47.1 % | -84.8 % | -7.3 % |
| Wide ±20.0 % (3,647) | 21.6 % | -46.0 % | -85.1 % | -4.7 % |
| Widest ±28.4 % (5,000) | 29.6 % | -45.0 % | -84.6 % | -3.6 % |

With a σ this high and no re-centring, every preset spends most of a simulated year out of range, and the
position ends the year far behind simply holding the two tokens it was opened with. At the 2026-11-27 rate, the
emissions earned in range do not make that up at any preset (the yield service serves both forms per preset in
`/v1/pools`). This is a one-year horizon at one volatile month's σ. Whether the product forecasts that horizon or a
shorter one is a question for the founder (MASTER-PLAN §6). A reading, not a forecast (D4).

**The same over 30 days** (the founder chose both horizons on 2026-11-27, D38). `lpsim_core.simulate` gained a
horizon argument that defaults to the year, and `lp-sim.py`'s outputs were re-run and are again identical; the year
cells above did not move. A 30-day return, not annualised:

| Preset (span) | Share of the 30 days in range | LP value against holding at day 30: mean | p10 | p90 |
|---|---|---|---|---|
| Narrow ±5.0 % (976) | 19.7 % | -13.9 % | -29.7 % | -1.1 % |
| Medium ±10.0 % (1,906) | 36.7 % | -12.6 % | -28.2 % | -0.5 % |
| Wide ±20.0 % (3,647) | 61.2 % | -11.1 % | -26.5 % | -0.3 % |
| Widest ±28.4 % (5,000) | 76.0 % | -9.7 % | -25.1 % | -0.2 % |

## Addendum 30 — 2026-11-27: the cbZEC wizard's reads, block 63,099,130

Read for MASTER-PLAN Next up 1 (the Base cbZEC wizard), before its code depends on them (rule 3). Read-only
`cast call` / `cast code` against `https://mainnet.base.org`, all at **block 63,099,130** (timestamp 1795810201,
2026-11-27 20:10:01 UTC); the market's `market()` and `idToMarketParams`, the oracle's `price()`, the pool's
`slot0()`, cbZEC's `multiplier()` and the feed's `latestRoundData()` were re-read at the same block on
`https://base-rpc.publicnode.com` and returned identical words (Addendum 24 §3 records one provider answering a
zero price). This also records the 2026-11-24 re-read the item quotes (block 61,874,329: params unchanged,
736.58 USDC per cbZEC, 542,910 USDC free, `multiplier()` 1e18), which until now was only in `MASTER-PLAN.md`.

### 1 · Every address has code

| Contract | Address | `cast code` |
|---|---|---|
| Morpho Blue | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` | 15,623 B |
| Market oracle (`MorphoChainlinkOracleV2`, Addendum 20) | `0xa3CB2d7204F47a468B82C6fAb1CA9675e9F7A272` | 2,598 B |
| Market IRM (interest rate model) | `0x46415998764C29aB2a25CbeA6254146D50D22687` | 2,323 B |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 1,852 B |
| cbZEC | `0xB2000000000000000000008501b13360000cb2EC` | 1 B, `0xef` (B20 native contract) |
| ZEC/USD proxy the oracle reads (`BASE_FEED_1`) | `0xC4a161651546983083AeDDDEc5878A2eAf604890` | 9,571 B |
| ZEC/USD proxy the code pins (`CHAINLINK_ZEC_USD`) | `0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0` | 9,571 B |
| Their aggregator | `0xb00e68fb3754EE8CC7B5F61348a2f09d53fB2e0e` | 23,186 B |
| Aero USDC/cbZEC pool | `0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C` | 45 B (EIP-1167 stub, Addendum 26 §1) |

### 2 · The market: params, id, totals

`idToMarketParams(0xe458a501c1103ca3b256f2bcb45d223263fb34b6349d82675494ce3a94ce1327)` = (loanToken USDC,
collateralToken cbZEC, oracle `0xa3CB…A272`, irm `0x4641…2687`, lltv **625,000,000,000,000,000** = 62.5 %),
unchanged since Addendum 18. `keccak256(abi.encode(loanToken, collateralToken, oracle, irm, lltv))` =
`0xe458a501c1103ca3b256f2bcb45d223263fb34b6349d82675494ce3a94ce1327`, the id.

| `market(id)` field | Raw | Read as |
|---|---|---|
| totalSupplyAssets | 3,606,824,640,991 | 3,606,824.64 USDC |
| totalSupplyShares | 3,564,351,999,964,586,930 | — |
| totalBorrowAssets | 3,087,063,867,389 | 3,087,063.87 USDC |
| totalBorrowShares | 3,046,659,289,337,916,574 | — |
| lastUpdate | 1795810061 | 20:07:41 UTC, 140 s before the block |
| fee | 0 | — |
| **Free to borrow** (supply − borrow) | 519,760,773,602 | **519,760.77 USDC**; utilisation 85.59 % |

**Differs from 2026-11-24:** free liquidity is 23,149 USDC lower (542,910 then).

### 3 · The price the market liquidates against

Oracle `price()` = **7,457,389,400,000,000,000,000,000,000,000,000,000** (7.4573894e36, USDC base units per cbZEC
base unit × 1e36) = **745.73894 USDC per cbZEC**; `BASE_FEED_1` `0xC4a1…4890`, `SCALE_FACTOR` 1e16, both
unchanged (Addendum 20). It is the feed's answer exactly, rescaled; it prices ZEC, not cbZEC (Addendum 20).
**Differs from 2026-11-24:** 736.58 then, +1.24 %.

At this price the market lends at most 745.73894 × 0.625 = 466.09 USDC per cbZEC (health factor 1.0); at the
1.25 floor, 372.87 USDC per cbZEC, before the venue's rounding and answer (b)'s margin.

### 4 · The Chainlink ZEC/USD feed

| Read | `0xC4a1…4890` (the oracle's) | `0x69e5…6ec0` (the code's) |
|---|---|---|
| `latestRoundData()` roundId | 36,893,488,147,419,111,701 (phase 2, round 8,469) | 18,446,744,073,709,560,085 (phase 1, round 8,469) |
| answer | 745,738,940,000,000,000,000 = **745.73894 USD** | same |
| startedAt / updatedAt | 1795805632 / **1795805645** (18:54:05 UTC) | same |
| Age at the block | **4,556 s** | same |
| `decimals()` / `description()` | 18 / "ZEC / USD" | 18 / "ZEC / USD" |
| `aggregator()` | `0xb00e…2e0e` | `0xb00e…2e0e` |
| `owner()` / `proposedAggregator()` | `0xf0Db7318A51a21C413CaDd4AbDC1E8a500fE5B1b` / zero | same / zero |

Aggregator `typeAndVersion()` "DualAggregator 1.0.0", `latestRound()` 8,469. Heartbeat and deviation were not
re-read (no getter exposes them): the deviation threshold is **0.5 %** (measured, Addendum 17; Chainlink's
directory, Addendum 21) and the directory's heartbeat is **86,400 s** (Addendum 21), never observed in the feed's
history (Addendum 17). The 0.5 % is the "one feed-deviation step" of the founder's answer (b).

### 5 · cbZEC itself (B20)

`decimals()` 8; `symbol()` "cbZEC"; `name()` "Coinbase Wrapped ZEC"; **`multiplier()` 1,000,000,000,000,000,000
= 1e18, unchanged** (answer (d)'s check passes at this block); `totalSupply()` 1,759,675,567,005 = 17,596.76
cbZEC. The web's B20 probe shape (`web/lib/b20.ts`), an `eth_call` of `transfer(self, 0)` from Morpho Blue as the
subject, returned `true`; Morpho Blue holds 1,219,917,744,167 = 12,199.18 cbZEC (69.3 % of supply). This says
nothing about any other address.

### 6 · The Aero USDC/cbZEC pool, for answer (e)

`token0()` USDC, `token1()` cbZEC, `tickSpacing()` 200, `factory()` `0x9CB2…7a76` (as Addendum 29); `fee()`
1,384 pips; `liquidity()` 8,591,858,756,339 (12,027,787,216,450 at block 62,994,550, Addendum 29: 28.6 % lower).

| Read | Value | USDC per cbZEC | Against the oracle |
|---|---|---|---|
| `slot0()` sqrtPriceX96 | 29,056,778,057,697,723,053,598,418,620 (tick −20,063; observation index 169, cardinality 900 / next 900) | **743.47** | −30.4 bps |
| `observe([1800, 0])` | tickCumulatives −76,274,139,613 → −76,310,283,045; mean −20,079.68, rounded toward −∞ **−20,080** | **744.77** | −13.0 bps |

Both inside Addendum 24 §3's month (spot against feed at most 38 bps; 30-minute mean at most 118 bps). Under
answer (e) the grant's cbZEC price line at this block is the pool's: 743.47 by spot or 744.77 by the 30-minute
mean — which pool reading (e) means is the item's to pin, not this addendum's.

**Not established:** the IRM's borrow rate at this block (not read); the supplying vault's cap for this market
(Addendum 20); the B20 probe for any address other than Morpho Blue.

## Addendum 31 — 2026-11-27/28: how Aave v3 and Morpho Blue bound a borrow, liquidate and warn

Read for the founder's question of 2026-11-27 ("lower the floor and the warning and selling points toward Aave and
Morpho") before any code or copy depends on these figures (rule 3). Read-only `cast call` against
`https://mainnet.base.org`; source code read at the commits named; a critic re-read the decision-relevant figures
(Base blocks 63,192,860 and 63,192,966). LTV = loan-to-value; LT = liquidation threshold; HF = health factor;
LLTV = liquidation loan-to-value (Morpho's single number).

### 1 · Aave v3 on Base: the reserves moved since this file's table (block 63,191,981, 2026-11-28 01:19:31 UTC — the block's timestamp 1795828771, corrected 2026-11-29 by RT-20261129-2)

`PoolDataProvider 0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A`.`getReserveConfigurationData`:

| Reserve | LTV | LT | Liq. bonus | 2026-09-13 (block 51,241,497, table above) |
|---|---|---|---|---|
| cbBTC | **81.00 %** | **84.00 %** | 6.0 % | 73.00 % / 78.00 % / 7.5 % |
| WETH | **81.00 %** | **84.00 %** | 5.0 % | 80.00 % / 83.00 % / 5.0 % |
| USDC | **0.00 %** | 78.00 % | 5.0 % | 75.00 % / 78.00 % / 5.0 % (USDC no longer backs new borrows) |

E-mode category 1 ("ETH correlated", `Pool 0xA238…d1c5`.`getEModeCategoryData(1)`): LTV 90 %, LT 93 %, bonus 2 %.
`POOL_REVISION()` = 12. **The table at the top of this file is stale from here on**; code that sizes against Aave
reads the reserve live, so nothing in the product used the old figures as constants.

A borrow at Aave's maximum opens at HF = LT ÷ LTV: **84 ÷ 81 ≈ 1.037** for cbBTC and WETH today (1.068 and 1.0375
in September).

### 2 · Aave v3: when and how much it liquidates (aave-dao/aave-v3-origin main @ 8305565)

- Liquidation only below HF 1: `ValidationLogic.sol:32` `HEALTH_FACTOR_LIQUIDATION_THRESHOLD = 1e18`, checked at :282.
- Half the debt per call: `LiquidationLogic.sol:43` `DEFAULT_LIQUIDATION_CLOSE_FACTOR = 0.5e4`; all of it at
  HF ≤ 0.95 (`:49` `CLOSE_FACTOR_HF_THRESHOLD = 0.95e18`), or when the reserve's collateral or debt is under $2,000
  (`:56` `MIN_BASE_MAX_CLOSE_FACTOR_THRESHOLD = 2000e8`); a partial liquidation must leave at least $1,000 of each
  (`:64`, `MustNotLeaveDust` at :302-323).
- The protocol never sells for the borrower: the only path is a third party's `liquidationCall` (a Sentinel grace
  period can delay it, :275-284).
- **Not established:** that the Base pool's deployed `LiquidationLogic` (revision 12) carries these exact constants;
  they are origin main's. A read against the library the Base pool links would settle it.

### 3 · Aave's own app (aave/interface main @ 181fc1d)

- HF colour: green at ≥ 3, orange from 1.1 to 3, red under 1.1 (`src/components/HealthFactorNumber.tsx:19-24`).
- A risk checkbox when a borrow would leave HF under 1.5; the Borrow button waits for it
  (`src/components/transactions/Borrow/BorrowModalContent.tsx:95-96, :210-231`).
- "Max" borrow: `src/utils/getMaxAmountAvailableToBorrow.ts:61-100` multiplies a user-limited max by 0.99 ("when
  the user is trying to do a max borrow", :65-69), so a max borrow opens a little above LT ÷ LTV, not at it. (The
  first reader called this interest-only; the critic's re-read of :65-69 and :99-100 is the one recorded.)

### 4 · Morpho Blue (morpho-org/morpho-blue @ f8631a27)

- A borrow is allowed while the position stays healthy after it: `Morpho.sol:258` (and `withdrawCollateral` :337)
  require `_isHealthy` (:515-537): `collateral × price ÷ 1e36 × LLTV ≥ debt (rounded up)`. **Entry at HF 1.0 exactly
  is allowed; any buffer is the interface's.**
- Liquidation the moment HF < 1 (:363); no close factor (any amount up to the whole debt in one call, :346-381); no
  grace period or auction; collateral at zero writes the rest of the debt off against suppliers (:390-402).
- Incentive (the borrower's cost): `LIF = min(1.15, 1 ÷ (1 − 0.3 × (1 − LLTV)))` (:365-369; `ConstantsLib.sol:11`
  `LIQUIDATION_CURSOR = 0.3e18`, :14 `MAX_LIQUIDATION_INCENTIVE_FACTOR = 1.15e18`). **cbZEC/USDC (LLTV 0.625):
  1 ÷ 0.8875 ≈ 1.1268, about 12.7 % of the debt repaid.** cbBTC/USDC and WETH/USDC (LLTV 0.86): ≈ 1.0438, about 4.4 %.
  LLTVs re-read at block 63,192,502.
- Pre-liquidation (morpho-org/pre-liquidation @ e7d06956, now under morpho-blue `src/periphery/pre-liquidation`,
  "no longer maintained" as a separate repo): an opt-in contract per borrower and market, deployed by
  `PreLiquidationFactory` with immutable `preLltv`, `preLCF1/2`, `preLIF1/2`; the borrower authorizes it on Morpho.
  It runs only while `preLltv < LTV ≤ LLTV`, with close factor and incentive rising linearly between the two
  (`PreLiquidation.sol:145-169`); bounds `preLltv < LLTV`, `preLCF1 ≤ preLCF2`, `preLCF1 ≤ 1`,
  `1 ≤ preLIF1 ≤ preLIF2 ≤ 1 ÷ LLTV` (:84-89). Morpho publishes no recommended parameters. help.morpho.org
  (article 12048871, fetched 2026-11-27, undated) says the app's Auto-Deleverage front end for it "is being sunset".
- Integrator guidance (docs.morpho.org/developers/blue/concepts/ltv/ and /liquidation/, fetched 2026-11-27; not
  re-read by the critic): cap borrows at "a Health Factor of 1.05 or higher" (an example) and alert "below … e.g.,
  1.1". The thresholds Morpho's own app uses are not documented.
- **Not established:** the PreLiquidationFactory address on Base; the docs example of preLLTV 83 % at LLTV 86 % (a
  search snippet of a page that now redirects).

### 5 · Third parties (not protocol practice)

DeFi Saver automates repayment on Aave v3 for a user-set ratio; on Base it acts only on debt over $500
(help.defisaver.com/automations/requirements-for-using-automation). A 105 % trigger / 110 % target for its
"Liquidation Protection" appears only in a secondary source (The Block research) and is **not established**.

### 6 · What this means against Oilskin's settings (derived, nothing changed)

Neither protocol has an entry floor above its own maximum, a keeper, or selling before liquidation; both liquidate
below HF 1. Oilskin's floor (1.25) and its four rungs (at the floor 1.23 / 1.16 / 1.09 / 1.05) are a layer the
protocols leave to the user or to third parties. On Base the keeper closes LP and repays; it never sells collateral. **Corrected 2026-11-29:** this addendum said a
hold-only position's rungs "can only notify"; the keeper repays from idle USDC in the account
(`agent/src/dispatch/policy.ts` `planAction`: NOTHING only when there is no LP value AND no idle USDC), so a hold
position is protected while its borrowed USDC stays in the account and the grant is live, and only notified once that
USDC is gone. On Solana Kamino's own LTV cap (40 % against LT 65 %,
VERIFIED-SOLANA-FACTS, read 2026-09-12, due a re-read) already keeps entries at HF ≥ 1.625.

## Addendum 32 — 2026-11-28: the ZEC/USD feed's whole history, and how far ZEC fell inside short windows

Read for MASTER-PLAN Next up 89 (lowering the floor and the rungs) before its tests and copy depend on it (rule 3).
Every round of the Chainlink ZEC/USD proxy `0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0` (phase 1, aggregator
`0xb00e68fb3754EE8CC7B5F61348a2f09d53fB2e0e`, 18 decimals): rounds 1–8,517, none missing, read with
`getRoundData((1 << 64) | n)` pinned to **block 63,410,836** (2026-11-28 13:29:02 UTC) on `https://mainnet.base.org`.
Rounds 6108, 6111 and 8517 were re-read by hand at the same block and matched to the wei. Stored as
`services/yield/samples/zec-usd-chainlink-base-rounds-2026-11-28.csv` (round, roundId, raw answer, updatedAt).

Sample: 2026-09-02 19:41:51Z → 2026-11-28 12:26:39Z, 86.70 days; first $807.47, high $1,679.97 (2026-09-26), low
$669.10 (2026-11-26), last $718.86. One regime: a strong rise, then a fall of about 60 %; no outage or depeg.

Publications: all but 6 of 8,516 moves are ≥ 0.5 % (none of the 6 is a heartbeat); one-step |move| p50 0.563 %,
p90 0.758 %, p99 1.264 %, max 3.899 %; largest single fall −2.66 % (round 3145).

Worst fall from a window's start reading (starts every 60 s; the feed held as a step function):

| Window | p50 | p90 | p99 | p99.9 | max | non-overlapping windows |
|---|---|---|---|---|---|---|
| 5 min | 0.00 % | 0.53 % | 1.14 % | 2.22 % | 4.88 % | 24,968 |
| 30 min | 0.00 % | 1.17 % | 2.84 % | 5.12 % | 8.78 % | 4,161 |
| 1 h | 0.52 % | 1.77 % | 4.23 % | 7.29 % | 10.75 % | 2,080 |
| 4 h | 1.15 % | 3.95 % | 7.72 % | 13.43 % | 16.58 % | 520 |
| 24 h | 3.93 % | 10.26 % | 17.07 % | 20.45 % | 21.57 % | 86 |

The worst 5-minute to 4-hour windows all sit in one event, 2026-11-10 ~13:00–17:00 UTC (≈ $1,196 → $997.71). Within
it, a position entered at HF 1.25 crossed the 1.05 emergency rung at round 6108 (16:33:30Z, $1,045.24) and HF 1.0
at round 6111 (16:35:59Z, $1,005.72): **149 s**. That position was entered before the event, at about $1,257 (an HF
of 1.0 at $1,005.72 means an entry price of $1,005.72 × 1.25); one opened at the event's start (~$1,196) never
reached HF 1.0. 149 s is the shortest 1.05 → 1.0 fall over EVERY entry in the series, which is why the speed gate
rests on it (the replay of every entry at every poll phase, `agent/test/emergency-reaction.test.ts`, finds the same
worst case; clarified 2026-11-29, RT-20261129-2). Tails above p99 rest on few independent windows and are not a
stress bound. This is ZEC only; BTC/USD and ETH/USD (Aave's cbBTC/WETH triggers), Morpho's own oracle proxy and
Kamino's Scope price were not measured.

## Addendum 33 — 2026-11-29: what bounds one keeper transaction on Base, and what one LP close costs

Read for Next up 32 (RT-20261124-23: strangers' dust LP positions padded the keeper's one emergency transaction
past any gas limit). Read-only throughout; nothing was signed.

1. **Per-transaction gas limit: 16,777,216 (2^24), enforced on Base mainnet since the Azul hardfork, live
   2026-05-28.** Sources, read 2026-11-29: Base's Azul execution-engine spec
   (`https://docs.base.org/base-chain/specs/upgrades/azul/exec-engine.md`: EIP-7825, a protocol-level maximum of
   16,777,216 per transaction, rejected during validation; deposit transactions exempt, they are bounded at
   20,000,000); the throughput page (`https://docs.base.org/base-chain/network-information/throughput-and-limits.md`);
   the configuration changelog (`…/configuration-changelog.md`: mainnet 2026-05-28 "reduced per-transaction gas
   maximum to 16,777,216", an earlier unstated maximum enabled 2025-09-17; Sepolia 2026-04-20); the Azul overview
   (`https://docs.base.org/upgrades/azul/overview`: Mainnet live 2026-05-28). On chain: ten blocks sampled every 5,000
   back from 63,928,912 — the largest non-deposit transaction gas limit was 11,708,061, none above 2^24.
2. **Block gas limit: 40,000,000** at block 63,928,912 (2026-11-29 18:15:58 UTC, `eth_getBlockByNumber`), as the
   throughput page states; it is set in the SystemConfig and can change without an upgrade. Not the binding limit.
3. **Simulation cap: op-geth's default `RPCGasCap` is 50,000,000** (`eth/ethconfig/config.go`, op-geth at
   `42cafb535f36`, 2026-04-06). An `eth_call` can therefore succeed on a plan the chain would refuse; the keeper's
   bound must come from (1), not from a simulation passing.
4. **Gas of closing staked Aero positions through `SlipstreamLpVenue.closeMany`**, measured on a fork at block
   62,668,608 (`contracts/test/fork/AeroCloseGas.t.sol`, `FORK_URL=https://mainnet.base.org`; the WETH/USDC pool at
   spacing 100 that `AeroFork.t.sol` uses, since cbZEC cannot trade in a fork EVM, Addendum 18): **1 id 892,882 gas;
   4 ids 2,221,847 gas** — **442,988 per additional id**, 449,894 of fixed cost in the venue call. Each id is a gauge
   withdraw, decrease, collect and burn, measured cold. Not measured: the router's own swap and repay around it.
   **Re-measured by CI, 2026-11-30** (run 46314221525, the same test and block, Foundry "stable" as
   `foundry-rs/foundry-toolchain` installed it, against 1.8.1 on the founder's Mac): **542,478 gas per additional id,
   571,016 fixed** — 22 % more per id. Which toolchain's gas schedule matches Base's post-Azul rules was not
   established; the bound below takes the higher reading. CI's Foundry is pinned to 1.8.1 from the same day (for the
   other suites' sake), so CI's fork test now reads the lower 442,988 again and no pinned toolchain reproduces the
   542,478 the bound rests on: the bound is the conservative one, and the fork test's assert (15 × per-id ≤ 2^23) has
   about 26 % headroom at the lower reading and 3 % at the higher.
5. **The keeper's bound, derived (Next up 32; tightened 2026-11-30): `MAX_CLOSE_IDS_PER_TX = 15`** = ⌊(16,777,216 / 2) /
   542,478⌋ (it was 18 = ⌊8,388,608 / 442,988⌋ until CI's reading): the ids
   take at most half the per-transaction limit at the higher measured per-id cost (≈ 8.14M gas), leaving the other half for
   the venue's fixed cost, the router's swap and repay, and the account's own overhead, none of which grows with the
   id count (the fixed cost and the swap are per pool call: one pool on the direct venue). Pinned by
   `agent/test/policy-dust-cap.test.ts`; `AeroCloseGas.t.sol` `test_fork_closeGas_keeperBoundHolds` fails if a
   re-measure puts 15 × per-id above half the limit. Not measured: the engine venue's (`SnuggleLpVenue`) close, whose
   ids count against the same 15 — its eight pools left the menu (D37), so no new position can be opened there.

## Addendum 34 — 2026-11-29: which reserves an Aave account uses as collateral, from the pool's own bitmap (Next up 106)

Read so the keeper can NAME collateral it does not track before counting it as worth zero (RT-20261124-9's fix,
`4756149`, and its review). Read-only `cast call` on `https://mainnet.base.org` at block **63,929,790**, plus Aave's
source (`github.com/aave-dao/aave-v3-origin`, branch `main`, read 2026-11-29; not pinned to a commit).

| Subject | What was read | Source |
|---|---|---|
| Pool `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` | code present; `getReservesList()` returns 15 assets: WETH `0x4200…0006`, `0x2Ae3…Ec22`, `0xd9aA…b6CA`, `0xc1CB…e452`, USDC `0x8335…2913`, `0x04C0…150A`, cbBTC `0xcbB7…33Bf`, `0x2416…Eea5`, `0x6Bb7…10Ee`, `0xEDfa…BEA0`, `0xecAc…11c1`, `0x60a3…db42`, `0x6370…814b`, `0x236a…794b`, `0x6609…00f5` | `cast call getReservesList()` |
| `getReserveAddressById(uint16)` | ids 0–14 return exactly the list above, in that order; id 15 returns `address(0)` (no gap in the list today) | `cast call` per id |
| `getUserConfiguration(address)` | answers a `uint256` bitmap (`0` for an address with no position) | `cast call` |
| The bitmap's layout | reserve slot `i`: bit `2i` = borrowing (`(data >> (i << 1)) & 1`), bit `2i + 1` = used as collateral (`(data >> ((i << 1) + 1)) & 1`) | `UserConfiguration.sol` `isBorrowing`, `isUsingAsCollateral` |
| Slot ↔ asset | `getReserveAddressById(id)` returns `_reservesList[id]`, the slot the bitmap indexes; `getReservesList()` compacts out empty slots, so its array index can differ from the slot once a reserve is dropped — map bits by `getReserveAddressById`, never by list position | `Pool.sol` |

**Not established:** a live account with a set collateral bit was not read here (the layout is the source's; the mapping
was checked against the reserve list only).

## Addendum 35 — 2026-11-29: the Slipstream CLFactory's `getPool` names each engine pool the product opens in (Next up 116)

Read-only `cast call` on `https://base-rpc.publicnode.com` at Base blocks 63,964,638 (the first three rows) and 63,978,525
(the pool rows). `getPool(address,address,int24)` on the CLFactory `0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A` (the
factory the Slipstream SwapRouter resolves on, Addendum 2026-09-06). Before this, `getPool` was on record only for the
second factory `0xf8f2…61Ef` (the Aero section above).

| Read | Answer |
|---|---|
| `getPool(WETH, USDC, 100)` | `0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59` (`ENGINE_POOL_WETH_USDC`) |
| `getPool(USDC, WETH, 100)` — arguments reversed | the same pool: the lookup is symmetric in the two tokens |
| `getPool(WETH, USDC, 7)` — a spacing the factory has no pool for | `0x0000000000000000000000000000000000000000` |
| `ENGINE_POOL_CBBTC_USDC` `0x4e96…E778`: `token0` / `token1` / `tickSpacing` → `getPool` | USDC / cbBTC / 100 → `0x4e962BB3889Bf030368F56810A9c96B83CB3E778` (itself) |
| `ENGINE_POOL_WETH_USDC` `0xb2cc…DC59` | WETH / USDC / 100 → itself |
| `ENGINE_POOL_USDT_USDC` `0xa41B…fcD1` | USDC / USDT `0xfde4…9bb2` / 1 → `0xa41Bc0AFfbA7Fd420d186b84899d7ab2aC57fcD1` (itself) |

So, for each pool the product opens in through the engine, `getPool(pool.token0(), pool.token1(), pool.tickSpacing())`
returns the pool itself. That is the identity `SnuggleLpVenue.open` now requires (`PoolNotTheFactorysPool`).

## Addendum 36 — 2026-11-29: who may act on a Morpho position, and the `position` read the keeper classifies markets by (Next up 118)

Why: the keeper's Morpho venue valuation decides per MARKET whether the account owes there, from Morpho's own
`position(id, account).borrowShares`, so a collateral donated into a debt-free market cannot blind it to a market that
owes. Read 2026-11-29: source at morpho-org/morpho-blue `f8631a27a2ee76ccd63abb945014d31d9efb0aca` (the commit
Addendum 31 §4 cites), chain reads read-only at Base block 64,040,535 (timestamp 1,795,998,482) via
`https://mainnet.base.org`.

| Fact | Value | Source |
|---|---|---|
| Who may add to someone's position | `supply` (:169-198), `repay` (:269-300) and `supplyCollateral` (:303-321) check only `onBehalf != address(0)` (:179, :279, :309) — **anyone** may supply, repay or post collateral for any address | `src/Morpho.sol` |
| Who may take from it | `withdraw` (:212), `borrow` (:247) and `withdrawCollateral` (:331) require `_isSenderAuthorized(onBehalf)` = `msg.sender == onBehalf \|\| isAuthorized[onBehalf][msg.sender]` (:467-469) | `src/Morpho.sol` |
| `position` getter | `mapping(Id => mapping(address => Position)) public position` (:58); `Position {uint256 supplyShares; uint128 borrowShares; uint128 collateral}` (`src/interfaces/IMorpho.sol:16-20`); selector `position(bytes32,address)` = `0x93c52062` (`cast sig`) | source + `cast sig` |
| A live cbZEC/USDC borrower | `0xe8594e78…aad65d` (onBehalf of a `Borrow` log at block 64,032,204): `position(0xe458a501…ce1327, ·)` = `(0, 225,644,381,701,432, 66,487,217)` — raw words `0`, `0xcd38ed378538`, `0x03f683b1`; owes `toAssetsUp` = 228,719,446 USDC units (228.72 USDC) against `market()` totals 3,005,953,071,358 / 2,965,538,940,614,911,337 (lastUpdate 1,795,997,517, 965 s before the block) | `cast call --block 64040535` |
| A position someone else made | `position(cbZEC id, 0x…dEaD)` = `(3,000,000,000, 0, 0)` — supply shares nobody at that address could have placed themselves, which is the `onBehalf` rule above on chain | same |
| The three venue markets | `idToMarketParams`: cbBTC id → `(USDC, cbBTC 0xcbB7…33Bf, 0x663B…39B9, IRM 0x4641…2687, 0.86e18)`; WETH id → `(USDC, WETH 0x4200…0006, 0xFEa2…aFE4, IRM, 0.86e18)`; cbZEC id → `(USDC, cbZEC 0xB200…cb2EC, 0xa3CB…A272, IRM, 0.625e18)` — unchanged from the September reads and Addendum 30 | `cast call --block 64040535` |

**What the code relies on:** a market where the account has zero `borrowShares` owes nothing — `MorphoBlueVenue._marketDebt`
returns 0 exactly then (`contracts/src/venues/MorphoBlueVenue.sol:359-366`), with no rate or accrual needed — and a
donation (`supplyCollateral` for someone else) can add collateral but never borrow shares.


## Addendum 37 — 2026-12-02: Aero's chain status, the gauge deposit's gas guard, and what the keeper gate's health reads cost (triage T2)

Why: three red-team rows and one queued read (RT-20261127-20, RT-20261127-12, Next up 79) depend on facts not yet
recorded. Read 2026-12-02 (local) with `cast call` against `https://mainnet.base.org`, every read pinned to the block
named; verified sources from Sourcify (`https://sourcify.dev/server/v2/contract/8453/<address>`, fetched the same day).
Nothing signed or broadcast.

### 1 · The LeafVoter's chain status (RT-20261127-20)

| Fact | Value | Source |
|---|---|---|
| The view | `chainStatus()` → `ChainStatus` (a `uint8` enum), selector `0xba876515` (`cast sig "chainStatus()"`) | LeafVoter `0x3824…4078` verified ABI ("match", verified 2026-10-23), `V3/src/voter/LeafVoterStorageBase.sol:150` |
| The enum | `IVoterCommon.ChainStatus { None, Active, Paused, Suspended, Sunset }` = 0, 1, 2, 3, 4 | `V3/src/interfaces/voter/IVoterCommon.sol:34-40` |
| What each means (the source's own NatSpec) | `Active` fully operational; `Paused` blocks the chain's operations on both sides while accrual continues; `Suspended` is the emissions kill switch — accrual goes to surplus and user entry points close; `Sunset` is the wind-down — accrual goes to surplus, exits stay open. `allocateGauges`, `redeem` and `mintEmissions` run only under `Active` and `Sunset` (`ChainNotActiveOrSunset` otherwise); entering `Suspended` or `Sunset` forces `emissionsPerVP` to zero | `IVoterCommon.sol:13-33`, `ILeafVoter.sol:486-489, 721-733, 793-798` |
| Who sets it | `setChainStatus`, Safe A (`CHAIN_STATUS_ROLE`, Addendum 26 §2) | Addendum 26 |
| Read | `chainStatus()` = **1 (Active)** at block **62,994,550** (the block `services/yield/samples/aero-gauge-2026-11-27.json` replays) and at block **65,378,966** (timestamp 1,796,266,168) | `cast call --block` |

**What the code relies on:** only `Active` both accrues and pays a claim, so `services/yield/src/sources/aeroGauge.ts`
serves an emissions rate only while `chainStatus()` reads 1; under any other value the sample is `not_emitting` and the
served APR is fees only. The projected cumulative share is not used as the signal, because under `Paused` it keeps
moving while a claim reverts.

### 2 · An Aero gauge deposit settles through a gas-guarded relay (RT-20261127-12, Next up 73)

| Fact | Value | Source |
|---|---|---|
| The guard | `CLGaugeFactory.recordClGaugeTape` returns early with no tape set or for a caller that is not a gauge, then `require(gasleft() > clGaugeTapeGasLimit, 'GL')` before a capped `excessivelySafeCall` to the tape — "the one deliberate revert" | gauge factory `0xf437…589d` verified source ("exact_match"), `contracts/gauge/CLGaugeFactory.sol:296-308` |
| Who reaches it on a deposit | `Gauge.deposit` → `CLGauge._deposit` → `pool.stake` → `_settleToBlock` (once per block, only while the current tick is inside the range) → `CLGauge.settleGauge` → `_recordClGaugeTape` → the factory. The pool's own NatSpec: the gauge pull "reverts in exactly one case", this one | gauge implementation `0x89e9…14e0` (the cbZEC gauge `0xCBa7…8c56` is an EIP-1167 clone of it), `CLGauge.sol:84-127, 306-331`; pool implementation `0x1642…f8f2` (the USDC/cbZEC pool is a clone of it), `CLPool.sol:414-421, 794-806` |
| `clGaugeTapeGasLimit()` (`0xcf02bc2c`) | **200,000** at blocks 62,668,608 and 65,378,966 | `cast call --block` |
| `clGaugeTape()` | `0x0575b823C22585f1828BBc133d5e522A8499165C` (code 5,851 bytes) at the same blocks | `cast call --block`, `cast code` |

Measured on a fork pinned at block **62,668,608** (`contracts/test/fork/AeroStakeGas.t.sol`, Aero's WETH/USDC pool
`0x2A43…bC24`, spacing 100, and its gauge; a 400 USDC single-sided open through `OilskinAccount.execWithCallback`; the
cbZEC pool cannot be traded in a fork EVM, Addendum 18). Gas limits are those of the account call; the walk steps
2,000 gas and the two searches stop within 64.

| Venue | Open with ample gas: used | Smallest limit that succeeds | Smallest limit that stakes | Limits that mined the open UNSTAKED |
|---|---|---|---|---|
| before the fix (the code at 8b0f136) | 1,323,413 | 1,069,773 | 1,533,527 | every limit walked from 1,069,773 to 1,531,773 (232 of them); the caught revert is empty (out of gas) at the low end and `Error("GL")` at the high end |
| after the fix (`StakeGasShort`) | 1,324,315 | 1,534,105 | 1,534,093 | none |

So an open's own gas use (1.32 M) sat inside the window in which the stake was skipped: a wallet's estimate of it could
mine the position unstaked for its life. After the fix the smallest limit that succeeds is the smallest that stakes, and
the read of the cap costs about 900 gas.

**Only a cap a transaction can meet is a guard** (review of 9ce993b, 2026-12-02). The guard is bounded by the
per-transaction gas cap of 16,777,216 (EIP-7825, Addendum 33 §1), not by the block gas limit (40,000,000, Addendum 33
§2): Aero's Safe can set `clGaugeTapeGasLimit()` to any value, and a value no transaction can hand the factory would
otherwise make every deposit fail `'GL'` and every open revert `StakeGasShort` at every gas limit. The venue keeps the cap
as a guard only while the cap plus an eighth fits below `min(16,777,216, block gas limit)` less the gas the venue itself
has spent in this open before the deposit; any other cap is treated as no guard and the stake is skipped
(`StakeSkipped`). The eighth covers the five frames' 1/64 hold-back on the way down (about 7.6 %) with a margin of
about 3.8 % of the reachable gas for what the transaction spent before reaching the venue, which the venue cannot see;
a cap inside that margin can still go either way. Pinned by `contracts/test/audit-regressions/AeroUnmeetableTape.t.sol`.

### 3 · What the keeper gate's health reads cost (Next up 79, item 10's plan)

`StrategyRouter.unwind` on the keeper path reads every exit venue's `healthFactor` and `debt(account, USDC)` before an
LP close (`_gateHealthFactor`), and `_walkAccount` does the same over every venue any asset names. Measured on a fork
pinned at block **62,668,608** (`contracts/test/fork/VenueHealthGas.t.sol`): the deploy's wiring — an `AaveV3Venue` and a
`MorphoBlueVenue` over the deploy's three markets (cbBTC `0x9103…1836`, WETH `0x8793…1bda`, cbZEC `0xe458…1327`,
`Deploy.s.sol` `defaultMorphoMarketIds`) on a test registry (floor 1.13), books built through `OilskinAccount`
(0.5 cbBTC + 5,000 USDC, 2 WETH + 1,000 USDC on each venue in turn, the Morpho one after `proposeVenue` → 2 days →
`acceptVenue`). Each view is metered twice inside ONE call (a `ViewMeter` contract): **cold** is the first read in a
transaction (EIP-2929 account and slot access), which is what the gate pays; **warm** is the second.

| Read (gas, cold / warm) | `healthFactor(account)` | `debt(account, USDC)` |
|---|---|---|
| Aave, no position | 29,647 / 7,144 | 79,228 / 22,722 |
| Aave, cbBTC collateral, USDC debt | 131,854 / 26,351 | 78,145 / 21,639 |
| Aave, cbBTC + WETH collateral, USDC debt | **175,893** / 34,890 | 78,145 / 21,639 |
| Morpho (three markets), no position | 39,173 / 8,170 | 39,377 / 8,371 |
| Morpho (three markets), owing in the WETH market | 108,620 / 27,117 | 60,246 / 13,240 |
| Morpho (three markets), owing in the WETH and cbBTC markets | **168,594** / 47,091 | 90,441 / 22,935 |

| Oracle read (gas, cold / warm) | `price()` |
|---|---|
| the cbZEC market's oracle `0xa3CB2d7204F47a468B82C6fAb1CA9675e9F7A272` | 25,567 / 6,067 |
| the WETH market's oracle | 44,347 / 9,847 |

Not measured: a Morpho account owing in all three markets — a cbZEC position cannot be built in a fork EVM (cbZEC is a
B20 precompile, Addendum 18) — so the cbZEC market's share of that read is known here only as its oracle's `price()`
above. The figures are the views alone, called directly; the router reaches them through its own `try` / `_viewWord`
calls and the account's exit path, which this does not meter.

## Addendum 38 — 2026-12-06: cbZEC on Base re-read at block 67,093,643 — the Morpho market, its two 77 % siblings, the price, and no new market

Read-only `cast call` against `https://mainnet.base.org`, cross-checked at the same block on
`https://base-rpc.publicnode.com` (both returned identical words for every read below); all at block **67,093,643**
(timestamp **1,796,609,104 = 2026-12-07 02:05:04 UTC**; local read 2026-12-06 evening). Morpho's public API was
queried at ~**02:06–02:10 UTC** (`blue-api.morpho.org`; GraphQL `markets`, and the REST v0 endpoints
`/v0/blue/markets/8453:<id>` and `/state`; last indexed blocks **67,094,996–67,095,056**). No transaction was
constructed, signed or broadcast. Every address and parameter below is either the previously recorded one
(Addenda 18, 20, 30) re-read unchanged, or newly read here.

### 1 · The main USDC/cbZEC market, `0xe458a501…1327`

Market id `0xe458a501c1103ca3b256f2bcb45d223263fb34b6349d82675494ce3a94ce1327`, read at block 67,093,643:

| `market(id)` field | Raw | Read as |
|---|---|---|
| totalSupplyAssets | 3,843,036,915,962 | **3,843,036.915962 USDC** |
| totalSupplyShares | 3,792,575,471,072,934,203 | — |
| totalBorrowAssets | 3,281,564,382,701 | **3,281,564.382701 USDC** |
| totalBorrowShares | 3,233,465,058,336,333,835 | — |
| lastUpdate | 1,796,608,737 | 2026-12-07 01:58:57 UTC |
| fee | 0 | — |
| **Free to borrow** (supply − borrow) | 561,472,533,261 | **561,472.533261 USDC**; utilisation **85.39 %** |

`idToMarketParams(id)` at the same block, unchanged from Addenda 18, 20 and 30:

| Field | Value |
|---|---|
| loanToken | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| collateralToken | cbZEC `0xB2000000000000000000008501b13360000cb2EC` |
| oracle | `0xa3CB2d7204F47a468B82C6fAb1CA9675e9F7A272` |
| irm | `0x46415998764C29aB2a25CbeA6254146D50D22687` |
| lltv | 625,000,000,000,000,000 = **62.5 %** |

**Borrow APY.** A direct `borrowRate(...)` `eth_call` to the IRM `0x4641…2687` **failed** — it reverted
`execution reverted: not Morpho` (the IRM gates the call to its Morpho singleton), so the rate is not readable by
`eth_call` from an arbitrary caller. The state needed to compute it is the table above; Morpho's GraphQL API reports
`borrowApy` **0.0605243 (≈ 6.052 %)** for this market at query time, and its REST `/state` reports
`rate_at_target_per_second_wad` **1,937,777,210** (the rate at target utilisation, not the current rate). The API
value is cited, not computed here.

### 2 · The price the market liquidates against

Oracle `0xa3CB2d7204F47a468B82C6fAb1CA9675e9F7A272` `price()` = **8,115,854,419,071,080,000,000,000,000,000,000,000**
(8.11585441907108e36; at 8-decimal collateral / 6-decimal USDC, divide by 1e34) = **811.585441907108 USDC per cbZEC**;
`BASE_FEED_1` `0xC4a1…4890` and `SCALE_FACTOR` 1e16 unchanged (Addendum 20). It still prices **ZEC, not cbZEC**, with no
peg check and no staleness guard (Addendum 20). At this price the market lends at most 811.58544 × 0.625 =
**507.24 USDC per cbZEC** at health factor 1.0.

### 3 · The Chainlink ZEC/USD feed

| Read | `0xC4a1…4890` (the oracle's) | `0x69e5…6ec0` (the code's) |
|---|---|---|
| `latestRoundData()` roundId | 36,893,488,147,419,113,633 (phase 2, round 10,401) | 18,446,744,073,709,562,017 (phase 1, round 10,401) |
| answer | 811,585,441,907,108,000,000 = **811.585441907108 USD** | same |
| startedAt / updatedAt | 1,796,609,025 / **1,796,609,038 (2026-12-07 02:03:58 UTC)** | same / same |
| Age at the block | **66 s** | same |
| `decimals()` / `description()` | 18 / "ZEC / USD" | 18 / "ZEC / USD" |
| `aggregator()` | `0xb00e…2e0e` | `0xb00e…2e0e` |

Both proxies onto the same aggregator, as Addendum 20 recorded. The `answer` equals the oracle's `price()` after the
1e34 rescale.

### 4 · cbZEC itself, and the Aero pool's spot

`cbZEC` `0xB200…b2EC`: `decimals()` 8; `totalSupply()` 1,783,245,168,799 = **17,832.45168799 cbZEC**.

Aero USDC/cbZEC pool `0xE7030bE388b8E247aBe0C9fa876673e83fBcBD3C` (token0 USDC, token1 cbZEC, spacing 200):
`slot0()` at the block = sqrtPriceX96 **27,873,371,813,124,708,684,689,175,290**, tick **−20,895**, observation index
869, cardinality 900 / next 900 → **807.941937 USDC per cbZEC** by spot. Against the oracle's **811.585442**, that is
**−44.9 bps**. This is **wider than the 38 bps maximum spot-vs-feed gap recorded over Addendum 24's month** (a later
reading, not a contradiction of that history — but it is outside that month's range and worth the founder's eye).

### 5 · The two small 77 % LLTV cbZEC markets still exist

Both are unchanged in loan/collateral/oracle/lltv from Addendum 18; their size has moved.

**USDC loan, 77 %** — id `0x3b82e29f0890186d7a66059699e522930c4cbe78ffbccb468c577daa5bc4bc10`, oracle
`0x3a7A65bC745ef2b3F6f134Fe864473cFE558ecf7`, irm `0x4641…2687`, lltv 770,000,000,000,000,000 = 77 %:

| Block | totalSupplyAssets | totalBorrowAssets | Free | Utilisation |
|---|---|---|---|---|
| 67,093,643 (02:05:04 UTC) | 25,801,921,800 = **25,801.92 USDC** | 8,169,183,850 = **8,169.18 USDC** | 17,632.74 USDC | 31.66 % |
| 67,094,996 (API indexed) | 8,169,421,554 = **8,169.42 USDC** | 8,169,421,554 = **8,169.42 USDC** | 0 | **100 %** |

Between blocks **67,094,250 and 67,094,300** (timestamp at 67,094,330 = **1,796,609,241 = 2026-12-07 02:07:21 UTC**)
the supply fell by **17,632,500,246 base units = 17,632.50 USDC** — a withdrawal that took essentially all free
liquidity and left the market fully utilised. (The borrow only accrued 0.2377 USDC over the same span.)

**WETH loan, 77 %** — id `0xce88294a6dccb690cf329de7b13c42c4c2098491bf50056e762ff8798ee21c4f`, oracle
`0x99E74ce5C2Ca3b51eA2A790783fC61bd1061f40e`, irm `0x4641…2687`, lltv 77 %: at block 67,093,643
totalSupplyAssets 38,865,269,223,286,088 = **0.03886527 WETH**, totalBorrowAssets 35,103,648,253,369,602 =
**0.03510365 WETH** (free 0.00376162 WETH, utilisation 90.32 %). At ~1,455 USD/WETH that is ≈ **56.6 USD supplied /
51.1 USD borrowed** (Morpho API `supplyAssetsUsd` 56.57 / `borrowAssetsUsd` 51.10 at query time). It has shrunk from
the ≈ $1k of Addendum 18.

### 6 · No new cbZEC lending market has appeared since 2026-11-22

| Venue | What was read | Verdict |
|---|---|---|
| Morpho Blue, Base (chain 8453) | GraphQL `markets(where:{chainId_in:[8453], collateralAssetAddress_in:[cbZEC]})` returns **exactly three** markets — the three above. Their `creationTimestamp`s are 1,788,904,483 (2026-09-08 21:54:43 UTC), 1,788,877,483 (2026-09-08 14:24:43 UTC) and 1,788,442,665 (2026-09-03 13:37:45 UTC) — all before 2026-11-22. A `loanAssetAddress_in:[cbZEC]` query returns **zero** markets | **No new cbZEC market**; the three are the ones Addendum 18 recorded |
| Aave v3, Base | Pool resolved from PoolAddressesProvider `0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D` → `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` at block **67,095,196**; `getReservesList()` = **15 reserves**; cbZEC `0xB200…b2EC` is **not among them** | **No cbZEC reserve on Aave** |

### 7 · Differences from the record, stated plainly

- Main market: supply **+236,212.28 USDC** and borrow **+194,500.51 USDC** since Addendum 30's block 63,099,130
  (2026-11-27); free liquidity **+41,711.76 USDC**. No contradiction, just growth.
- Price: **811.58544** vs Addendum 30's **745.73894** at 2026-11-27 — **+8.83 %**.
- The two 77 % markets: the USDC one moved from ≈ $13.7k supplied (Addendum 18) to $25.8k at this block and then to
  $8.17k within ~2 minutes; the WETH one fell from ≈ $1k to ≈ $57. Neither is a contradiction of Addendum 18 (which
  said "≈"), but both sizes are now small and the USDC one is at 100 % utilisation.
- Aero pool spot vs feed: **−44.9 bps**, wider than Addendum 24's recorded month maximum of 38 bps (flagged in §4).
- The IRM `borrowRate` read **failed** by `eth_call` (`not Morpho`); the borrow APY is the API's, not an on-chain
  computation.

**Not established:** who withdrew the 17,632.50 USDC from the 77 % USDC market; whether the supplying vaults of the
main market (Addendum 20) still cap it; the IRM's current on-chain borrow rate without the Morpho caller; and any
cbZEC market on a venue other than Morpho Blue and Aave v3 (none was searched beyond those two).

## Addendum 39 — 2026-12-06: items the founder's real NEAR Intents transfer will decide

This addendum adds no measurement and no hypothesis. It lists what a real (not dry) NEAR Intents
transfer, sent by the founder from his own Zcash wallet, will measure, and beside each item the value
currently recorded — each with its date and source — so a difference is visible the moment it appears.
Sources: `docs/ZEC-ROUTES-PARTIAL-2026-11-22.md` §§1, 2, 6 (reads of 2026-11-22 and 2026-11-23);
`docs/MASTER-PLAN.md` D27 and D34 (founder, 2026-11-26); `packages/shared/src/nearIntents.ts`
(Oilskin's own settings). The procedure that produces these readings is
`docs/TRANSFER-RUNBOOK-2026-12-06.md`.

A **dry quote** (`dry: true`) issues no deposit address and moves nothing; fifteen were read on
2026-11-23 between 20:21:55 and 20:22:41 UTC, and their shapes are §6.3. A **real quote** is the same
request with `dry: false`; it issues a live deposit address. The fields only a real quote returns were
not observed (§6.3). Where no value was ever read, the row says **not previously read, the transfer
measures it** — that is not a guess and must not be filled from memory (`CLAUDE.md` rule 3).

| # | What the real transfer measures | Currently recorded (date, source) | What a different result would change |
|---|---|---|---|
| 1 | The real quote's deposit fields: `depositAddress`, `depositMemo`, `deadline`, `timeWhenInactive` | **not previously read, the transfer measures it.** Dry quotes carry none. The service specification (openapi 0.1.10, read 2026-11-23, extract `docs/research/near-intents-openapi-0.1.10-extract.json`) defines `deadline` as "Time when the deposit address becomes inactive and funds may be lost" and `timeWhenInactive` as when the address "becomes cold, causing swap processing to take longer" (§6.3). The code accepts only a mainnet t1/t3 address, refuses any `depositMemo`, an unreadable deadline, or a cold time not in the future (`nearIntents.ts`, read 2026-12-06) | A `depositMemo` makes the page refuse by design; an address that is not t1/t3 is refused before it is shown |
| 2 | The send → arrival delay, measured from the Zcash send to the Solana token arriving | `timeEstimate` **452 s** into Solana for 0.1 / 1 / 10 / 100 ZEC, and **135 s** out from 1 Solana ZEC, **135–152 s** out for USDC (2026-11-23, §6.1, §6.2). §6.1 states: "It is not a measured delay. Only a real transfer measures one." The page prints "about 8 min after your transfer confirms" from that 452 s (`web/components/ZecBridgeIn.tsx`, read 2026-12-06) | The 30-minute minimum window (row 3) is the only margin against this delay; a measured delay near or above 30 minutes leaves none |
| 3 | Whether the 30-minute minimum deposit window is enough | `ENTRY_MIN_DEPOSIT_WINDOW_MS = 30 * 60 * 1000` (30 min), described in code as "a placeholder pending the founder's decision" (`nearIntents.ts`, read 2026-12-06); D27 keeps "its 30-minute minimum deposit window" (founder, 2026-11-26). The page refuses a real quote leaving less than this from either its own clock or the bridge's `timestamp` | If the measured delay approaches 30 minutes, D27's window must rise before the entry opens |
| 4 | The 1 % allowance against what the bridge actually delivers | `ENTRY_SLIPPAGE_BPS = 100` (1 %); every 2026-11-23 read used 100 bps and its `minAmountOut` was exactly floor(amountOut × 0.99) (`nearIntents.ts`; D27, 2026-11-26) | Delivery below `minAmountOut` means the route refunds rather than pays; delivery always at the floor means the allowance is doing work the fee does not |
| 5 | What the crossing costs on the way in | Received = sent − **1,255 zatoshi** in every 2026-11-23 row (0.1 / 1 / 10 / 100 ZEC), and **1,247** at 20:20 UTC the same day ("the fee moves with time"); `refundFee` **32,000 zatoshi**. The documentation's 0.1 % "fee for … ZEC tokens withdrawn to the Solana network" and the 0.25 % keyless fee "do not appear in these quotes" (§6.1). The documentation also states a **0.0001 %** protocol fee per transaction and **0.25 %** without an API key (2026-11-22, §2) | A real transfer that takes a percentage rather than a flat fee changes the copy and the minimum |
| 6 | The two-hour request deadline and when a refund begins | `ENTRY_REQUEST_DEADLINE_MS = 2 * 60 * 60 * 1000` (2 h); every 2026-11-23 read asked for two hours and was accepted (`nearIntents.ts`); D34 reuses "the entry's 1 % allowance and two-hour request deadline" for the exit (founder, 2026-11-26). Specification: the request's `deadline` is "when the user refund begins if the swap isn't completed by then" and "must exceed the time required for the deposit transaction to be mined" (§6.3) | If a real refund begins before or after this deadline, the page's send-by time (the earlier of this and the deposit deadline) is wrong |
| 7 | How many Zcash confirmations the bridge waits for | **not previously read, the transfer measures it.** `KNOWN_DEPOSIT_TX` means "it has seen your transfer … and is waiting for confirmations" (`ENTRY_STATUS_SENTENCE`), but the count is nowhere recorded; it is `ZEC_ENTRY_OPEN_QUESTIONS` item 3 | The confirmation count sets how much of the 30-minute window a send actually needs |
| 8 | The status sequence and its timing for a real deposit | The seven states `PENDING_DEPOSIT → KNOWN_DEPOSIT_TX → PROCESSING → SUCCESS`, or `INCOMPLETE_DEPOSIT`, `REFUNDED`, `FAILED` (specification, 2026-11-22 §2; `ENTRY_STATUSES`). A real deposit's status answer was **not observed**; only a **404** for an address never issued (§6.3, 2026-11-23) | The page's polling (5 s first, then 30 s, backing off to 5 min) is built on this sequence |
| 9 | A short deposit → refund: where it lands, how long it takes, what it costs | A deposit short of the quoted amount "is refunded by deadline" to `refundTo`; "How long a refund takes is not stated" (documentation, 2026-11-22 §2). `refundFee` in the 2026-11-23 into-Solana quotes was **32,000 zatoshi**. A refund can only land at a transparent address: a Sapling `zs…` refund address was refused HTTP 400 "refundTo is not valid" (2026-11-23, §6.1) | The fee, the landing address's visibility and the time are all disclosure; none is measured |
| 10 | A deposit sent after the deadline | **not previously read, the transfer measures it.** Specification: `deadline` is "Time when the deposit address becomes inactive and funds may be lost"; `timeWhenInactive` is when the address "becomes cold, causing swap processing to take longer" (2026-11-23 §6.3). `ZEC_ENTRY_OPEN_QUESTIONS` item 5 | The page hides the send prompt inside the least window and says a late transfer "may be lost"; the real outcome is unknown |
| 11 | Who signs the route, and what backs the Solana token | **not previously read, the transfer measures it** — and this item is a source read, not a measurement. Documentation states "NEAR Intents holds Bitcoin and Zcash through Omni Bridge"; "MPC Network node operators jointly hold the bridge key"; **the operators are not named and no threshold is given** (2026-11-22, §2). The bridging overview instead lists Zcash under "POA Bridge", and which bridge mints the Solana ZEC token is not stated (§2). `ZEC_ENTRY_OPEN_QUESTIONS` item 6 | Nothing in a quote or a status answer names the signers (§6.4 question 3); a dated statement with its URL is owed |
| 12 | What screening does to a deposit it holds, and how one is released | "Every deposit is checked" against named screening providers before credit; a failing deposit is "held apart" (documentation, 2026-11-22 §2). A real held deposit is **not previously read, the transfer measures it** — and a transfer may never exercise it | The route already discloses that Oilskin cannot release a held deposit and has not read how one is resolved (`ZecBridgeIn.tsx`, read 2026-12-06) |
| 13 | The fifteen dry-quote shapes, against the real answer | Read 2026-11-23 (§6; raw in `docs/research/near-intents-quotes-2026-11-23.json`): a dry quote answers **HTTP 201** with `{ correlationId, timestamp, signature, quoteRequest, quote }`; `quoteRequest` echoes the request with `depositMode: "SIMPLE"`, `confidentiality: "public"`, `quoteWaitingTimeMs: 0`, `insured: false`, `appFees: []`; `quote` carries `amountIn`, `amountInFormatted`, `amountInUsd`, `minAmountIn`, `amountOut`, `amountOutFormatted`, `amountOutUsd`, `minAmountOut`, `timeEstimate`, `withdrawFee`, `refundFee`; amounts are strings in base units. A refusal is **HTTP 400** with `{ message, … }`; a status miss is **HTTP 404**. A browser may ask directly: a preflight answered **HTTP 204** with `access-control-allow-origin: *` | A real quote adds `depositAddress`, `depositMemo`, `deadline`, `timeWhenInactive`; the code reads only the keys in `ONECLICK_ECHO_KEYS` and refuses a key outside them (`nearIntents.ts`). Any new key on a real answer is a refusal until recorded |
| 14 | The amount range in practice | 0.001 and 0.0001 ZEC were refused HTTP 400 "Amount is too low for bridge, try at least 132000" — that is **0.00132 ZEC**; no largest amount was found up to **100 ZEC** (2026-11-23, §6.1) | A real minimum above 0.00132 ZEC, or any maximum, changes the copy before the amount box |
| 15 | The quote's own USD figures at the time of the send | Reference price **794.84 USD per ZEC**, stamped 15:33:31 UTC (2026-11-22, §1); **802.99 USD** at 20:19 UTC (2026-11-23, §6). A real quote's `amountInUsd` / `amountOutUsd` are the service's own strings (§6.3) | Nothing in the route's settings; it dates the reading |

**What this addendum does not do:** it does not open either facts lock. The entry's
`ZEC_ENTRY_FACTS_READY_LINE` still needs every `ZEC_ENTRY_OPEN_QUESTIONS` item answered in a
`VERIFIED-ZEC-ROUTES-<date>.md`, and Door 1 needs its own line. It adds no number that was not
already in a dated record.
