# Flows — the exact calls the user signs

Per-action signature counts for the six ZEC holder actions are in §9.

Every flow below is what `web/lib/plan.ts` builds and `web/lib/execute.ts`
runs, encoded from `contracts/abi/oilskin-abi.json` (`web/test/abi.test.ts`
compares the outer *and* inner selectors of every write against the compiled
artifact and fails on drift), and what the contracts then do. The wallet is
asked to sign only after `estimateGas` and an ETH-balance check pass and the
chain id is 8453 (`execute.ts: guardedWrite`). Nothing is signable until
`NEXT_PUBLIC_OILSKIN_FACTORY` / `_ROUTER` point at a deployment and the router's registry, LP
venues and swap adapter match the four pins beside them (`reads.ts: readDeployment`, RT-20261124-8;
`plan.ts: planIsSignable`), and there is no deployment yet.

Abbreviations: HF = health factor, LT = liquidation threshold, LTV =
loan-to-value, LP = liquidity provision, EIP = Ethereum Improvement Proposal.

## 0 · The calling convention (read this first)

`Call { address target; uint256 value; bytes data; bool callback }`.
`callback` is the **peripheral opt-in** and defaults to false: a call with it
unset gives the target no rights over the account. So:

| you are calling | use |
|---|---|
| the router, a venue, the swap adapter | `execWithCallback(target, 0, data)`, or a `Call` with `callback: true` inside `execBatch` |
| a token, a pool, Permit2 | `exec(target, 0, data)`, or `callback: false` |
| the router, first time (no account yet) | `factory.createAccountAndExec([{router, 0, data, callback: true}])` |

A plain `exec` to the router now reverts `NotActivePeripheral` inside the
router — that is the fix, not a bug. On the **keeper** path the flag on the
call is ignored and the account reads `Permission.allowCallback` from the
grant instead: the owner decides which target may act back on the account,
never the keeper.

`factory.accountOf(wallet)` (CREATE2 prediction) is read first. It is the
Permit2 **spender** the user signs for and the address every position will
belong to, whether or not it has been deployed.

## 1 · Deposit — leveraged LP

**Closed state (D26, 2026-11-29).** While the registry owner has set
`CollateralRegistry.lpEntriesClosed`, the router refuses this flow and the loop's
`openLpOnly` (row 4 below) with `LpEntriesClosed()`. The site offers no pool card, shows its
own fixed sentence for the owner's reason code `lpEntriesReason` (or a default line; RT-20261129-8:
never text from chain), and re-reads the switch before any prompt.
Borrow and hold, unwind, claim, the burns and every exit are unaffected.

```mermaid
sequenceDiagram
    actor U as Wallet
    participant P2 as Permit2
    participant F as OilskinAccountFactory
    participant A as OilskinAccount (owner = U)
    participant R as StrategyRouter
    participant AV as AaveV3Venue → Aave Pool
    participant LV as SnuggleLpVenue → engine

    Note over U: (1) approve — only if the collateral allowance to Permit2 is below the amount
    U->>P2: collateral.approve(Permit2, max)   [transaction, plain exec]
    Note over U: (2) EIP-712 signature, no transaction
    U->>U: sign PermitTransferFrom{token, amount, spender = accountOf(U), nonce, deadline}
    Note over U: web reads lpVenue.poolSqrtPriceX96(poolId) → band = price ± tolerance
    Note over U: (3) one transaction
    alt first-time user
        U->>F: createAccountAndExec([{router, 0, openLeveragedLp(p), callback: true}])
        F->>A: clone + initialize(U, calls) — or execBatchFromFactory if the clone already existed
    else account exists
        U->>A: execWithCallback(router, 0, openLeveragedLp(p))
    end
    A->>R: openLeveragedLp(p)  (msg.sender = A)
    R->>R: snapshot its own balance of the collateral asset, USDC and both pool tokens
    R->>A: execFromPeripheral: Permit2.permitTransferFrom(permit, {to: A, amount}, U, sig)
    R->>AV: execNestedPeripheral: supply(asset, amount) → registry must offer the asset HERE · approve · Pool.supply(onBehalfOf = A) · approve 0
    R->>AV: execNestedPeripheral: borrow(USDC, borrowAmount) → Pool.borrow(onBehalfOf = A) → VENUE reverts EntryHfTooLow below the floor
    R->>AV: healthFactor(A) re-read; the router raises its own EntryHfTooLow as a second named check
    R->>LV: execNestedPeripheral: open({poolId, USDC single-sided, width, delay, autoCompound, band, deadline})
    LV->>LV: band vs pool.slot0() · band width ≤ MAX_BAND_BPS · depositSingleSided → id minted to A · fold any refund
    R->>R: assert each snapshotted balance is UNCHANGED (RouterBalanceChanged otherwise)
    Note over U: (4) optional — keeper protection grant (see §5)
```

