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
