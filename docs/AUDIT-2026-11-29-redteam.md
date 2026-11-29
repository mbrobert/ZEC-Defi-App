# Red team — 2026-11-29

## Second session (d86105) — review of da93088 (RT-20261129-1's fix), one Suspected Low

A fresh-eyes review of `fix/rt-20261129-1-keeper-borrow` @ `da93088` for the cursor owner (read only; its forge run is
the cursor owner's). Inside Oilskin's code the fix holds: the router's only borrow, `_supplyAndBorrow`, is reached only
from `openLeveragedLp` and `openBorrowOnly`, both refused on the keeper path at entry; Aave's and Morpho's venue borrows
check the keeper first, and the guarded venue inherits it; the keeper signal is the account's transient `T_ACTOR`, set
only by `execAsKeeper` and cleared by every owner entry, so an owner's entry-HF record cannot be dropped. Three points
were taken on the branch before it landed (the backstop reverts; the NatSpec is narrowed to "through the router or a
venue"; the Permit2 test also asserts the nonce unused). Two are recorded here. ID ranges: this session uses
RT-20261129-60 and up.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261129-60 | Suspected | Open | The account's fail-closed keeper list covers token movers only (`contracts/src/account/OilskinAccount.sol:573-586`: ERC-777 `send`, ERC-677, Permit2's signature transfers), and `grant` accepts any target (`:317`), so a grant aimed straight at a lending protocol lets a keeper take on debt for the account without the venues' keeper check or the entry floor: Aave Pool / Morpho Blue `borrow`; Aave `flashLoan` with interest-rate mode 2, `onBehalfOf` = the account and `receiver` = the keeper's own contract, or Morpho `borrow` with `receiver` = the keeper (the debt on the account, the USDC with the keeper); Morpho `setAuthorization` / Aave `approveDelegation` (the keeper's key then borrows or withdraws outside the account). None moves a token the budget reads · the same start as RT-20261129-1: an owner signs a grant the product never issues (a phished or tampered grant screen) · a keeper drains the account's borrowing power to itself. Mitigation: the account's execution model (`IOilskinAccount` rule 3) already treats a grant's target as trusted code | what would prove it: a forge test granting the keeper `IPool.flashLoan` (or Morpho `borrow`) on the mock venue's pool, the keeper calling it with `onBehalfOf` = the account and `receiver` = a keeper contract, asserting the account's debt rises and the keeper holds the USDC | — |

Coverage note, not a row: `test_keeper_cannotSpendTheOwnersPermit2Signature` was the only test that drove a Permit2
`permitTransferFrom` nested through `execFromPeripheral` on the keeper path; it now stops at the router's
`KeeperCannotBorrow`, so the account's own refusal (`UnbudgetableSelector`) is exercised only for the direct call
(`GrantEscape.t.sol:273`, `RedTeamKeeper.t.sol:185`, the halmos check `AccountGrant.halmos.t.sol:106`). The property
holds today (the only Permit2 pull, `_pull`, is reached only from the two opens); an account-level test with a mock
peripheral (an `allowCallback` keeper grant whose function calls `execFromPeripheral` with a `permitTransferFrom`
the owner signed, expecting `UnbudgetableSelector`) would keep the inner layer tested if a keeper-reachable pull is
ever added.

## Second session (97d403), later — c5e72ff (D39, the bridge-out fee line), read clean

`c5e72ff` (Next up 87(d), written by the third red-team session, so read here by another): a Solana ZEC → ZEC
withdrawal fee above 1 % of the amount sent now needs the holder's tick instead of a refusal. What was tried:
- **The fee hiding in the rate instead of the stated fee.** `exitFeeAboveLine` measures only `withdrawFee`, but the
  reader already refuses a Solana-ZEC quote that states no fee or promises less than the amount in minus that fee
  (`packages/shared/src/nearIntentsExit.ts:217`, RT-20261128-6), so the stated fee bounds the whole loss. The page's
  own slippage tolerance sits on top, as it did before.
- **A tick carried to a dearer quote.** Every quote request (`setFeeAccepted(false)` beside `setAcknowledgedReal(false)`)
  and every discard unticks it, and the gate (`exitSendRefusal`) is asked again at the click and before the transfer
  with the issued quote's own fee.
- **Rounding.** At exactly 1 % no tick is needed; above it the percentage shown rounds up (1 % + 1 zatoshi reads 1.1 %),
  never smaller than it is. USDC origins are not measured (fee in ZEC, amount in USDC), as the commit says (87(a)).

## Second session (97d403) — 25458aa, b21aaf9 and the carried 3b2b89c, read clean

Three commits, by agreement with the cursor owner: the two money-path commits after its cursor (`4085bc9`) and the
one its record carries as "Not reviewed". Ids reserved RT-20261129-70+; none used. HF = health factor.

**`3b2b89c` (Next up 1b, the borrow-only close on Base, cbZEC on Morpho included).** Every target and amount the
owner signs was traced to its source. The top-up is `USDC.transfer(account, topUp)` to the dashboard's
`view.accountAddr`, which is `readAccount`'s CREATE2-checked account (the RT-1 rule, `web/lib/reads.ts:876-893`), never
an RPC answer; the amount is re-read at the click and never above what the plan showed (`runHoldClose`), and a retry
after a landed top-up sends no double. The close is `execWithCallback → StrategyRouter.unwind` on the pinned router
with no ids, no band and no swap, `repayAmount = max`, and `withdrawAmount` decided by the chain after the top-up
(max, else 0, said). The sweep is `execBatch → StrategyRouter.sweep([asset, USDC])`, which pays only the account's
`owner()`. So a lying RPC that inflates the debt moves the owner's USDC into the owner's own account and back, and
takes nothing. A blocked cbZEC transfer fails the sweep alone; the repay stands. With an LP open (or unreadable), only
cbZEC gets a borrow-only Close, and an LP whose holdings sit on different venues is refused rather than repaying the
wrong loan.

**`25458aa` (Next up 25, D29's reserve top-up threshold, Solana keeper).** The margin-less repay is taken only on a
record's first attempt, when idle USDC covers ≥ 95 % of the margined need AND reaches the bare disarm level scaled up
by how far the keeper's own HF reads above Kamino's (`hfOverstate`), with the repay budget left; a miss costs one
tick and the retry takes today's route. The repay is all the idle USDC up to the margined need, so at the 95 % bound
it still lands most of the margin above disarm (about 43 of 50 bps on the test's position). A stranger's USDC donated
to the Account to steer it onto this route only enlarges the repay.

**`b21aaf9` (Next up 27, no unwind quote for a pool the route would not reach).** It refuses a quote for any curated
engine pool other than an Aerodrome one, keyed on `protocol`. The case it could block — closing a position in a
Uniswap engine pool — cannot arise from the web: `offerablePools` lists Aerodrome engine pools only. The router's own
gap is queued (Next up 102).

## Tenth pass — the cursor owner

Range `fa1d74f..4085bc9`. The code commits after the cursor are e118e0d (verified 2026-11-28), 0cd1b6d, 74acc32,
9165f7d, 9f402d9 and 21c6135 (the ninth pass's own fixes, verified by the second sessions), 0daa142 and b34c977 (the
second session's bridge-out fixes, verified in AUDIT-2026-11-28), 87bb1b2 (RT-20261126-13, verified below), afbc3bb
(Next up 22), dcff6dc (Next up 98's test), 43d11b1 (Next up 89 Stage 1's measurement) and 3b2b89c (Next up 1b). The
facts commits bb4335d (Addendum 31) and 9e83360 (Addendum 32) were checked against the chain and their sources.
Every other commit in the range touched only `docs/`. HF = health factor; LT = liquidation threshold.

**Fix verified this pass:** RT-20261126-13 Closed (87bb1b2). The original proof `82bd086` passes 3/3 unchanged.
`_setEntryHfFloor` is the only writer, used by the setter and the constructor; the router and venues only read the
floor. Recorded on its row in AUDIT-2026-11-26.

**Reopened today (records in AUDIT-2026-11-28):**
- RT-20261128-1, by the second session 3198d1db (`fc399e3`). The fix is on review branch `fix/rt-20261128-1-bypass`
  @ 3e9bcae.
- RT-20261128-2, by 3198d1db (`e9231b6`): the page's RPC chooses the block height the hold ends at. No page-side fix
  beats it; the program-side borrow bound (or an independent RPC for height and status) does. A founder decision.

| Id | Severity | Status | What (file:line · attacker · steps · prize) | Proof | Fix |
|---|---|---|---|---|---|
| RT-20261129-1 | Low | Open | Next up 22 (`afbc3bb`) stopped a keeper WITHDRAWING from a venue, but nothing stops it BORROWING: with a grant on `router.openBorrowOnly` (one the product never issues), a keeper key calls it with `collateralAmount = 0`; `_supplyAndBorrow` (`StrategyRouter.sol` about `:808-834`) borrows on the owner's account and re-records `entryHfWad` from the HF the keeper chose — the ladder it is judged against — although `_rerecordEntryHf` (`:541-543`) deliberately skips the keeper. The venues' `borrow` / `borrowAgainst` have no keeper-path check either; their only bound is the registry's entry floor · a stolen keeper key plus a grant the product never issues (the class Next up 22 treated as in scope) · the owner's HF pushed toward the floor (1.25, or 1.10 with the registry owner's lever) with the keeper's protection loosened to match; the borrowed USDC stays in the account (`_requireNoBaseDebt` blocks a burn) | local `redteam/RT-20261129-1` @ 659e37e147927eba23437555634dafc970479c39, `forge test --match-path test/redteam/RedTeamKeeperBorrow.t.sol` (0 pass, 1 fail: "a keeper borrowed on the owner's account through openBorrowOnly") | — |
| RT-20261129-2 | Low | Open | Two facts errors in the material item 89 (lowering the floor) rests on. (a) `docs/VERIFIED-BASE-FACTS.md` Addendum 31 (about `:1955`) dates block 63,191,981 "2026-11-27 22:39:31 UTC"; its timestamp is 1795828771 = 2026-11-28 01:19:31 UTC (every Addendum 31 block falls 01:19-01:22 UTC on 2026-11-28; the figures read at it are right). (b) Addendum 32 (about `:2055-2057`) says "a position entered at HF 1.25 crossed" 1.05 → 1.0 in 149 s without naming the entry: it needs an entry of about $1,257 (between 2026-10-26 and 11-08), and 149 s is the MINIMUM over every entry in the history — a fair basis for the speed gate, but the sentence reads as one event's position · rule 3 (dated, sourced facts) · a misread of the gate item 89 rests on | the reads: `cast block 63191981 --rpc-url https://mainnet.base.org` (timestamp 1795828771); Addendum 32's own CSV, rounds 6108-6111 | `7bb2ff1` (awaiting the second session's verification) |

## Facts checked (bb4335d, 9e83360) — clean apart from RT-20261129-2

Read at the cited blocks and at the latest block on mainnet.base.org:
- **Aave Base reserves:** cbBTC 8100 / 8400 / 10600; WETH 8100 / 8400 / 10500; USDC LT 7800 (the September values,
  73/78/10750, re-read at block 51,241,497); the Pool at revision 12. HF at Aave's maximum borrow is 84/81 = 1.037.
- **Aave liquidation constants:** `CLOSE_FACTOR_HF_THRESHOLD` 0.95e18 and the $2,000 / $1,000 bounds, read from the
  linked LiquidationLogic `0x96d5…a413`. The 50 % default close factor is internal and cannot be read on chain.
- **Morpho:** cbZEC LLTV 0.625 and cbBTC/WETH 0.86, matching `packages/shared/src/base.ts`. Incentive 1.1268 and
  1.0438 by the cursor formula.
- **ZEC/USD feed:** rounds re-read on chain match the CSV to the wei. Morpho's own proxy `0xC4a1…4890` reads the same
  aggregator, so Addendum 32's history applies to the price the cbZEC market liquidates against (Addendum 32 says
  "not measured"; it now is).
- **The two corrections bb4335d makes are right.**
- **Not a finding:** tests and comments still use the September Aave figures (LT 7800/8300, "Aave's 73 %");
  production reads the reserve live. Item 89's tests should not take 78 % as cbBTC's threshold today.

## Notes

- **43d11b1 (Next up 89 Stage 1):** the speed gate is honestly scoped (failed retries and BTC/ETH paths are stated as
  not covered). Its `TICK_S = 3` ("one tick's reads and simulation") is a modelling assumption, not a measurement.
- **dcff6dc (Next up 98):** the router backstop's test proves the check with the venue blinded. Clean.

Not reviewed: 3b2b89c Next up 1b (the borrow-only close on Base): its attacker stopped at the usage limit; carried to the next pass
Red team reviewed through: `4085bc9b564dce414579582996e7c4ca9fab33d4`