`OpenParams` (`StrategyRouter.sol`): `collateralAsset`, `collateralAmount`,
`permit{nonce, deadline, signature}`, `borrowAmount` (> 0), `minHealthFactor`
(WAD; the HF Review showed less the feed-move cushion, 1 % cbBTC / WETH and 1.3 %
cbZEC, RT-20261126-23), `poolId`,
`rangeWidthBps` (total tick span, [150, 5000]), `rebalanceDelay` (seconds),
`autoCompound`, `band{minSqrtPriceX96, maxSqrtPriceX96}`, `deadline`. Web
defaults: deadline 20 minutes, band tolerance 100 bps of price in Simple mode,
up to 300 in Advanced (`plan.ts`). What the chain refuses: an asset that is not
enabled (`AssetDisabled(asset, note)` — cbZEC — or `AssetNotOffered` at the
venue), a disabled venue (`VenueDisabled`), a pool without USDC, a pool whose
two tokens are the same (`DegeneratePool`), a width outside the bounds, a band
wider than `MAX_BAND_BPS` (`BandTooWide`), a price outside the band, a
post-borrow HF below the registry floor (1.13) or below the signed `minHealthFactor`
(capped at the account's HF on that venue before the borrow, so a top-up of a lower book
is not refused), an expired deadline, a wrong-spender or reused Permit2 nonce. Before any
prompt `runOpen` re-reads the Aave price and liquidation threshold the cbBTC / WETH borrow
was sized from and refuses, in words, an open that would now land under that minimum.

## 2 · Deposit — borrow and hold (no LP)

Same steps (1) and (2). Step (3) is **one router call**, not a hand-built
batch:

```
execWithCallback(router, 0, openBorrowOnly({
  collateralAsset, collateralAmount, permit{nonce, deadline, signature},
  borrowAmount, deadline
}))                      — or the same call through factory.createAccountAndExec
```

Permit2 pull → `venue.supply` → `venue.borrow(USDC)` → the borrowed USDC lands
in the account and nothing is deployed; the router emits `BorrowOnlyOpened`.

**The entry-HF floor is chain-enforced on this path.** It used to be a UI guard
only: the shipped flow built `execBatch([permit2, supply, borrow])`, never
touched the router, and opened a first-time user at HF 1.07 against an
advertised 1.55. `AaveV3Venue.borrow` now reverts `EntryHfTooLow(hf, floor)`
itself, so the old batch would revert too — and the product no longer builds
it (`web/test/plan.test.ts` asserts the three-call shape cannot be produced by
either entry point).

What a user hand-writing their own calldata can still do, stated plainly:
`account.exec(aavePool, borrow(...))` goes straight to Aave and can open at
Aave's full LTV, below Oilskin's floor. That is the same owner-only door the
exit guarantee is made of; closing it would let the account be trapped by its
own policy. What is impossible is any sequence *through the Oilskin venue*
that opens debt below the floor — which is every sequence the web, the keeper,
the router or `createAccountAndExec` can produce.

**cbZEC on Base (2026-11-27, MASTER-PLAN Next up 1).** The same `openBorrowOnly` call, with the cbZEC venue
(`GuardedMorphoBlueVenue`) lending on the Morpho cbZEC/USDC market. Its LLTV (liquidation loan-to-value) is 62.5 %.
The router calls `borrowAgainst(cbZEC, USDC, amount)`, and the venue checks the entry guard, then the worst
health factor against the registry's floor.
- The borrow amount is sized in USDC base units with the venue's own rounding: max borrow rounded down twice, debt
  rounded up.
- It is never more than 98.7 % of what the floor allows for the whole market position (a 1.3 % cushion since
  2026-11-28, Next up 89; 0.5 % before). A cbBTC or WETH borrow at the slider's stop is cut 1 %, as Aave's own app
  cuts a maximum borrow.
- A float sized at exactly the registry floor's HF would revert `EntryHfTooLow`.

The row is offered only when all three hold:
- `registry.isEnabled(cbZEC)` reads true;
- the lane read against the build's pins is open;
- the B20 probes for the wallet and the account are clear, with a multiplier of exactly 1e18.

It is hold or spot only: no pool deposit with cbZEC as collateral. A top-up names the whole position's health
factor.

## 3 · Unwind — close, repay, withdraw

Before signing, `web/lib/quote.ts` **fetches a real quote**: the pool's live
`sqrtPriceX96` with token order and `decimals()` read (not assumed),
cross-checked against the Chainlink price Aave uses, with the enforced floor
read back from `AerodromeSwapAdapter.minOutFor`. A pool more than 3 % from the
oracle is refused outright. Every failure is a refusal with a sentence —
never a smaller number.

