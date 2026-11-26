# The liquidity leg after Aerodrome — design note (2026-11-22; nothing built, a decision is asked for)

Abbreviations: LP = liquidity provision; HF = health factor; NFT = non-fungible token (here, the
position token a concentrated-liquidity pool issues); ABI = application binary interface; AMM =
automated market maker; APR = annual percentage rate; CL = concentrated liquidity.

Facts are in `VERIFIED-BASE-FACTS.md` Addendum 18 (2026-11-16) and Addendum 19 (2026-11-22). This
note does not repeat a number that is not there.

## 1 · What happened

Aerodrome and Velodrome became **Aero** on 2026-10-22 00:00 UTC. Every Aerodrome gauge was switched
off at that moment; the pools still trade, and nothing is paid to liquidity staked in them. Aero is a
separate set of contracts on Base — its own factory, position manager, router, voter and AERO token.

The product reaches Aerodrome two ways, and both are affected:

| Path | Code | State today |
|---|---|---|
| Through the MaxFi/Snuggle engine, for the three curated Aerodrome pools | `SnuggleLpVenue`, `packages/shared/src/pools.ts` | The engine's entries still point at the old pools. A deposit is staked in a dead gauge and earns nothing — a staked position collects no swap fees either. The engine has added 37 entries since September, none on Aero. |
| Directly, for the cbZEC/USDC pool | `SlipstreamLpVenue`, `SlipstreamPoolSwapAdapter` | The old cbZEC/USDC gauge is dead. Aero has its own USDC/cbZEC pool with a live gauge. |

Nothing is deployed, so no one is in a dead gauge through Oilskin. A live forecast already prices the
old pools at zero emissions.

## 2 · How Aero differs, in the ways that touch code

1. **Addresses.** New factory, position manager, router, voter, AERO token. The call shapes of
   `mint`, `positions` and `exactInputSingle` are unchanged, so `AerodromeSwapAdapter` and the mint
   path need new addresses, not new code.
2. **The gauge is a different contract.** Six calls `SlipstreamLpVenue` makes do not exist:
   `getReward(tokenId)`, `earned(account, tokenId)`, `rewardToken()`, `rewardRate()`,
   `periodFinish()`, `depositTimestamp(tokenId)`. Their replacements are
   `claimEmissions(account, recipient[, tokenIds])`, `earned(account[, tokenIds])`,
   `depositBlock(tokenId)`; there is no `rewardToken()` to check at construction, so the venue must
   be told the AERO address and trust the deploy script's read of it.
3. **Emissions are minted when claimed.** There is no balance in the gauge to stream from, and no
   rate to read from the gauge. The yield service's emissions read (`SEL.rewardRate`,
   `SEL.periodFinish` in `services/yield/src/sources/gauges.ts`) has nothing to call.
4. **Leaving early forfeits.** For 70 blocks after each stake — about 14 seconds at Base's 0.2 s
   blocks (`VERIFIED-BASE-FACTS.md` Addendum 24) — a claim or
   withdrawal forfeits all pending emissions on that position. The window is the factory admin's to
   set, up to 90,000 blocks (about 5 hours). Aerodrome had a time-based version of this that the
   venue reads through `penaltyRate()` and `minStakeTimes(pool)`; both are gone.
5. **A referral share exists and is zero today.** An admin can set a share of every claim to go to a
   referrer. The forecast would have to read it.
6. **The swap fee moves.** `fee()` is dynamic on Aero pools; the model treats the fee as a constant
   per pool.
7. **The source is under a restricted licence** (`LicenseRef-Dromos-Restricted-Use-1.0`). This
   repository must not copy Aero's source or interface files. Hand-written interfaces from the public
   ABI are what the existing `ISlipstream.sol` already is; whether that is enough is for the lawyer
   (`AUDIT-SHORTLIST` §5b).
8. **A claim can revert; a withdrawal cannot be stopped by it** (read 2026-11-26, `VERIFIED-BASE-FACTS.md`
   Addendum 26 §3). The AERO paid is minted on the spot through Aero's root Voter, which refuses when its
   mint headroom is short or the chain is paused; `claimEmissions` then reverts, while `withdraw` stores the
   emissions as deferred and still returns the NFT. The venue's close must withdraw first and never depend
   on the claim succeeding.
9. **Staked liquidity earns emissions only.** The staked share of every swap fee goes to voters, plus 5 %
   of the unstaked share (`unstakedFee`); and every swap's fee is set by a hook the factory owner chooses,
   up to 10 % (Addendum 26 §4).

## 3 · The options

Each row says what a user could do at launch, what has to be built, and whose code their money would
sit in beyond Oilskin's own.

| | A · Wait for the engine | B · Integrate Aero directly | C · Uniswap v3 through the engine | D · Launch without the LP leg |
|---|---|---|---|---|
| At launch | Borrow and hold; LP appears when the engine lists Aero pools | Borrow, hold, or LP in a small set of Aero pools with emissions | Borrow, hold, or LP for swap fees only | Borrow and hold USDC; cross-chain as built |
| To build | Nothing; hide the three Aerodrome pools | The work list in §4 | A fee-income model (today those pools are "unpriced" in the forecast); nothing on chain | Offer no pool in the web and the yield service; optionally a router switch (§5) |
| Third-party code holding the position | The engine, then Aero | Aero only | The engine and Uniswap v3 | None |
| Age of that code | Engine: not established here. Aero: one month | Aero: one month | Uniswap v3: years. Engine: not established | — |
| Range management | The engine rebalances | **None** — `SlipstreamLpVenue` holds a fixed range; out of range it earns nothing until the owner or keeper moves it | The engine rebalances | — |
| Main risk | No date, and not ours to set | New code on our side against month-old code on theirs; the 70-block forfeit on every re-stake | The engine remains a dependency whose registry held 81 entries naming one pool under 81 pairs when it was enumerated on 2026-09-07 (`VERIFIED-BASE-FACTS.md`, "The engine's registry, enumerated") | The product is a lending front end until the leg returns |

