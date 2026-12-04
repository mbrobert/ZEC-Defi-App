# Red team — 2026-11-27

## Second session — CON-10, the cbZEC lane's Base venue (hunted clean)

A second red-team session ran beside the cursor owner, with disjoint ids (RT-20261127-50 and up) and the cursor
left alone. Target: the contracts where cbZEC collateral will sit under D18 — `GuardedMorphoBlueVenue`,
`MorphoBlueVenue` and `ChainlinkOracleAdapter` (the cbZEC entry guard), read at `55d4177`; none of the three, nor
`StrategyRouter`, changed since `9d05fac`. HF = health factor; TWAP = time-weighted average price; LLTV =
liquidation loan-to-value.

No finding survived. What was tried, and why each died:

- **Guard bypass on the way in.** Every entry reaches `_beforeEntry`: `supply` (`MorphoBlueVenue.sol:130`)
  and both borrow doors through `_borrowIn` (`:190`, the market actually chosen). The owner's raw `exec` to
  Morpho skips it by design (the owner's own key). Anyone can call Morpho's `supplyCollateral` on behalf of an
  account, which only gives the account collateral.
- **Outsider shaping the borrow fallback.** Dust collateral donated into another market can make
  `_marketForBorrow` pick a market that cannot carry the borrow. Morpho then refuses it: denial of one call, no
  loss.
- **Outsider griefing repay or close.** `repay` reads debt and shares inside the call, so a stranger's
  repay on the account's behalf cannot desynchronise it. Paying off the whole debt first to make a close
  revert `NothingToRepay` costs the attacker the victim's debt.
- **Withdraw gated by another market.** `_withdrawGated` (`StrategyRouter.sol:1086-1095`) checks the venue's
  WORST market, so with debt below the floor in one Morpho market, collateral in a debt-free market of the
  same venue cannot leave through the router. Not reachable at launch: the deploy registers cbBTC and WETH at
  Aave (`Deploy.s.sol` register calls), so an account holds only cbZEC at the Morpho venue, and the owner's raw
  `exec` withdraws from an isolated market directly. Re-check if an asset is ever moved to the Morpho venue.
- **Adapter maths.** The decimals path (feed 18 → E8, cbZEC 8, USDC 6, USDC as token0), the TWAP tick floor
  toward −∞, the sequencer rule, the round checks, and the guard-against-market gap all match the market
  oracle's 1e36 scale. A broken peg, a stale feed or a sequencer outage refuse entry, never an exit.
- **Entry denial by a pushed TWAP or a USDC depeg.** Either can trip `PegBreak` and refuse new entries; that
  locks nothing and is the guard doing its job (RISKS §4). Not filed.

Known and accepted, not re-filed: Morpho liquidates on the market's own oracle, which prices ZEC rather than
cbZEC and has no staleness check (Addendum 20, D18), and the deploy's guard inputs are env-overridable
(RT-20261124-4, Suspected).

## Second session, second pass — CON-11, the MaxFi/Snuggle engine venue (hunted clean)

Read `SnuggleLpVenue` at `34480f3` (unchanged since `ee19c00`), with the router's `_closeAndSettle`. LP =
liquidity provision; MaxFi/Snuggle = the third-party engine that holds the positions. D19 and D37 take the engine
pools off the menu at launch, but `Deploy.s.sol` still deploys this venue and hands it to the router, so it was
attacked as code that ships.

Live reads, read-only, public RPC (Base mainnet), block 62,992,037: the engine proxy's EIP-1967 implementation
`0x359f90ee4c2e21cbf6e32c5a062eeef306822d28` and admin `0x7885d796eeb6862dc798afa69dce8a0b25f486cb`, both
unchanged since `VERIFIED-BASE-FACTS.md` Addendum 4 (2026-09-10); `maxPositionsPerUser()` 500; `paused()` false;
`poolIdsCount()` 262 (214 on 2026-09-10); the end of an empty list still reverts with no data under the venue's
200,000-gas stipend.

No finding survived. What was tried, and why each died:

- **Planting ids to blind the keeper.** The engine mints only to `msg.sender`, and `positionIndexInUser`
  ties every listed id to the account whose list holds it (Addendum 4), so an outsider cannot add to a
  victim's list. The engine's own cap of 500 per user sits below `MAX_ENUMERATION` (512), so
  `TooManyPositions` is unreachable. The router never enumerates on chain: the keeper passes ids to `closeMany`.
- **Duplicate, foreign or other-pool ids in `closeMany` and `claim`.** A second copy of an id is no longer the
  account's once the first copy is withdrawn (or its withdraw is refused), so it lands in `failed`. A foreign or other-pool id is skipped. The batch's
  pool is the first id the account owns, the same rule as `_closeAndSettle`, so the router sells the tokens the
  venue paid out.
- **Performance fee charged on principal.** `_collect` snapshots the balances before the claim of each id and
  withdraws afterwards. The fee is taken once per distinct token, a failed fee transfer leaves the user
  untaxed, and nothing but the engine call moves the account's balance inside the window.
- **Refund folding.** `_refund` is capped at what was sent, and a refused fold leaves the tokens in the account.
- **The keeper's price band.** `_checkBand` caps the band's width and adds the time-weighted average price (TWAP)
  check on the keeper path, against the pool `approvedPools` names.

Third-party trust, accepted and not re-filed: MaxFi's proxy admin can upgrade the engine, or repoint an
`approvedPools` entry's pool and tokens, and so take the engine's principal or point the band check at a pool
it controls (`RISKS.md` §12 and its closing trust list; CON-11). Nothing watches the implementation slot yet. The registry has grown by
48 entries since September, so the curated engine ids should be re-read if any engine position exists when
7b-2 retires them.

## Second session, third pass — RT-20261127-50 (the Solana dashboard's health factor)

The third pass hunted the web's read paths for a read that fails and is shown as a reading. HF = health factor.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261127-50 | Low | Closed (1ac7122, verified 2026-11-27) | In a live Solana session, a yield service that is down or answers after 6 s makes `useSolanaBorrowView` return the 2026-09-12 demo snapshot (`web/lib/solana/hooks.ts:49`, and `:52` as the first render), and the dashboard's position card computes the holder's real HF, its band chip and the collateral value from that snapshot's ZEC price (`web/components/solana/SolanaPositionCard.tsx:24-28`, fed by `web/app/solana/page.tsx:21`). The only sign is "(snapshot)" after the price line. Attacker: anyone who can keep the public yield service from answering (no rate limit, WEB-12), or no attacker at all when it fails on its own. Prize: a holder told "Healthy" on a loan that today's price may have pushed toward liquidation, who then does not act. | local `redteam/RT-20261127-50` @ 391ba2a99a8f912c23f48f97a048743b172eb859, from `web/` on that branch: `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-snapshot-hf.test.ts` (1 pass, 2 fail) | `1ac7122` (by the second session). Verified by the cursor owner: the original test (391ba2a) passes 3/3 unchanged on main; the import is byte-identical |

**Attacker and preconditions.** A holder with a live Kamino loan opens `/solana` while the yield service is
unreachable or slow. It is a public GET server (`services/yield`) with no rate limit, so keeping it from answering
costs little. Nothing needs a key.

**Steps.** `useSolanaBorrowView` catches the failed fetch and returns `demoSolanaBorrow()`, and it starts every
render from the same snapshot (`placeholderData`). `SolanaPositionCard` multiplies the holder's real collateral by
`view.zecPriceUsd` (1,126.80425, the 2026-09-12 capture) and the snapshot's liquidation threshold. The proof renders
the real card for a 10 ZEC / 3,000 USDC loan with the snapshot view, and gets HF `2.442` and the chip "Healthy".

**What the attacker walks away with.** Nothing directly. The cost falls on the holder: the dashboard is the
product's own statement of how the loan stands, and the card's doc comment says the HF is "recomputed from Scope's
price". A holder who relies on it in a falling market and does not add collateral or close pays Kamino's
liquidation penalty.

**Why Low.** No signature depends on it: the open refuses a view that is not live (`web/app/solana/new/page.tsx:112-115`,
`canSignWithView` and the Scope price cross-check), and the close (`runSolanaClose`) and revoke take no input from
the view. The keeper reads its own prices. The loss needs a market move and a holder who acts on the screen.

**The smallest fix accepted.** In a live session, a failed or pending fetch yields `unavailableSolanaBorrow(...)`
(already in `web/lib/solana/yield.ts`), never the snapshot, and the card shows "unreadable" for HF, band and value
whenever `view.source !== "live"`. Better still, price the card from the Scope read the open already uses
(`useZecChainPrice`), as its doc comment says it does.

**Fix versus bypass.** All three tests pass. A fix that only relabels the price line, or that keeps a snapshot
number on screen beside the word "snapshot", is a bypass: a live loan's HF must never be computed from a view that
is not live. Re-check the same fallback in `useLoopForecast` (`hooks.ts:70-81`) if it ever feeds a live position.

## Second session, fourth pass — RT-20261127-2 verified; RT-20261127-51 (the keeper's transaction outgrows its packet)

**RT-20261127-2, verified (85dbdf3, f7ed70b, 4c9385e, 58cecdc).** A fresh keypair-free build of main `0c8d3b8`
(`cargo build-sbf`) on a localnet started with `ORACLE_MOVE_FIXTURE=1 MARKET_OWNER_FIXTURE=1`:
`redteam-oracle-config.spec.ts` passes 5 of 5. The spec differs from `a064ccd` in its call shape only (its helpers pass
the reserves' configured oracle accounts); no assertion changed. Bypasses tried, all dead: `kamino.scope_prices` is no
longer address-pinned, but the program reads a price only through `find_oracle` (key equal to the feed the ZEC
reserve's own config names) and `read_scope_price` checks the account's owner is Scope; the reserves, the market and
the mints are still pinned by address; the instruction's remaining accounts are used for nothing but oracle
candidates, and a candidate no slot needs is ignored; a second feed on one reserve (the spec's move) and a different
feed per reserve are followed; a Pyth or Switchboard slot makes the keeper's sale refuse `SaleOracleNotScopeOnly`
while repays and the owner's exits still refresh with that account; a client one read behind is refused by name
(`OracleAccountMissing`) and re-reads.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261127-51 | Low | Closed (e980503, verified 2026-11-27) | RT-20261127-2's fix makes every instruction carry the oracles the reserves name as extra accounts, but the keeper still sends `keeper_protect` as a LEGACY transaction (`agent/src/solana/dispatcher.ts:390`, no address lookup table), 32 bytes per account against Solana's 1,232-byte packet. Today's shape with both reserve farms on is 1,135 bytes. Attacker: Kamino's market owner key (or routine oracle maintenance), adding a Pyth price, a Switchboard price and a Switchboard TWAP account to the ZEC reserve (three `update_reserve_config` calls) while both farms are on. Then every `keeper_protect`, a repay-only rung from idle USDC included, is 1,234 bytes and `dispatch` throws `Transaction too large: 1234 > 1232`: keeper protection is off while klend and liquidators keep working. The owner's own exits still fit (withdraw and repay 1,018 bytes); the owner's one-button close passes the limit only at seven extra oracles with both farms (1,241). | local `redteam/RT-20261127-51` @ 031d9b3e00da53d0b342d9e8a5e4ddd89a77ca11, the deployment's lookup table configured in the rig, from `agent/` on that branch: `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-oracle-txsize.test.ts` (1 pass, 1 fail) | e980503 (keeper_protect stays legacy when it fits and goes v0 over CCTP_LOOKUP_TABLE only when over 1,232 bytes; table failures are named FAILEDs). The original test (031d9b3) passes 2/2 unchanged on main; a three-lens bypass hunt found none. An over-size last resort with no usable table still reaches RT-20261126-1's abandonment (open, Next up 38) |

**Why Low.** It needs Kamino's market owner to configure three more oracles on the ZEC reserve with both farms live, and
it costs no funds: the owner can still repay and withdraw. But it switches the keeper off for every account at once, which
is the prize RT-20261127-2 was about, reached by size instead of by address.

**The smallest fix accepted.** Send `keeper_protect` as a v0 transaction over the deploy-time lookup table the
cross-chain path already loads (`CCTP_LOOKUP_TABLE`, `solana/scripts/lookup-table.mjs`), which holds the Kamino context;
keep the legacy transaction as the fallback when no table is configured or it cannot be read, so a table failure never
switches protection off; and catch the size error inside `dispatch` as a named FAILED rather than a throw. A fix that only
trims accounts is a bypass: the next added oracle overflows it again. This session is taking the fix (the cursor owner
agreed); it is a keeper money path, so its plan goes to the founder first.

**RT-20261126-40, corrected.** `a86f948` also required a keeper's quote to sit at or below spot before a leg is kept.
That re-introduced Next up 9's lock: in the falling market that fires a rung, the honest keeper's quote is above spot when
it lands, so a thin pool's protective unwind reverted (proved with a 0.3 % move). `2ebc613` restores design A as the
founder chose it, and pins the 1-2 % skew-edge window as a stated residual (RISKS §13).

## Second session, fifth pass — 5717d0e, the cbZEC wizard's facts (Addendum 30), re-read clean

Range: `5717d0e`, the only commit after the cursor owner's pass end (`80373b4`) that touches a scoped path
(`docs/VERIFIED-*`). It is the trust anchor for MASTER-PLAN Next up 1 (the Base cbZEC wizard), so every number was
re-read independently, read-only (`cast call` / `cast block` on `https://mainnet.base.org`), at the addendum's own
block 63,099,130 (timestamp 1795810201, as recorded).

Every chain read reproduces exactly: `idToMarketParams` (USDC, cbZEC, oracle `0xa3CB…A272`, IRM `0x4641…2687`, LLTV =
liquidation loan-to-value 6.25e17) and the id recomputed as `keccak256(abi.encode(…))`; all six `market(id)` fields;
the oracle's `price()` 7.4573894e36, `BASE_FEED_1` `0xC4a1…4890`, `SCALE_FACTOR` 1e16 and zero for the other feeds and
the vault; both ZEC/USD proxies' `latestRoundData()` (same answer and timestamps, phase 2 and phase 1 round ids),
`aggregator()`, `owner()`, zero `proposedAggregator()`, 18 decimals; cbZEC's `multiplier()` 1e18, `totalSupply()` and
Morpho Blue's balance; the B20 probe `transfer(self, 0)` from Morpho Blue returns `true`; the Aero pool's `slot0()`
(tick −20,063), `fee()` 1,384, `liquidity()`, `token0()`, `factory()` and `observe([1800, 0])`. The derived figures
check out too: free liquidity and 85.59 % utilisation, 466.09 and 372.87 USDC per cbZEC, the 4,556 s feed age, 69.3 %
of supply in Morpho, −30.4 bps spot against the feed, the mean tick −20,079.68 rounded toward −∞ to −20,080, and
liquidity 28.6 % lower. The code pins the proxy the addendum names (`Deploy.s.sol:73`, `packages/shared/src/base.ts:160`).

Tried and not filed: **the market liquidates on one ZEC/USD proxy (`0xC4a1…`, not in Chainlink's directory) while the
guard and the keeper read another (`0x69e5…`, the directory's).** Today both point at one aggregator. If Chainlink's
4-of-9 owner ever repoints one and not the other, entry is refused by the guard's market-gap check
(`MarketOracleDiverges`), and the keeper acts on the more pessimistic of the venue's own health factor (the market's
oracle) and its feed-implied one (`agent/src/engine/venueValuation.ts:56-61`), so a divergence makes it act sooner,
never later. The residual is the directory proxy itself going silent past the keeper's 90,000 s floor (then UNKNOWN),
which is the feed Chainlink maintains.

# Seventh hunt (2026-11-27) — the cursor owner

Range `9d05fac..69423a2`. Read: 7b302e7 and 141244c (the direct venue on Aero's gauge, the deploy's pool guard),
3120924 (the RT-20261124-19 fix), 6fa248c (engine pools on the SwapRouter's factory) and the docs commits. Then
a hunt on the keepers and the Solana program, aimed at the classes that paid last time: Kamino settings the
keeper treats differently from klend, errors that escape one record, account-wide records, third-party
fields read and ignored, the cross-chain burn, discovery and account authenticity, the keeper's sale
economics, and the owner's exits on Solana. Eight attackers, three refuters per candidate (code path, threat
model, reproducibility), one proof per survivor, each re-run here from its recorded sha. Abbreviations: HF =
health factor; LP = liquidity provision; CCTP = Circle's Cross-Chain Transfer Protocol; PDA = program-derived
address; RPC = remote procedure call (the node a keeper reads through); TWAP = time-weighted average price.

## Fixes verified

- **RT-20261124-19 (High) — Closed (3120924, verified).** `keeper_protect` now takes `keeper_zec`
  (`token::mint = ZEC`, `token::authority = keeper`) and PDA-transfers exactly the ZEC Kamino released into
  it inside the same instruction; no `approve` is made. The original spec from `426b9d5`, imported with
  call-shape edits only (empty farm groups, `keeperZec` named; the diff was read line by line), passes on a
  keyless localnet built from `594d785`: the keeper ends with exactly the ZEC it paid for, the owner's
  `transfer_out` takes none. My other two Solana specs, edited the same way, pass too: `redteam.spec.ts`
  28/28 and `redteam-farm.spec.ts` 6/6. A bypass hunt on the fix (three attackers: value, liveness, program
  accounting) found nothing that reopens it; two Lows it found are filed or noted below (RT-20261127-14; the
  audit request still describes the delegation, see the notes).
- **RT-20261126-4 (Low) — Closed (3120924, verified).** The collect step and the delegation are gone, so no
  sale is left to collect on any later tick. Its test (`bb10439`) asserts the removed step and is retired.
- **RT-20261124-30** stays as it is: the builder proposes re-Accepting it under Next up 10 (the gate passes by
  refusal, with the 88.7 % residual stated). The red team will decide when item 10 lands.

## Findings

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261127-2 | High | Closed (85dbdf3, verified) | Kamino's market owner moves a ZCASH reserve to another Scope price account, and every program exit locks. `kamino_ctx.rs:53` pins `scope_prices` to `SCOPE_ORACLE_PRICES`; `kamino.rs:516` builds every `refresh_reserve` with none/none/none and that account; `refresh_all` (`kamino.rs:650`) refreshes BOTH reserves before every klend call (deposit, borrow, repay, withdraw, close, `keeper_protect`, `deposit_for_burn`) · the market owner key (market `immutable = 0`), maliciously or as routine oracle maintenance · one `update_reserve_config(UpdateScopePriceFeed)` on either reserve · every Solana position's ZEC is frozen and keeper protection is off until a program upgrade, while klend (and liquidators, who build from the reserve's live config) keep working | local `redteam/RT-20261127-2` @ a064ccdd622f9d22d0fe2bdfd1ecba15c62c8a8e, `solana/tests/redteam-oracle-config.spec.ts` (keyless localnet plus two read-only mainnet clones, see the section): 2 passing, 3 failing `InvalidScopePriceAccount` | 85dbdf3 (program: each reserve's refresh takes the oracle accounts its own config names; a sale needs Scope to be the ZEC reserve's only oracle), f7ed70b (keeper), 4c9385e (web), 58cecdc (yield, docs) — by the cursor owner on the founder's instruction; the original spec (a064ccd, call-shape edits only) fails 3/5 on the pre-fix program and passes 5/5. Not Closed until a reviewer who did not write it verifies it |
| RT-20261127-4 | Medium | Closed (33a8711, verified 2026-11-27) | The cross-chain burn closes the LP that backs a Base loan on the same account. One owner has one `OilskinAccount`; `closeLpAndBurn` (`StrategyRouter.sol:637`) and `setSolanaRecipient` (`:584`) have no debt or LP-only condition, and `dispatchBurn` (`keeperDispatcher.ts:777`) → `planBurn` (`policy.ts:312-370`) names every LP id the account holds · no attacker: two honest keepers on one price fall (a lying Solana RPC, RT-20261126-6, makes it on demand) · a Solana rung burns the Base leveraged position's LP to Solana; the Base keeper then has no LP and no idle USDC, so `planAction` returns nothing · the Base loan is unprotected and liquidated; its penalty, plus Circle's fee | local `redteam/RT-20261127-4` @ 88289ffe4d373a45d06e6371bab05cda6d100ea4, `forge test --match-path test/redteam/RedTeamBurnSharedAccount.t.sol` (1 fail: debt 30,000 USDC unchanged after the burn) | 33a8711: a keeper closeLpAndBurn is refused while the account owes more than dust on any venue (KeeperBurnWithBaseDebt); the owner's own burn is unchanged. The original test (88289ff) passes unchanged. The rule reads pending registrations, which RT-20261127-23 turns into an instant owner lever |
| RT-20261127-5 | Medium | Closed (89becc5, bd4dbef, f8bc315, ad49e56; verified 2026-12-03 by the triage batch's independent verifier) | The cross-chain reserve can never answer the repay rung it exists for. `reserve_units_for` (`health.rs:143`) sizes it to lift HF from exactly the rung; the rung fires only strictly below it (`keeper_protect.rs:77-85`), so the need always exceeds the reserve. `planProtect` plans repay-only only when idle ≥ need (`policy.ts:92`), else a sale that, with the default keeper capital of 0, is refused "keeper capital short" (`:129`, transient) and abandoned; repay is never bridged (`pair.ts`); on chain a partial repay is `ProtectionIneffective` (`keeper_protect.rs:297`) · no attacker · protection is off from the repay rung to the de-risk rung for every loop position, the reserve unused | local `redteam/RT-20261127-5` @ 375b32f0d3ff4c8634d890c5d96b0821831302a9, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-solana-reserve-short.test.ts` (from `agent/`; 3 pass, 1 fail) | `89becc5`+`bd4dbef`+`f8bc315` (+`ad49e56` spec tolerance): original proof 375b32f0 4/4 on main d88905a with the documented saleAllowed/zecChecksWhole setup edit (3/1 verbatim only because those fields did not exist when it was written); localnet reserve-repay-rung.spec 3/3 on main vs 0/3 on the 89becc5^ program; agent 1065/1065, program 50/50; no bypass held. |
| RT-20261127-6 | Medium | Closed (2a81169, 643f544; verified 2026-12-03 by the triage batch's independent verifier) | On the Solana and perps keepers a dispatch that stalls on its deadline is never counted, escalated or quarantined. `solana/monitor.ts:308` (resume) and `:439` (fire), `perps/monitor.ts:297` and `:458` return on `DeadlineError` before `recordResult`; the Solana dispatcher's own read deadlines raise the same class · a slow or withholding RPC, or an ordinary provider slowdown · every rung, the emergency one included, retries for ever with attempts 0 and the owner is told only that the rung fired · protection off without a word (the Base keeper's C-HIGH-3 quarantine was never ported) | local `redteam/RT-20261127-6` @ b011a03339aa5ee461d88aad9b626e8e5cfd4001, `… --test test/redteam-keeper-dispatch-deadline-silent.test.ts` (from `agent/`; 2 pass, 2 fail) | `2a81169` `643f544` (imported proof 4/4 on main b6ded5a (setup-only diff from b011a033); mutation flips the Solana stall case; 4 bypass probes held; agent 1272/1273 (liveness timing); note: maxRecordStalls not wired from env) |
| RT-20261127-7 | Medium | Closed (7473cb3, 2160d2e, bafea46, 589b8b6, a1eb858; verified 2026-12-03 by the triage batch's independent verifier) | Empty accounts use up the independent-price API's quota, and the perps keeper marks every real position UNKNOWN. `PerpsReader.snapshot` fetches the independent mark once per account per tick (`perps/reader.ts:260-266`), before an empty account returns NO_POSITION, so P3 (`perps/valuation.ts:108-110`) fails closed once the venue's API answers 429 · an outsider creating accounts through the public factory (gas only); the Solana reader has the same per-account call (`solana/reader.ts` `zecUsd()`), not proven here · with 20 empty accounts and a 5-call quota the victim's repay rung never ran in 3 ticks, and 14 escalations went out · protection off for every real short | local `redteam/RT-20261127-7` @ 6ff3d49d373ae704262797dda8c5ff558f0fe085, `… --test test/redteam-independent-price-amplification.test.ts` (2 pass, 1 fail) | `7473cb3` `2160d2e` `bafea46` `589b8b6` `a1eb858` (perps bypass d02c2bf 9/9 identical; Solana twin probe 095ed9d SAFE OUTCOME + victim control pass with a moving host clock; original 6ff3d49d SAFE OUTCOME passes once its stale evaluated===21 harness line is dropped; builder tests 35/35 on main 78fb26a; residual: a failing source is not cached (short negative cache = later hardening)) |
| RT-20261127-8 | Medium | Closed (00c1660, e2cd4c8, c3d5a66; verified 2026-12-03 by the triage batch's independent verifier) | One oversized discovery window stops the shared factory-log scan for good. `AccountDiscovery.scan` (`services/discovery.ts:42`) asks for a fixed `chunkBlocks` window with no bisection or skip; an error leaves before `onWindow`, so `setCursor` (`healthMonitor.ts:613`) never moves, and the failure is only logged (`:357`) · an outsider creating enough accounts in one window to exceed the provider's `eth_getLogs` cap (modelled at 10 results; no provider's real cap is recorded) · every account created afterwards is never registered, valued or protected, while the web shows its grant as active and no escalation fires · liquidation of positions the keeper was granted to protect. The perps monitor scans the same way (not proven here) | local `redteam/RT-20261127-8` @ 64b43aa157fbfe10c8fd08e98407707d4cfc06a7, `… --test test/redteam-discovery-wedge.test.ts` (1 pass, 1 fail) | `00c1660` `e2cd4c8` `c3d5a66` (original 64b43aa1 byte-identical: 1/1 fail on 00c1660~1, 2/2 on main c3d5a66; builder tests 30/30; agent 1375/1375 (no liveness); 5 bypass ideas contained (paged); residual by design: an account in a passed-over block, or after a 9th refused block, stays unprotected and paged until the operator changes provider) |
| RT-20261127-1 | Low | Closed (cd28df0; verified 2026-12-03 by the triage batch's independent verifier) | An unreadable Aero penalty reaches the Close review as "none". The venue reverts `PenaltyUnreadable` so a penalty is never reported as none; `readDirectPositions` maps that failed row to null (`web/lib/reads.ts:809-825`), which `buildUnwindPlan` (`plan.ts:587`) renders exactly like a position outside the window · a flaky RPC or Aero's factory read failing · the user closes inside the window without the forfeit sentence · up to all the AERO earned in the window (70 blocks today) | local `redteam/RT-20261127-1` @ b5a8a8722a66cab0e9937d294f533b26a7436233, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-direct-penalty-unknown.test.ts` (from `web/`; 1 fail) | `cd28df0` (original proof b5a8a87 1/1 unchanged on main 39f2be5, 0/1 with the pre-fix reads/plan; direct-penalty-unread 1/1; web 868/868) |
| RT-20261127-9 | Low | Closed (0f626ef; verified 2026-12-03 by the triage batch's independent verifier) | The Solana monitor keeps account views only in memory: after a restart, one failed `getProgramAccounts` marks every registered account UNKNOWN without reading it (`solana/monitor.ts:110`, `:325`, `:350`) · an RPC outage or refusal at start · no rung for any account until a scan succeeds | local `redteam/RT-20261127-9` @ 0d53676f184c59a6cab867606f1f1f7835a615e6, `… --test test/redteam-solana-views-restart.test.ts` (3 pass, 1 fail) | `0f626ef` (original 0d53676 3/1 -> 4/4 on main b6ded5a (setup-only diff); Solana dist files 202/202; residual Low (dispatcher trusts a successful scan's omission) proven 17b3bea -> W9) |
| RT-20261127-10 | Low | Closed (125d82b, verified 2026-11-27) | RT-20261126-32's crash on the perps keeper: `resumePending` calls `recordResult` outside its per-record try (`perps/monitor.ts:303`), so a SENT result whose hash the store refuses throws out of `tick()` and every restart crashes on the same record · a wallet or RPC answering a malformed hash · every short unwatched | local `redteam/RT-20261127-10` @ 1d3a547d41953144049b0665af8d2498d8dd5085, `… --test test/redteam-perps-bad-send-hash-crash.test.ts` (1 pass, 1 fail) | 125d82b (with RT-20261126-32): the perps resumePending contains a refused result per record. The original test (1d3a547) passes 2/2 unchanged on main; the import differs only by `failures = 0` |
| RT-20261127-11 | Low | Closed (244cb13; verified 2026-12-03 by the triage batch's independent verifier) | The direct venue's staking record (7b302e7) disowns an id that left the gauge another way. `_ownedBy` answers from `GAUGE.stakedContains` whenever the record holds the id and never falls back to the NPM owner; the only removals (`SlipstreamLpVenue.sol:277`, `:312`) sit behind the same check · the owner's own raw exec, or Aero's emergencyWithdraw once enabled · `positionsOf` lists the NFT the account holds, `ownedPool` says not owned: close refuses it, the router's unwind closes nothing, and the keeper skips it silently (`keeperDispatcher.ts:1161`) · recoverable by a raw re-stake | local `redteam/RT-20261127-11` @ 050eabd82bd78b5d6244e502dea61ae4ed597744, `forge test --match-path test/redteam/RedTeamDirectVenueStaleRecord.t.sol` (1 pass, 1 fail) | `244cb13` (original proof 050eabd8 on main 2771ac2: the row's `ownedPool` assertion now passes; its last line fails only on the harness's spent `vm.prank`, fixed by the founder-permitted setup edit in the imported copy, 3/3; control passes; full forge suite 791/791 on main; three bypass attempts (closeMany, stranger gift, transferred-away id) all safe) |
| RT-20261127-12 | Low | Closed (9ce993b, 2771ac2; verified 2026-12-03 by the triage batch's independent verifier) | An estimate-sized open on the direct venue mines with the stake skipped. `_stake` (`SlipstreamLpVenue.sol:682-716`) wraps the gauge deposit in try/catch with no gas floor; Aero's settle requires `gasleft()` above the 200,000 tape cap (VERIFIED-BASE-FACTS Addendum 26 §3), a revert the venue catches, so a limit a little above the successful path's use still succeeds — unstaked · the user's own wallet estimate · the position earns no AERO for its life (no re-stake entry). Depends on Aero's deposit settling, which the fork has not confirmed; a keeper close is not exposed (its work after the gauge call is far above 200,000) | local `redteam/RT-20261127-12` @ f91a8b33db323b97d0fe032c0af30e3af31b33b9, `forge test --match-path test/redteam/RedTeamAeroGasStarvedStake.t.sol` (1 fail at `used·64/63 + 1.5 %`) | `9ce993b` + `2771ac2`: the original proof f91a8b33 passes 1/1 unchanged on main (0/1 on 9ce993b^); the fork walk passes 1/1, and a verifier 1-gas fork walk over 44,000 limits finds 0 unstaked opens (40,000/40,000 unstaked before the fix); forge 791/0/21. |
| RT-20261127-13 | Low | Closed (ca5a4c0; verified 2026-12-03 by the triage batch's independent verifier) | 6fa248c (a deploy-guard refusal and a keeper start check on the swap route) carries no `Money-path: yes` line, so it did not get the money-path review the trailer triggers · process | `git show 6fa248c` | `ca5a4c0` (fresh-eyes review of 6fa248c recorded in docs/AUDIT-2026-11-27.md, findings R75-M1/L1/I1 queued as Next up 76; reviewed code intact on main f4812c3: agent 1018/1018, Deploy.t engineRouteFactories 5/5; no proof recorded, process row) |
| RT-20261127-3 | Suspected | Open | Kamino's ZEC deposit-withdrawal cap (3,000 ZEC per 86,400 s, VERIFIED-SOLANA-FACTS) blocks every keeper sale (`kamino.rs` withdraw V2) and the owner's `close_position` (u64::MAX in one withdraw) once filled; the keeper never reads the cap (`layouts.ts` decodes nothing at 5,416) and treats klend's `WithdrawalCapReached` as a transient FAILED, then abandons · a holder that parked ≥ 3,000 ZEC in an earlier interval, or the market owner · whether klend's liquidation is exempt from the cap decides it | what would prove it: on the keyless localnet, the market owner caps the ZEC reserve at its current total, the keeper's sale fails `WithdrawalCapReached`, and a stranger's `liquidate_obligation_and_redeem_reserve_collateral` (klend-sdk codegen, as RT-20261126-21's control) succeeds in the same state. If the liquidation also fails, it dies | — |
| RT-20261127-14 | Suspected | Closed (99cb7e5; verified 2026-12-03 by the triage batch's independent verifier) | `ctokens_for` (`keeper_protect.rs:147-154`) prices cTokens at available + borrowed, without klend's accumulated protocol and referrer fees (klend-sdk `reserve.js` `getTotalSupply`), so once those fees are non-zero a sale ships fewer ZEC than the keeper paid for, and the grant is charged the full `sell_zec` · latent: the ZEC reserve cannot be borrowed today (borrow limit 0), so its fees stay zero | what would prove it: a localnet reserve patched with non-zero `accumulated_protocol_fees_sf`, a keeper sale with `saleDiscountBps` 0: the ZEC received is below `sell_zec` | `99cb7e5` (no original proof for this Suspected row; program 50/50, agent 1065/1065 and web 834/834 at d88905a; row-scene model: old 9.75 vs new 9.99999999 of 10 ZEC; fee offsets 344/360/376 match klend-sdk on live mainnet reserve bytes; no bypass) |
| RT-20261127-15 | Suspected | Closed (6fc06cd, 6c8d795, d88905a; verified 2026-12-03 by the triage batch's independent verifier) | A keeper key can sell up to the whole debt's worth of ZEC at the grant's slippage allowance at the first acting rung: `keeper_protect` checks neither that a sale is needed nor that idle USDC is used first (surfaces SOL-2 gap) · a compromised keeper key, timed to a stale-but-valid Scope price · bounded by the allowance per sale | what would prove it: on the ladder harness, HF just under the repay rung with idle USDC covering the need, `protect(repay, debt, Y, X)` with X = the whole debt succeeds | `6fc06cd` + `d88905a` (`6c8d795` comment only). On localnet the row's scene, solana/tests/sale-bound.spec.ts, fails 0/2 on the program with the fix reversed and passes 2/2 at main 39f2be5. cargo 50/50 and agent 1065/1065. No bypass of the discounted-sale bound. Possible new row: a fair-value sale at a stale-but-valid Scope price has no need or size bound. |
| RT-20261127-16 | Suspected | Closed (19d7fb4, cd1c13f, 27d04b6; verified 2026-12-03 by the triage batch's independent verifier) | The Hyperliquid margin table id is decoded and never checked (`packages/shared/src/perps.ts` `marginTableId`; `perps/valuation.ts` P1 compares only `szDecimals`, `maxLeverage`, `onlyIsolated`; the venue's `_live` likewise), and the maintenance rate is derived from `maxLeverage` as tier 0 · Hyperliquid re-tiering ZEC · the keeper and the venue overstate the distance to liquidation | what would prove it: `FakeHyperEvm` answering `perpAssetInfo` with another `marginTableId` and the same leverage: `evaluatePerps` should be UNKNOWN, and is OK | `19d7fb4` `cd1c13f` `27d04b6` (keeper perps-margin-table 7/7 on main 60da283; venue refuses open and withdrawToEvm-with-short on a moved table (code read at 27d04b6, no later change); verifier's own forge run killed by load — venue suite counted from the landing runs (PerpMarginTable 4/4 in 817/0/21; full forge 831/0/22 at b6ded5a); follow-up: a HyperEVM deploy script must pin Config.marginTableId) |

## RT-20261127-2 — a Kamino price-feed move locks every exit (High)

**Attacker.** The ZCASH market owner key (A11Ezn…, market `immutable = 0`, read for RT-20261124-27). No user key,
no Oilskin key. The honest case matters most: moving a reserve to another Scope `OraclePrices` account, or
adding a Pyth or Switchboard feed, is routine oracle maintenance, and it would freeze every Oilskin position
without anyone meaning harm. `UpdateScopePriceFeed` (klend-sdk 12.0.0 `UpdateConfigMode` discriminator 19)
is not on the SDK's global-admin-only list, so the market owner signs it alone.

**Steps (as proven).** Open a position (10 ZEC, 2,000 USDC borrowed, a keeper grant). Control: repay and
withdraw pass. The market owner sends one `update_reserve_config(UpdateScopePriceFeed, 3NJY…)` on the USDC
reserve (3NJY… is the Hubble feed VERIFIED-SOLANA-FACTS names, owned by Scope). klend's own `refresh_reserve`
then succeeds with the reserve's configured feed and refuses the old one. Every program instruction refreshes
both reserves with the pinned account first, so the owner's repay, the owner's withdraw and the keeper's
repay rung all fail `InvalidScopePriceAccount`. A change to the USDC reserve alone locks a debt-free position
too (its withdraw still refreshes USDC).

**What the attacker walks away with.** Every Solana position's collateral frozen until a Squads-approved
upgrade ships, and keeper protection off for all of them, so liquidators take the bonus on any fall. Not
included in the proof: a liquidation under the moved feed (RT-20261126-21's control would add it); klend's
refresh succeeding from the reserve's live config is the part liquidators depend on.

**Harness.** The keyless recipe (`MARKET_OWNER_FIXTURE=1`) plus two read-only mainnet clones in a copy of
`localnet.sh`'s account list: klend's global config (PDA `["global_config"]` = `BEe6HXZf6cByeb8iCxukjB8k74kJN3cVbBAGi49Hfi6W`,
which `update_reserve_config` reads) and `3NJYftD5sjVfxSnUdZ1wVML8f3aC6mp1CXCL6L7TnU8C`. The spec reads
`OILSKIN_FIXTURES` and the throwaway fixture keys as `redteam-farm.spec.ts` does.

**Smallest fix I would accept.** Take each reserve's Scope account from the reserve's own config
(`scope_price_feed`, already decoded at `kamino.rs:250/281`), check it is owned by Scope, and pass it, plus
the reserve's Pyth and Switchboard slots, to `refresh_reserve`. `keeper_protect`'s sale-price check should
read the same account. A fix that only adds a second hard-coded feed is a bypass: re-run with a third account.

## RT-20261127-4 — the cross-chain burn closes the LP backing a Base loan (Medium)

**Preconditions.** One EVM owner whose `OilskinAccount` holds a Base leveraged position (`openLeveragedLp`,
protected by the unwind grant) and is also the cross-chain loop's Base account (`setSolanaRecipient` and the
`closeLpAndBurn` grant). The factory gives one account per owner, and nothing in the web, the agent or the
contracts keeps the two books apart. **Steps.** A Solana rung asks for a crossing; `planBurn` names every LP
id the account holds, the leveraged one included, and burns all the USDC. The Base debt is unchanged (30,000
USDC in the proof), and the Base keeper's only remedy, the LP, is gone. The mirror case: the Base keeper's
unwind uses up the loop's LP first, and the Solana rung falls back to a sale or to nothing. **Fix I would
accept.** The router refuses `closeLpAndBurn` while the account owes on any venue, or the burn closes only
ids minted by `openLpOnly` (the item-10 design names that restriction; this test should pass under it), and
the agent's `dispatchBurn` refuses on a Base debt.

## RT-20261127-5 — the reserve never answers the repay rung (Medium)

The arithmetic is exact: at HF h below the repay rung r with disarm d, the repay that reaches d is
D·(1 − h/d), more than the reserve D·(1 − r/d) whenever h < r, which is every time the rung fires (4.1164 %
against 4.1096 % of debt at h = 1.3999). Interest since the burn and the keeper's 50 bps margin widen it.
BACKLOG O-7 accepts an overshoot because "the rung repaid what it had" and "a cross-chain top-up is requested
for the difference"; today neither happens. **Fix.** Size the reserve against the rung with a margin, or let
`keeper_protect` accept a repay that spends all the idle USDC, and plan it; route the rest across. The agent
test covers the plan; the on-chain `ProtectionIneffective` half needs the program change too.

## RT-20261127-6 — a stalled dispatch is never counted (Medium)

On both keepers, a `DeadlineError` from the dispatch, the monitor's own deadline or the dispatcher's inner
reads, short-circuits before `recordResult`: attempts stay 0, nothing escalates, the record stays PENDING
and every later tick repeats it. **Fix.** Port the Base keeper's stall counter and quarantine (count each
stall, escalate critically after N, name the stalled key), and tell the dispatcher's own read deadline from
the monitor's.

## RT-20261127-7 — empty accounts exhaust the independent price (Medium)

**Fix.** Fetch the independent mark once per tick and share it (it is the same ZEC mark for every account),
or skip it for an account with no position. A fix that only caches per account is a bypass under a quota
smaller than the number of real positions.

## RT-20261127-8 — one discovery window stops discovery (Medium)

**Fix.** On a `getLogs` error, bisect the window down to a single block, and escalate (critically) a window
that still fails; never leave the cursor where it cannot advance silently. Apply the same to the perps scan.

## Notes (not filed as rows)

- **RT-20261126-21, a second trigger.** A ZEC price below the reserve's $400 heuristic floor clears the
  heuristic bit for as long as it lasts, so the keeper's sale stays refused `PriceNotChecked` while klend's
  liquidation (as RT-21's control showed for the TWAP bit) may proceed. Worth one extra case in RT-21's fix.
- **RT-20261126-24, one more env-named value.** The CCTP destination domains (`CCTP_DOMAIN_SOLANA`,
  `CCTP_DOMAIN_HYPEREVM`) are env-overridable and the Base guard checks only that a route exists; a swap of 5
  and 19 would burn every Base-to-Solana rescue towards HyperEVM. Same class as RT-24; pin them as constants.
- **Rule 6 miss in 3120924.** `docs/RFP-SOLANA-2026-09-13.md:50-52` still tells the external auditor that
  collateral leaves only "under an SPL delegation". Not a money finding; the builder should update it.
- **6fa248c's premise holds for the direct venue too:** it swaps through `SlipstreamPoolSwapAdapter` bound
  to its own pool (`Deploy.s.sol:604-617`, `StrategyRouter.SWAP_DIRECT`), so no lookalike-pool swap exists.
- **Clean this pass:** the 7b-1 reward accounting and `claimDeferred`, the deploy's Aero address binding
  (every new constant is recorded), the pool-guard token order, the keeper close under Aero's gas rule, the
  Solana farm reopen paths after 6ae2a76, the burn instruction's recipient and domain pinning, and the
  keeper ZEC account checks after 3120924.

## Commits read since the last cursor

`b82255a` (red-team record) · `0a36631` (queue: every cited sha resolves) · `7b302e7`, `141244c` (Aero gauge,
pool guard: RT-20261127-1, -11, -12) · `55d4177` (docs) · `f5cb0dd` (second session's record, audit file
only) · `3120924` (RT-20261124-19 fix, verified) · `594d785` (docs) · `6fa248c` (RT-20261127-13) · `69423a2` (docs).

## Fixes verified after the seventh hunt (2026-11-27, the cursor owner)

Each from its ORIGINAL test, run unchanged on main at 0845933 (the builders' imports were diffed against it):

- **RT-20261126-32 (High) and RT-20261127-10 (Low) — Closed (125d82b, verified).** `ed9f54b` and `1d3a547` pass 2/2
  each; the imports differ only by the type-only line `failures = 0` (the Notifier stub's field since 252745f).
- **RT-20261127-50 (Low) — Closed (1ac7122, verified).** `391ba2a` passes 3/3; the import is byte-identical.
- **RT-20261126-40 (Low) — not yet.** `f53e364` passes 3/3 on a86f948, but the second session reports that a86f948's
  extra "quote at or below spot" condition re-locks a thin pool's protective unwind in a falling market and is
  being reverted to plain design A; verification waits for that commit.
- **RT-20261127-2 (High) — Fixed, awaiting independent verification.** Fixed by the cursor owner on the founder's
  instruction (85dbdf3, f7ed70b, 4c9385e, 58cecdc), after two fresh-eyes reviews (6 reviewers, 2 refuters each;
  their real findings were fixed in the same commits: a sale while another oracle is configured, the keeper planning
  a sale the program refuses, the open's borrow re-reading the oracles, two stale fixtures, the yield service, the
  docs). The second session has agreed to verify it from `a064ccd`.
- **RT-20261124-6's control** re-issued for Next up item 10's health gate: local `redteam/RT-20261124-6-control` @
  189fcbbe21ceb8ee8bac6f16925a80c231e328d6 (the honest unwind now runs at HF 1.5, below the 1.73 disarm). The builder
  imports it by sha.

The cursor does not move: the commits since `69423a2` other than these fixes are not yet reviewed.

# Eighth pass (2026-11-27) — the cursor owner

Range `69423a2..80373b4`. Every commit was read. Five code reviews with three refuters each (Next up 14 `7cd979a`, Next
up 13 `7b1ff61`, `125d82b`, the 7b-2 / D38 forecast commits `c3b400d` `79fcb8d` `f91a845` `06d4208`, `1ac7122`), then
the five that landed during the pass (`cef785b` CI, `8a55ba1` store, `2ebc613`, `46dae23`, `31d5473`), and a bypass
hunt on `e980503`. `7cd979a`, `125d82b`, `8a55ba1` and `46dae23` came back clean. The cursor owner's own RT-20261127-2
commits (`85dbdf3` `f7ed70b` `4c9385e` `58cecdc`) were verified by the second session, not graded here. Every
`[skip ci]` and second-session commit touched only `docs/MASTER-PLAN.md` or `docs/AUDIT-*-redteam.md`, and
`4bcf080` restores MASTER-PLAN exactly (the diff over `9734f91~1..4bcf080` is the five claim lines).

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261127-21 | Low | Closed (021cd24; verified 2026-12-03 by the triage batch's independent verifier) | After `2ebc613` (design A) an honest keeper in a falling market keeps a leg the pool could absorb within 2 % of the live spot, for good. Its quote is taken at an earlier slot0 (`agent/src/dispatch/quote.ts`), the price falls 0.3 %, the swap's floor (from the above-spot quote) refuses a fill 1.8 % under the live spot, and because the quote carries the full 200 bps the leg is KEPT (`StrategyRouter.sol` `_requireKeeperQuoteBound` keepable, the catch around `:904-910`); the position closes and no later keeper unwind can sell the bare WETH · no attacker · the leg's value is unavailable to later rungs. Not the residual RISKS §13 states (that is a keeper key at the +skew edge) | local `redteam/RT-20261127-21` @ 2422090af8884e09382702a5f4f91708015838a0, `forge test --match-path test/redteam/RedTeamHonestKeeperFallingLeg.t.sol` (3 pass, 1 fail; the controls pin that a thin pool is still kept) | `021cd24` (original proof 2422090a 4/4 on main bc51f90 with the founder-approved _stressForKeeper setup edit; 3/1 with only the clamp removed; controls and KeeperKeepNeedsFullSlippage 9/9 pass; forge no-fork 813/813). The keeper-key tiny-quotedIn variant still keeps a 1.5 % leg (local redteam/RT-20261127-21-bypass-triage @ 9b8cbbb), so RISKS §13's new 'floor at most 0.98 of spot' claim overreaches: file it as a new row. |
| RT-20261127-22 | Low | Closed (3d92da8, 7c018bb, bafea46; verified 2026-12-03 by the triage batch's independent verifier) | `31d5473`'s cap reads `capNonce` before awaiting `sendSettled` and writes ABANDONED after it without re-reading the stored `sentNonce` (`agent/src/perps/monitor.ts` recordResult, about `:745-825`; the resume cap has the same shape), so a nonce persisted and broadcast by a still-running dispatch during the await drops out of the in-flight view and a second protect is planned beside it · a stalled store write or a short poll · a doubled protect. A sub-case of the race queued in `e502bd8` | local `redteam/RT-20261127-22` @ ca2a683f78dbd36ce8a48b94430e9bbd101e5b63, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-perps-cap-settled-race.test.ts` (from `agent/`; 1 pass, 1 fail) | `3d92da8` (live-attempt check inside the persist; pinned by `7c018bb`/`bafea46`). Original proof ca2a683f on main cd1c13f: control passes, attack case fails only on its precondition because the late persist is refused. The resume-cap twin variant is refused too. Agent suite 1053/1053. |
| RT-20261127-17 | Low | Closed (256bda8, 59a2835; verified 2026-12-03 by the triage batch's independent verifier) | `7b1ff61`: a live cbZEC grant line for a position whose pool is not in `CURATED_POOLS` gets no cap (`web/lib/execute.ts` `grantLineCaps` prices cbZEC only from curated pools; `web/app/dashboard/page.tsx` about `:313-339`), so `mergeGrantLines` (`web/lib/keeper.ts:299-301`) refuses every renewal before expiry; at expiry the line drops and the keeper's unwind of that position reverts `TokenNotBudgeted` · an ordinary delisting (7b-3 retires `aero-cbzec-usdc`) · keeper protection for that position lapses | local `redteam/RT-20261127-17` @ 1aa1c2da9eddff01509e71e9bfac548d6a0f443d, `node --import ../node_modules/tsx/dist/loader.mjs --test test/redteam-regrant-uncurated-cbzec.test.ts` (from `web/`; 2 pass, 1 fail) | `256bda8` + `59a2835`. The original proof at 1aa1c2d, with its setup switched to the grantCapPrices wiring as its header asks (assertions unchanged), passes 3/3 on main 39f2be5. grant-cap-prices passes 2/2, web passes 868/868 and tsc is clean. Both mergeGrantLines callers use grantCapPrices, and no bypass was found. |
| RT-20261127-19 | Low | Closed (9bc0118; verified 2026-12-03 by the triage batch's independent verifier) | `SolanaPositionCard.tsx:26-28` trusts any view labelled `live` with no check of `view.stale` or `view.sampledAt`, so a read the service marked stale, or one hours old after a backgrounded tab, is shown as "ZEC $X now" with an HF and a Healthy chip · a stale yield service, or a returning holder · the holder does not act on a loan near the ladder. RT-20261127-50's fix did not cover it | local `redteam/RT-20261127-19` @ 2cbb931a610704136e2c3fd4707a05291097b8f5, `… --test test/redteam-solana-card-stale-view.test.ts` (from `web/`; 1 pass, 2 fail) | `9bc0118` (original proof 2cbb931 3/3 on main 39f2be5, 1 pass 2 fail before the fix; RT-50 controls 3/3; web 868/868; 6 freshness probes found no bypass) |
| RT-20261127-18 | Low | Closed (2d71171; verified 2026-12-03 by the triage batch's independent verifier) | The `aero-xyz-usdc-cbzec` note the UI shows verbatim (`packages/shared/src/pools.ts:275-276`) names only "one Aero multisig, with no timelock" as able to change or stop the emissions; VERIFIED-BASE-FACTS Addendum 26 §2 (`:1575`) records a second CAP_OPERATOR_ROLE holder, an automated EIP-7702 key, that can move the cap between 1e14 and 7.5e18 wei/s (it moved it three times in a day, Addendum 27 §3) · copy honesty (rule 9) · the pool is offMenu today | local `redteam/RT-20261127-18` @ 193c49599c829e368278d8bad9b819f4a69b132b, `node --test test/redteam-aero-note-cap-operator.test.ts` (from `packages/shared`; 1 pass, 1 fail) | `2d71171` (original proof 193c495 now 2/2 on main cd1c13f, imported copy byte-identical; shared 264/264, yield 226/226, web 799/799; no twin user-facing copy; two internal code comments in base.ts and aeroGauge.ts still name only Safe A, a nit) |
| RT-20261127-20 | Suspected | Closed (4253d24; verified 2026-12-03 by the triage batch's independent verifier) | The Aero gauge source (`services/yield/src/sources/aeroGauge.ts:128-138`, `:186` `emitting = activated && cap > 0n`) never reads the LeafVoter's chain status, so while Aero's chain is Paused or Suspended (claims revert; withdraw defers, Addendum 26 §3) `/v1/pools` keeps serving the full emissions APR the forecast leans on · Aero's Safe · a forecast that overstates; offMenu today | what would prove it: read the LeafVoter's chain-status view (name, selector, enum) from its verified ABI, record it dated in VERIFIED-BASE-FACTS, then answer it Suspended in `services/yield/test/aero-gauge.test.ts`'s replayed fake: the served APR should drop to fees only, and does not | `4253d24` (no proof branch: Suspected row; the test its recipe calls for passes on main 2771ac2, yield 227/227, and fails with the status gate reverted; chainStatus()=1 and selector 0xba876515 re-read on chain; no bypass) |

**Fixes verified this pass:** RT-20261126-40 Closed (`2ebc613`; `f53e364` 3/3 unchanged); RT-20261127-51 Closed
(`e980503`; `031d9b3` 2/2 unchanged, no bypass found). Recorded on their rows.

**Tested, not filed — the CI fork log and the RPC secret (`cef785b`, pre-existing since `c7d90f1`).** The fork job
tees forge's output into `fork.log` and uploads it `if: always()`, and GitHub masks secrets only in step logs. Run
offline with a sentinel key (`FORK_URL=http://127.0.0.1:9/v2/SENTINELKEY123` refused, and a listener that never
answers), forge 1.8.1 printed `MPP HTTP request to http://127.0.0.1:9/ failed` — the path, where a keyed provider
puts its key, is stripped; 0 hits in both modes. It does print the host, so a provider that puts its token in the
subdomain would leak that part. Worth one redaction line before the upload; not a finding on this forge version.

## Next up 10 verified (33a8711, 2026-11-27) — the cursor owner

The original proofs ran unchanged against main: `RedTeamKeeperTwapDrag` (2c1ec75) passes by the gate's refusal, so
RT-20261124-30 is Accepted with the residual RISKS §10/§13 states; `RedTeamBurnSharedAccount` (88289ff) passes, so
RT-20261127-4 is Closed; RT-20261124-6's re-issued control (189fcbb, HF 1.5) passes, so the gate leaves the honest
protective unwind alone. A three-lens bypass hunt (the burn rule, the health gate, regressions) found one new Medium:

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261127-23 | Medium | Closed (e118e0d, verified 2026-11-28) | The no-Base-debt burn rule gives the registry owner an instant lever around the timelock. `_requireNoBaseDebt` (`StrategyRouter.sol:1330-1349`) reads `REGISTRY.config(asset).venue` for every registered asset — on purpose including one still waiting out its delay — and `register` (`CollateralRegistry.sol:154-176`) adds a DISABLED asset at once without listing its venue · the registry owner key (or a compromise of it) · one `register(anyToken, junkVenue, feed, false, "")` whose venue reports debt (or reverts `debt` and `collateral`) makes every keeper `closeLpAndBurn` on every account revert `KeeperBurnWithBaseDebt`; the agent treats it as permanent (`keeperDispatcher.ts` the KeeperBurnWithBaseDebt branch); `cancelRegistration` undoes it as fast · the cross-chain loop's Base-to-Solana rescue is off for every user, so a ZEC fall reaches Kamino liquidation where the burn would have answered. A pending asset holds no position, so reading it adds no safety | local `redteam/RT-20261127-23` @ 85f2c76a9f4c9eff8aa3b0d70c053e5ac644c8fc, `forge test --match-path test/redteam/RedTeamPendingRegistrationBurnLever.t.sol` (1 pass, 1 fail) | `e118e0d` (`venueOf`, zero while pending; `85f2c76` 2/2 unchanged; the O(n) gas residual is item 90) |

**Smallest fix I would accept:** skip an asset whose `activeFrom` is still in the future (or read `venueOf` plus
`previousVenues`), and treat a venue whose `debt` reverts but which was never active for the account as not owed.
A bypass is a registration that is active but disabled, or a previous venue never used by the account.

**Notes (not rows):** (1) After a timelocked previous-venue removal, debt on the removed venue is invisible to the rule —
the operator class of RT-20261124-29. (2) On an account that also borrows on Base, any debt over dust refuses the
burn, as the founder chose; the agent's alert for that refusal is the `grant-misconfigured` kind, which misdescribes it.
(3) RISKS §10/§13 say a keeper key has "no way round the gate", but an LP-only loop account has no Base HF to gate, so a
stolen burn key still closes a healthy loop's LP within the swap bounds — the wording should say so.

Red team reviewed through: `80373b483fea366b1578885bc47b849593845601`