```
execWithCallback(router, 0, unwind({
  collateralAsset, positionIds: [ids in one pool], band,
  swap: { quotedIn, quotedOut, maxSlippageBps ≤ 500, routeData: abi.encode(int24 tickSpacing) },
  repayAmount: max, withdrawAmount: max or 0 (below), deadline
}))
```

**`withdrawAmount` is decided by the chain, not the page** (FS-2, §9;
`decideUnwindWithdraw` in `web/lib/execute.ts`). The Close is simulated with
`max`. Only if the chain *reverts* that — for example `ExitHfTooLow` because
another position still owes, or `NothingToWithdraw` because an earlier Close
already took everything — and accepts the same Close with `0`, does it go with
`0`, and the plan says why before the button. A transport error (timeout, rate
limit) is never read as a refusal: `max` stays. A disputed venue price
(residual (b) below) sends `0` without trying `max`. The same question is asked
again at sign time; if the answer changed since the plan was shown, nothing is
signed and the plan is refreshed.

On chain (`StrategyRouter.unwind`): the batch's pool is derived from the first
id the account **actually owns** → `SnuggleLpVenue.closeMany(ids, band)` — each
id: collect yield (`claimStakingRewards` → `harvest`), take `performanceBps` of
the gain once per distinct token, then `withdraw(id)`; refused, re-keyed or
foreign ids are reported in `failed` and skipped, **at index 0 like anywhere
else** → `AerodromeSwapAdapter.swap(nonUsdcToken → USDC, amount, quotedIn,
quotedOut, maxSlippageBps, deadline, routeData)`, which enforces
`amountIn × quotedOut / quotedIn × (10000 − maxSlippageBps) / 10000` on the
amount actually swapped → `venue.repay(USDC, min(debt, held))` on **every**
venue the registry names for the asset (`venueOf`, then `previousVenues`) that
the account still owes, lowest health factor first, one `VenueRepaid` per venue
reached — a fixed repay against zero debt is a **no-op, not a revert** →
`venue.withdraw(asset, all)` from the venue holding the position → if a
withdrawal happened and any debt remains there, that venue's **global** health
factor must be ≥ the floor or `ExitHfTooLow`.

Works on a **disabled asset**; refuses through a **disabled venue**
(`VenueDisabled`) — then the owner's raw `exec` to Aave is the escape.
Proceeds land in the account; nothing is sent to the wallet here — see §4 for
`sweep`.

There is no `swapMinOut` any more, so the old "degrade the floor to 1 when the
cache is empty" fallback cannot be expressed at all: `ZeroQuote` is the
adapter's answer to an unpriced swap, and the web refuses to build the call.

## 4 · Claim — rewards to the wallet

```
account.execBatch([
  { SnuggleLpVenue, claim(ids, band, deadline), callback: true },   // one pool per call; net of performanceBps
  { StrategyRouter,  sweep([AERO, token0, token1]), callback: true } // whole balances → account.owner()
])
```

`claim` carries the same price band and deadline as every other
engine-touching entry point (every position is opened with `autoCompound =
true`, so a compounding harvest inside the engine can swap) and returns
`(fees0, fees1, rewards, uint256[] failed)`: an id the account does not own, or
one the engine re-numbered, or one in another pool is **reported**, never a
revert. `sweep` can pay only `IOilskinAccount(msg.sender).owner()`; it is the
single path from the account to the wallet that the router offers.

## 5 · Keeper protection grant (optional, revocable)

```
account.grant(keeper, Permission{
  target: StrategyRouter,
  selector: unwind((address,uint256[],(uint160,uint160),(uint256,uint256,uint16,bytes),uint256,uint256,uint256))  = 0x08435e75,
  maxValuePerPeriod: 0,
  tokenLimits: [{USDC, 2× the debt}, {collateral, 2× debt-equivalent}, {AERO, 1e23}, {each pool token, …}],
  period: 86400, expiry: now + 30 days,
  allowCallback: true
})
```