Not an option: leaving the Aerodrome pools offered. A forecast that says "negative" is honest, but a
pool that can only lose is not something to list.

## 4 · What option B would take

In dependency order. Nothing here is started.

1. **Facts first** — done 2026-11-26, `VERIFIED-BASE-FACTS.md` Addendum 26 (who holds each power and that
   none is timelocked, the token a claim pays, when a claim reverts, the hook, the pool's price history).
   Read and record: the LeafVoter's source for `projectedCumulativeRewardShare`
   (is the unit AERO wei; what happens at an epoch boundary), the pool's `stake` / `settleToBlock`
   path, the factory's admin roles (who can move the penalty window and the referral share, and
   whether a timelock stands in front), and whether `emergencyWithdraw` can be enabled without notice.
2. **`ISlipstream.sol`.** A second gauge interface for Aero beside the Aerodrome one — written from
   the ABI, six functions.
3. **`SlipstreamLpVenue`.** One venue instance per pool, as now. A constructor flag or a small
   adapter for the gauge flavour: claim through `claimEmissions(account, recipient, [id])`, read
   `earned(account, [id])`, read the forfeit window from the factory's
   `effectivePenaltyConfig(gauge)` in blocks, and take the reward token as a constructor argument
   checked by the deploy script. The fee path (`_takeFee`) and the keeper's close path are the two
   places a forfeit changes what arrives; both need a test that closes inside the window.
4. **Swap adapter.** `AerodromeSwapAdapter` with Aero's router address. The reward leg now sells the
   new AERO token; the adapter's route for AERO → USDC must be read from a live pool, not assumed.
5. **Yield service.** A new emissions source: two reads of `projectedCumulativeRewardShare(gauge)` a
   known time apart, bounded above by `emissionCap(gauge)`; the forfeit window and referral share as
   inputs; the pool's fee read at sample time. The closed form and the Monte-Carlo calibration both
   take an emissions rate, so the model itself does not change — its inputs do, and the 2026-09-13
   calibration must be re-run on Aero's pools before any forecast is shown as priced.
6. **Shared and web.** New pool entries in `pools.ts` (address, gauge, spacing — Addendum 19), the
   three old Aerodrome entries removed in the same commit (rule 6), the demo snapshot regenerated.
7. **Deploy script.** `Deploy.s.sol` reads the Aero addresses from the facts file's values, checks
   code at each, and checks `pool.gauge()`, `gauge.pool()`, `gauge.nft()` and the factory's
   `isGauge(gauge)` — the checks `rewardToken()` used to stand in for.
8. **Proof.** A fork test that opens, waits past the window, claims, and closes on a live Aero pool,
   and one that closes inside the window and shows the forfeit; the invariant suite with the Aero
   gauge mock; an audit pass on the changed venue (model policy: the stronger model).

Open design question in B: **who moves a position that has gone out of range.** The engine did this
for the user. The direct venue does not, and a keeper that re-ranges restarts the forfeit window each
time and needs a grant scope it does not have today. Either the product offers wide, fixed ranges
only and says so, or re-ranging becomes a new keeper rung with its own budget — which is new
attack surface and should not be added lightly.

## 5 · What this note recommends, as engineering

Launch on **D** — lending, the health-factor slider, the keeper, hold-USDC — with no pool offered by
the web or the yield service. One thing D does need on chain: the router's LP venue is an immutable
constructor argument that must be non-zero (`StrategyRouter.sol`, constructor), and neither the router
nor the registry has a switch for it. So "without the LP leg" today means the venue is still
deployed and `openLeveragedLp` is still callable by anyone who builds the call themselves. Whether D
should also mean a router whose LP entry points can be closed by the registry owner — a small contract
change, and an owner power that must then be disclosed — is part of the decision. Do step 1 of §4 now, because it
is reading, costs nothing, and every option but D depends on it. Decide between B and C when two
things are known: the answer to the out-of-range question, and how Aero's contracts look after more
than one month of use.

The reasoning is about surface, not yield. The lending path's third-party code is Aave v3 and Kamino,
both long in use. Every form of the LP leg adds either a dependency whose history is not established
here (the engine) or contracts one month old (Aero), plus Oilskin's own venue code on top. Shipping
the lending half first puts the least new code in front of users' collateral, and nothing in D has to
be undone to add the leg later.

This is a recommendation on how to build, not on what will earn. Which pools pay, and whether a
launch without the LP leg suits the business, is the founder's decision (rule 4).

## 6 · What must not come back (grep targets, rule 6)

"Aerodrome emissions" as a present-tense source of yield; `rewardRate()` / `periodFinish()` as the
emissions read for any pool created after 2026-10-22; the gauge addresses `0xF33a…e0c8` and
`0x8779…81FB` as live; "AERO" meaning the token at `0x9401…8631` without saying it is the old one.