**`allowCallback: true` is required.** The router must call back into the
account to close and repay (a keeper's unwind may not withdraw collateral: the router refuses it, RT-20261126-12); a grant without it *looks live in the UI*
and every dispatch reverts `NotActivePeripheral` inside the router while the
position rides to liquidation. The keeper classifies that as a permanent
configuration error, escalates it, and broadcasts nothing; the dashboard's
keeper panel shows it as the distinct state `cannot-act`.

One grant is enough and one grant is all the keeper needs — the plan is a
single root `StrategyRouter.unwind` per pool. **Do not sign a
`SnuggleLpVenue.closeMany` grant**; it is no longer used and would widen the
keeper's surface for nothing. `web/test/keeper.test.ts` reads the keeper's own
`KEEPER_GRANT_SHAPE` from `agent/src/abi/oilskin.ts` and asserts the grant the
web asks users to sign is exactly the grant the keeper plans.

Budgets are product-policy caps sized at sign time
(`web/lib/execute.ts: grantTokenLimits`: 2× the whole **debt** in USDC — not
the position at sign time, because a compounded LP grows — 2× the
borrow-equivalent in the collateral and each pool token at the snapshot price,
`1e23` = 100,000 AERO per day). The chain refuses a zero line and a duplicate
token, and the web refuses both locally rather than letting the user pay gas to
learn it. A re-grant inside a live period does **not** refill the budget: spend
carries forward per token. What the budgets do **not** bound: value moved by a
protocol the call tree talks to (an Aave `withdraw`, an engine withdrawal) —
the grant's target and any peripheral it nests into are trusted code, which is
exactly why `allowCallback` exists and defaults to false. `revoke(keeper,
router, unwind)` or `revokeAll()` ends it; either is an owner transaction, and
`revoke` on a key that was never granted reverts `NotRevocable` instead of
emitting a `Revoked` event that means nothing.

## 6 · Keeper action — what the keeper sends

The keeper signs nothing on the user's behalf; it sends its own transaction to
the user's account (`agent/src/dispatch/keeperDispatcher.ts`), after reading
`grantOf` for the root call and simulating from its own address:

```
account.execAsKeeper([
  { StrategyRouter, unwind({ positionIds: ids_pool1, band, swap, repayAmount: 0,   withdrawAmount: 0, deadline }), callback: false },
  …one per pool, most valuable first…
  { StrategyRouter, unwind({ positionIds: ids_poolN, band, swap, repayAmount: max, withdrawAmount: 0, deadline }), callback: false }
])
```

**One root call per pool, and nothing else** — the same selector and target the
user signed. `unwind` closes the ids itself through the nested path, so no
second grant is needed; the account takes `allowCallback` from the grant, not
from the `callback: false` on the call. Only the last call repays, so one repay
sweeps everything the earlier closes produced plus any idle USDC; the router
spreads it over every venue the account owes, worst health factor first —
re-reading each venue's debt just before paying it, because two venues over one
Morpho market (a redeployed venue, MASTER-PLAN Next up 125) read one book and
the second must not be paid a debt the first already cleared — and
`confirm()` reads the receipt's `VenueRepaid` events — a receipt that leaves a
venue the account still owes untouched is FAILED, never CONFIRMED (`RISKS.md`
§8).

Which ids: **a fraction of the account's LP value**, not of the id count — ⅓ at
`repay`, ⅔ at `derisk`, everything at `emergency-unwind` — each id priced by
simulating the very call that would close it, and the whole action additionally
capped by the USDC actually needed to reach the rung's disarm. The band is the
pool's live `sqrtPriceX96` ± `BAND_TOLERANCE_BPS`; the swap quote comes from
that same live price. Collateral is never withdrawn (`withdrawAmount: 0`). The
account charges every direct token operation in the tree to the grant's budgets
and reverts `NotGranted` / `TokenNotBudgeted` / `TokenBudgetExceeded` /
`UnbudgetableSelector` otherwise.

The `warn` rung produces no transaction at all — it is a notification, and the
UI says so. It reaches the log channel and, when `NOTIFY_WEBHOOK_URL` is set,
an HTTP endpoint; there is no mailer and no per-user routing yet
(`RISKS.md` §10).

## 7 · Spot — CoW Protocol (Advanced mode)

1. `TradingSdk.getQuote({kind: SELL, owner, sellToken, buyToken, amount,
   slippageBps})` (`web/lib/cow.ts`).
2. If `allowance(sellToken, owner → vaultRelayer) < amount`:
   `sellToken.approve(vaultRelayer, amount)` [transaction], with
   `vaultRelayer` the pinned address (`COW_PROTOCOL.vaultRelayer`, `VERIFIED-BASE-FACTS.md`
   Addendum 19 §6), used only when `GPv2Settlement.vaultRelayer()` on chain returns the same
   address; on a mismatch or a failed read the page offers no approve (AUDIT-2026-11-22 RT-6).
3. The wallet signs the EIP-712 order (`postSwapOrderFromQuote`); the order is
   posted to the CoW order book.
4. `getOrder(orderUid)` polled: `open → fulfilled | expired | cancelled`. An
   unfilled order expires with nothing spent. Oilskin never holds the tokens.
   Slippage is bounded [10, 300] bps with a warning above 100 (`SLIPPAGE_*`).

cbZEC is one of the four spot tokens; its address is pinned and any other
`0xb2000…` address is flagged counterfeit (shared `classifyCbZecAddress`).
Exercised only in demo mode so far (no wallet in the build container).

## 8 · The user can always leave without Oilskin

Every position is the account's, and `exec` is owner-only with no other gate:
`account.exec(AavePool, withdraw(...))`, `account.exec(engine, withdraw(id,
false))`, `account.exec(token, transfer(wallet, amount))` all work with no
router, no venue, no registry state and no grant — and now genuinely as *plain*
calls, granting those targets nothing. The property
`invariant_userCanAlwaysExitViaExec` in
`contracts/test/invariant/Invariants.t.sol` probes it under snapshot after
random sequences, a glitching engine, a disabled asset, and token donations to
every peripheral.

## 9 · Signatures per ZEC holder action (counted from the code, 2026-11-23)

`MASTER-PLAN.md` §5 ("Signatures and friction") asks for this count before anyone tries
to reduce it. It was counted at `origin/main` `bb3ba2e`: six counters, one per §4 row,
each followed by an independent recount told to assume the first count was wrong. Every
row below survived the recount, with its corrections applied.

**What counts as a prompt.** Every approval the user's wallet asks for:
- a Base, HyperEVM or Solana **transaction**;
- an off-chain **EIP-712 signature** (EIP = Ethereum Improvement Proposal), such as
  Permit2's `PermitTransferFrom`;
- an **external send** the user makes outside Oilskin, in a Zcash wallet, an exchange or
  the Coinbase app. These are marked *ext*.

Connecting a wallet, switching chain and waiting are friction, not prompts, so they are
left out. What the keeper sends with its own key is not a user signature either: it is
listed so that no future reduction comes from widening the keeper's grant (§5 of the
master plan, D16).

**min** is a returning user with every conditional prompt false. **max** is a first-time
user with every conditional prompt true. *contracts only* means no screen drives the flow
yet; the number is what the shipped contracts and program require of the owner, at the
fewest prompts they allow (batched in one `execBatch` wherever the account permits it).

Other abbreviations: CCTP = Circle's Cross-Chain Transfer Protocol; PDA = program-derived
address; ATA = associated token account; SPL = Solana's token standard.

| §4 row | Lane | State | min | max |
|---|---|---|---|---|
| 1 Get ZEC in | to Solana (bridged ZEC) | in-app step built, switched off, not on a page yet | 0 | 2 ext |
| 1 Get ZEC in | to Base (cbZEC via Coinbase) | described, not performed | 0 | 2 ext |
| 2 Borrow | Solana, open (`/solana/new`) | built, not deployed | 2 | 4 |
| 2 Borrow | Solana, close (`/solana`) | built, not deployed | 3 | 5 |
| 2 Borrow | Base cbZEC, borrow and hold, open (`/new`) | built (2026-11-27); opens only after the founder's `setEnabled(cbZEC)`, which waits on the close (Next up 1b) | 2 | 4 |
| 2 Borrow | Base, borrow and hold, close | built (Next up 1b, 2026-11-28) | 2–3 | 2–3 |
| 3 Earn | Base, open leveraged LP (`/new`) | built; launch pool (D19) not built | 2 | 4 |
| 3 Earn | Base, claim (dashboard) | built | 1 per position | 1 per position |
| 3 Earn | Base, close LP (dashboard) | built; **unreachable live before FS-1** | 1 per position | 1 per position, +1 to sweep to the wallet (contracts only) |
| 4 Loop | Solana → Base pool | Solana half built; Base arrival encoded as one transaction, no screen yet | 2 | 4 |
| 4 Loop | Base pool → Solana (owner) | contracts only | 2 | 3 |
| 5 Long/short | Base → HyperEVM, fund and open | contracts only, **short only** | 1 | 5 |
| 5 Long/short | adjust an open short | contracts only | 1 | 4 |
| 5 Long/short | close and bring USDC to Base | contracts only | 3 | 4 |
| 5 Long/short | keeper grant on its own | contracts only | 2 | 2 |
| 6 Get ZEC out | Base: close, then USDC → native ZEC | close built; Door 1 off and not a transfer | 1 + route | 3 + 1 ext |
| 6 Get ZEC out | Solana: close, then bridged ZEC → native ZEC | close built; bridge-out not built | 2 + 1 ext | 4 + 2 ext |

### Row 1 — get ZEC in

**What the app does.** `/onboard` asks where the ZEC is and renders the routes in
`packages/shared/src/zecRoutes.ts` (`ZecRouteCard`, `BridgeCustodyNote`, and the Coinbase
door in `web/lib/onboarding.ts`). Nothing on that path signs, fetches a quote or a
deposit address, or tracks arrival.

The in-app step for the Solana lane is built and switched off (`web/components/ZecBridgeIn.tsx`,
`web/lib/entry.ts`, 2026-11-23; D16). When on, it asks the bridge for a quote, shows the deposit
address in full and follows the transfer's status. It asks the user's wallets for **no signature**:
the Solana wallet is connected only so its address can be read, and the one thing the user signs is
the Zcash send, in their own Zcash wallet, which is the external prompt already counted below. So
the numbers in the table do not change.

**The external prompts.**
- To Solana: an exchange withdrawal to the user's own Zcash address (if the ZEC starts on
  an exchange), then a Zcash send to the bridge's deposit address.
- To Base: a Zcash send into Coinbase, then "Send ZEC on Base" in the Coinbase app. The
  app's advice to send a small test amount first would add one more; it is advice, so it
  is not counted.

**Read 2026-11-23** (`ZEC-ROUTES-PARTIAL-2026-11-22.md` §6): a quote needs no NEAR account and no
signed intent, only the two addresses and an amount. **Still unknown:** whether a real transfer
adds a prompt, for example creating the recipient's ATA. That needs a real transfer (stage 1
item 1).

### Row 2 — borrow USDC against ZEC

**Solana open.** Each step is its own `wallet.sendTransaction` (`web/lib/solana/execute.ts`;
the adapter exposes no `signAllTransactions`):
- `init_account` — only when the page does not know the account exists. That includes a
  position read still loading or failed, which then asks a returning user to sign an init
  that fails on chain.
- `deposit`.
- `borrow`.
- `grant` — whenever the build names a Solana keeper and the borrow is above zero. The
  Solana wizard offers no way to untick it; the Base wizard does in Advanced mode.

**Solana close.**
- A USDC top-up from the wallet — the normal case, because accrued interest exceeds what
  sits in the account.
- `close_position`.
- `transfer_out` of the ZEC.
- `transfer_out` of the leftover USDC.
- Optionally `revoke_all`.

**Base open.** The same prompts as §1/§2 above, plus the grant:
- `approve(Permit2, max)` — only when the wallet's allowance to Permit2 is short (reduction 1,
  below): the first open with a token, not every open.
- The Permit2 signature.
- `openBorrowOnly`, through `createAccountAndExec` for a first-time user.
- The keeper grant (§5) — not asked again when the account's live grant already covers this
  open (reduction 2, below).

cbZEC opens here through `GuardedMorphoBlueVenue` (D18, D20; deployed by `Deploy.s.sol`, registered switched
off). Since 2026-11-27 the wizard reads the Morpho market and sizes the borrow in base units (§2). Two things are
still left before a user can open with cbZEC: the founder's `setEnabled(cbZEC)`. Closing one is built (Next up 1b,
below).

**Base close of a hold-only position** (Next up 1b, built 2026-11-28). One "Close the loan" per borrow-only
collateral on the dashboard (with LPs open, only cbZEC, which never backs one). Up to three prompts: a USDC
top-up from the wallet when the account holds less than the debt plus 0.1 % (the founder's margin), then
`unwind` with no position ids (repay max; withdraw max when the chain accepts it, else 0 and the plan says
why), then a separate `sweep` of the collateral and leftover USDC to the wallet, so a token its issuer blocks
fails alone and never undoes the repay. The debt is re-read at the click. Pin and price problems warn and never
refuse the close (the founder, 2026-11-28; D18).

### Row 3 — earn (LP)

**Open.** `approve` (first open with a token only) → Permit2 signature →
`openLeveragedLp` → grant, so 2–4 prompts.

**Close.** One `unwind` per position card. The collateral it withdraws lands in the
**account**, not the wallet. A sweep to the wallet is a second transaction that no screen
offers.

**Claim.** One `execBatch([claim, sweep])` per position. The contracts take every id of
one pool in a single claim.

The pools this code points at are the Aerodrome ones whose rewards ended 2026-10-22; the
launch pool (D19, USDC/cbZEC on Aero) has no venue yet.

### Row 4 — loop across chains

**Deploy direction, Solana → Base pool.**
- `set_base_account` — first loop only.
- `deposit_for_burn`.
- On Base: `receiveMessage`, `openLpOnly`, `setSolanaRecipient` (first loop only) and the
  `closeLpAndBurn` grant (if cross-chain protection is chosen).
- While new LP entries are closed (D26), `encodeLoopArrival` refuses: the batch would revert
  on `openLpOnly`. `encodeLoopDeliveryOnly` is the same batch without the open (delivery and, on a
  first loop, the return address — plain calls): the bridged USDC lands in the account, idle while
  the Solana loan keeps accruing.

Both burns name `destinationCaller` zero. The user's own account can therefore deliver
the message inside the same `execBatch` / `createAccountAndExec` as `openLpOnly` and
`setSolanaRecipient`, so:
- **a returning crossing is 2 prompts** (one per chain);
- **a first one is 4 at the contracts' floor**;
- **6 if every call goes alone**.

The web now encodes the floor (`encodeLoopArrival`, reduction 3), and `loop.ts` lists the
Base receive as one transaction that also records the return address. The "four more
signatures" line on the old Solana sign screen went with the front-end cut (`9bda4f8`).

**Return direction, Base → Solana, owner-started.**
- `closeLpAndBurn`.
- `receive_message` on Solana.
- `setSolanaRecipient` if it was never set.

No screen drives this yet. The keeper delivers only its own burns.

### Row 5 — long or short (perps)

**As built the venue opens only a short.** `open` sends `isBuy = false` and the health
library refuses a long (`NotAShort`). §4's "long or short" is therefore not yet true in
code.

**First open, at the contracts' floor:**
- A wallet → Base-account USDC transfer — no router function pulls from the wallet.
- One Base batch: `setPerpRecipient` + `burnToPerp`.
- One HyperEVM batch: `receiveMessage` + `fundCore`. The account is created here if needed.
- One HyperEVM batch: `open` + `setPerpGrant` + `setBaseRecipient`.
- `account.grant(keeper, protect)`.

That makes **5 prompts and a chain switch**. The grant must come from the owner directly,
so it never batches.

**Exit.**
- `reduce`.
- `withdrawToEvm`.
- `burnToBase`.
- Optionally one Base batch: `receiveMessage` + transfer to the wallet.

The per-block owner guard keeps `reduce` and `withdrawToEvm` in separate blocks.

**The wallet also needs HYPE for HyperEVM gas.** No flow says how a ZEC holder gets it.

### Row 6 — get ZEC out

**Base.**
- The close (row 3), optionally a sweep.
- The USDC send to the NEAR Intents deposit address.
- A re-shield in the user's Zcash wallet, *ext*.

`ZecExitStep` (Next up 20, built dark) is off by default (`NEXT_PUBLIC_ZEC_EXIT_ENABLED`) and, with the flag
on, shows only its closed reason until `/v1/exit-readiness` says the facts file is read. Once open it is
mounted after a FINISHED unwind: a sweep of the account's USDC to the wallet (1 prompt, skipped when there
is none), then one USDC transfer from the wallet for exactly the quote's amount (1 prompt). 1Click's terms
need the wallet as sender, so the close and the send stay separate transactions. On Base this BUYS ZEC with
the USDC (a sale), and the step says so before the button.

**Solana.**
- The row 2 close, 2–4 prompts.
- The bridge-out (Next up 20, built dark): after the close, one transaction from the wallet sends exactly
  the quote's amount of Solana ZEC (or USDC) to 1Click's deposit wallet, creating its token account if
  missing (1 prompt).
- The re-shield, *ext*.

### What the count turned up

**Fixed in the same commit as this section — safety exception, master plan §2:**
- **FS-1: the live Close could not start.** The unwind plan is signable only once a swap
  quote exists, and SignStep's Start stays disabled until it is. The quote was fetched only
  inside `runUnwind`, which only Start can reach. The dashboard now fetches the quote when
  the Close panel opens (`web/app/dashboard/page.tsx`); `runUnwind` still re-quotes at sign
  time. Pinned by `web/test/dashboard-close.test.ts`.
- **FS-2: two positions could not be closed one at a time.** Every Close sent
  `withdrawAmount = max`. With two positions, the first Close reverted `ExitHfTooLow`
  whenever its proceeds did not clear the loan. When they did clear it, the second found
  nothing to withdraw (`NothingToWithdraw` on Morpho). The only exit left was a hand-built
  `exec`.

  The fix asks the chain (§3, `decideUnwindWithdraw`): `max` unless the chain reverts it
  and accepts `0`. A first version decided from the page's own read (is this the last
  listed position, is collateral listed). An adversarial review rejected it: the list can
  be 30 s stale after a keeper close, and a collateral row can fail silently. Either would
  have sent `0` where `max` worked, stranding the collateral with no button left.

  A Close that withdraws nothing is also no longer refused by a price dispute (RISKS §8
  residual (b)), since no collateral leaves. Pinned in `web/test/execute.test.ts` (FS-2
  cases, including a transport error that must not trigger the fallback),
  `web/test/plan.test.ts` and `web/test/dashboard-close.test.ts`.
- **The Close copy said the collateral returns "to your wallet".** The venues withdraw to
  the account. The plan sentence and the done message now say so, and a Close that keeps
  the collateral says why. That includes the case the dashboard still has no button for:
  the last position closed with debt left, where the way out is the account's owner-only
  `exec` (§8).

**Reductions the contracts already allow without widening the keeper or Oilskin.** The
founder decides which are worth building:
1. **Done 2026-11-23.** Read the Permit2 allowance in `/new`. The approve titled "(one
   time)" was asked on every open, because the page never passed `permit2Allowance`. The page
   now reads it, and `runOpen` reads it again at sign time and decides from that read. A
   stale "enough" cannot leave the Permit2 pull to fail, a stale "short" costs no prompt, and
   an unreadable allowance at either read means asking. A skipped approve is shown as "not
   needed", never as a sent transaction. The wrong-chain refusal that the approve used to give
   first now runs before any prompt. −1 per open after the first. Tests:
   `web/test/execute.test.ts` (reduction 1), `web/test/new-allowance.test.ts`.
2. **Done 2026-11-23.** Skip the grant when the account's live grant already covers this
   open (`grantCoversOpen` in `web/lib/keeper.ts`). That means the same call, keeper and
   callback flag this build asks for, the same daily window, more than the keeper's 7-day warning left before it
   lapses, and every budget line at least what this open sizes. `/new` decides it for the
   plan, and `runOpen` reads the grant again at sign time; an unreadable grant, a short line
   or a near expiry means asking, with budgets re-sized.

   **It rarely saves a prompt.** The USDC line is exactly 2× the debt it was sized for, so
   any open that adds debt outgrows the live grant and is asked again. It saves one only
   when the debt after the open is no more than the debt the live grant was sized for: after
   a repay, or a closed position. The change's real weight is FS-4 below.

   Building this found **FS-4** (`AUDIT-2026-11-22.md`). `/new` sized the grant from this
   position's borrow and this position's tokens alone, and `account.grant` replaces the
   lines, so a returning user's open shrank the keeper's budget under the rest of the
   account. Now:
   - the grant is sized from the debt after the open, over every held pool;
   - the new sizing wins for every token it lists; a live line it does not list is carried
     forward only while some held position could not be sized, here and on the dashboard;
   - a held pool with a token this app does not know is skipped, never a reason to block; a
     new one opens without protection, said on the review step first;
   - a live grant that cannot be read in full refuses, since a re-grant would delete what it
     could not see;
   - a debt that cannot be read refuses, by name, before any prompt.
3. **Done for the loop, 2026-11-23.** Batch `receiveMessage` into the destination account's
   own batch. `encodeLoopArrival` (`web/lib/crosschain.ts`) builds the Base arrival as one
   owner transaction:
   - deliver Circle's message, as a plain call that grants the transmitter nothing;
   - record the Solana recipient, on the first loop only;
   - `openLpOnly`, the only call with callback rights;
   - for a first-time user, all of it through `createAccountAndExec`, which also deploys the
     account the message minted to.

   `contracts/test/LoopArrivalBatch.t.sol` proves it on the contracts, including that a
   message minting elsewhere cannot fund the open (with no idle USDC on the account the whole
   batch rolls back). When anyone else has already delivered the message, the batch leaves
   the delivery out (`deliver: false`) and still records and opens in one transaction. The
   mainnet transmitter is used only on a Base mainnet build; elsewhere it must be named. −2 Base prompts on a first loop and
   −1 on later ones. No screen signs the crossing yet (stage 3); this is the encoding it will
   use.

   **The perps leg (row 5), 2026-11-23, the founder's go-ahead for this stage-4 piece.** Both
   of its arrivals are one owner transaction each. `contracts/test/PerpArrivalBatch.t.sol`
   proves both on the contracts, plus, on HyperEVM, a third party delivering first:
   - **On HyperEVM:** `[receiveMessage, fundCore]`, or through `createAccountAndExec` for a
     first-time account, encoded by `encodePerpArrival`. `fundCore` reads only the account's ERC-20 balance, so it sees the
     mint at once. `open` cannot join, because it reads HyperCore through the precompiles.
   - **On Base, the way home:** `[receiveMessage, USDC.transfer(wallet)]`, encoded by
     `encodePerpHomeArrival`.

   The test covers the EVM half only, against mocks. Whether HyperCore credits the spot leg
   and a never-touched account is still D0b items 3–4 (`VERIFIED-PERPS-FACTS-2026-09-14.md`
   §7.6), open for `fundCore` however it is signed.

   Opening a short is therefore 5 prompts at most, and closing one and bringing the USDC to
   the wallet 4, as row 5's table already counts. No screen signs either yet.
4. **Done with 3.** `setSolanaRecipient` rides in the same transaction, and `loop.ts` now
   lists the receive step as one transaction that records the return address. Without the
   recipient the pair stayed half-linked.
5. Claim every id of a pool in one call: −(n − 1) for n positions in one pool.

**Copy that promised fewer prompts than the code takes:** none left. `/new`'s "Four
choices, one transaction" was rewritten to name each prompt (`bc659a8`, `1c91b02`), and the
Solana sign screen's "four more signatures on two chains" went with the front-end cut
(`9bda4f8`).
