/**
 * The cbZEC borrow is sized in base units with the venue's own arithmetic (MASTER-PLAN Next up 1, P4, founder answer
 * b): `MorphoBlueVenue._borrowIn` re-reads the account's health factor after Morpho mints the debt and reverts
 * `EntryHfTooLow` under the registry floor, and the router checks it again. A borrow sized with floats and
 * `toFixed` at exactly the floor is refused by the chain; the bigint sizing stays 1.3 % under the floor's limit
 * (CBZEC_SIZING_MARGIN_BPS; 0.5 % before Next up 89).
 *
 * `venueAccepts` below is this test's OWN copy of the Solidity (MorphoBlueVenue.sol `_tryMaxBorrow`,
 * `_marketDebt`, `_marketHealth`, `_borrowIn`; Morpho's SharesMathLib), written apart from `lib/cbzec.ts`, so the
 * test is not the code checking itself.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { toAtomic, planLoan } from "../lib/math";
import { cbZecBorrowAtomic, CBZEC_SIZING_MARGIN_BPS } from "../lib/cbzec";

// Addendum 30, block 63,099,130.
const PRICE_1E36 = 7_457_389_400_000_000_000_000_000_000_000_000_000n; // 745.73894 USDC per cbZEC
const LLTV = 625_000_000_000_000_000n;
const TBA = 3_087_063_867_389n;
const TBS = 3_046_659_289_337_916_574n;
const LIQ = 519_760_773_602n;
const FLOOR = 1_250_000_000_000_000_000n;
const WAD = 10n ** 18n;
const MAX = 2n ** 256n - 1n;

// ---- the test's own copy of the venue and Morpho's share maths ----
const VS = 10n ** 6n;
const VA = 1n;
const divUp = (x: bigint, y: bigint, d: bigint) => (x * y + (d - 1n)) / d;
const sharesUp = (a: bigint, ta: bigint, ts: bigint) => divUp(a, ts + VS, ta + VA);
const assetsUp = (s: bigint, ta: bigint, ts: bigint) => divUp(s, ta + VA, ts + VS);
/** True when `_borrowIn(borrow)` would NOT revert EntryHfTooLow for an account holding `held` (after the deposit). */
function venueAccepts(o: { held: bigint; priorShares: bigint; borrow: bigint; tba?: bigint; tbs?: bigint; price?: bigint }): boolean {
  const ta = o.tba ?? TBA;
  const ts = o.tbs ?? TBS;
  const minted = sharesUp(o.borrow, ta, ts);
  const shares = o.priorShares + minted;
  const owed = assetsUp(shares, ta + o.borrow, ts + minted);
  const maxBorrow = (((o.held * (o.price ?? PRICE_1E36)) / 10n ** 36n) * LLTV) / WAD;
  const hf = (maxBorrow * WAD) / owed;
  return hf >= FLOOR;
}

const lane = (over: Partial<Parameters<typeof cbZecBorrowAtomic>[0]> = {}) => ({
  depositAtomic: 100_000_000n, // 1 cbZEC
  targetHfWad: FLOOR,
  floorWad: FLOOR,
  oraclePrice1e36: PRICE_1E36,
  lltvWad: LLTV,
  totalBorrowAssets: TBA,
  totalBorrowShares: TBS,
  liquidityAtomic: LIQ,
  borrowShares: 0n,
  collateralAtomic: 0n,
  healthFactorWad: MAX,
  ...over,
});

test("cbZEC sizing: today's float path at exactly the 1.25 floor is refused by the venue; the bigint sizing is not", () => {
  // Today's path: planLoan in floats, then toFixed(6) → toAtomic (plan.ts buildOpenPlan / encodeOpenWrite).
  const loan = planLoan({ collateralAmount: 1, collateralPriceUsd: 745.73894, liquidationThresholdBps: 6250, entryHf: 1.25, borrowAprPct: 5 });
  const floatAtomic = toAtomic(loan.borrowUsdc.toFixed(6), 6);
  assert.equal(venueAccepts({ held: 100_000_000n, priorShares: 0n, borrow: floatAtomic }), false, "the float borrow at the floor reverts EntryHfTooLow");

  const sized = cbZecBorrowAtomic(lane());
  assert.ok(sized.ok, sized.ok ? "" : sized.reason);
  assert.ok(venueAccepts({ held: 100_000_000n, priorShares: 0n, borrow: sized.borrowAtomic }));
  // 1.3 % under the floor's limit (founder, 2026-11-28, Next up 89: 99 % of single ZEC feed moves are smaller;
  // 0.5 % before): 372.869470 × 0.987, give or take the round-ups.
  assert.equal(CBZEC_SIZING_MARGIN_BPS, 130n);
  assert.ok(sized.borrowAtomic <= (floatAtomic * 9870n) / 10000n);
  assert.ok(sized.borrowAtomic >= (floatAtomic * 9870n) / 10000n - 3n);
  assert.ok(sized.hfAfterWad >= FLOOR);
});

test("cbZEC sizing: a chosen HF above the floor sizes this deposit at that HF, and the venue accepts it", () => {
  const sized = cbZecBorrowAtomic(lane({ targetHfWad: 1_550_000_000_000_000_000n }));
  assert.ok(sized.ok);
  // 466.086837 / 1.55 = 300.701185…
  assert.equal(sized.borrowAtomic, 300_701_185n);
  assert.ok(venueAccepts({ held: 100_000_000n, priorShares: 0n, borrow: sized.borrowAtomic }));
});

test("cbZEC sizing: across deposits and prices, every sized borrow is accepted by the venue's own check", () => {
  for (const dep of [1n, 37n, 1_000n, 12_345_678n, 100_000_000n, 7_777_777_777n]) {
    for (const price of [PRICE_1E36, 1n * 10n ** 34n, 123_456_789_012_345_678_901_234_567_890_123n]) {
      const sized = cbZecBorrowAtomic(lane({ depositAtomic: dep, oraclePrice1e36: price, liquidityAtomic: MAX }));
      if (!sized.ok) continue; // a deposit too small to borrow anything is refused by name, tested below
      assert.ok(venueAccepts({ held: dep, priorShares: 0n, borrow: sized.borrowAtomic, price }), `dep ${dep} price ${price}`);
    }
  }
});

test("cbZEC sizing: an account that already owes on the market keeps the whole position over the floor", () => {
  // Already holds 2 cbZEC and owes 745 USDC on the market (HF 1.2512); deposits 1 more at the floor.
  const priorShares = sharesUp(745_000_000n, TBA, TBS);
  const sized = cbZecBorrowAtomic(lane({ collateralAtomic: 200_000_000n, borrowShares: priorShares, healthFactorWad: 1_251_200_000_000_000_000n }));
  assert.ok(sized.ok);
  assert.ok(venueAccepts({ held: 300_000_000n, priorShares, borrow: sized.borrowAtomic }));
  // The deposit alone at the floor would ask 372.87; the old debt leaves less room than that, and the sizing takes it.
  const room = (((((300_000_000n * PRICE_1E36) / 10n ** 36n) * LLTV) / WAD) * WAD) / FLOOR;
  assert.ok(sized.borrowAtomic < 372_869_470n);
  assert.ok(sized.borrowAtomic <= (room * 9870n) / 10000n - 745_000_000n);
});

test("cbZEC sizing: refusals by name — under the floor already, no room, too thin to fund, nothing to deposit, HF under the floor", () => {
  const under = cbZecBorrowAtomic(lane({ healthFactorWad: 1_240_000_000_000_000_000n }));
  assert.ok(!under.ok && /health factor/i.test(under.reason) && /1\.24/.test(under.reason));

  const full = cbZecBorrowAtomic(lane({ collateralAtomic: 100_000_000n, borrowShares: sharesUp(900_000_000n, TBA, TBS), healthFactorWad: 1_300_000_000_000_000_000n }));
  assert.ok(!full.ok && /room/i.test(full.reason));

  const thin = cbZecBorrowAtomic(lane({ liquidityAtomic: 100_000_000n }));
  assert.ok(!thin.ok && /Morpho/.test(thin.reason) && /100\.00 USDC/.test(thin.reason));

  const none = cbZecBorrowAtomic(lane({ depositAtomic: 0n }));
  assert.ok(!none.ok && /amount/i.test(none.reason));

  const low = cbZecBorrowAtomic(lane({ targetHfWad: 1_200_000_000_000_000_000n }));
  assert.ok(!low.ok && /floor/i.test(low.reason));

  const dust = cbZecBorrowAtomic(lane({ depositAtomic: 1n }));
  assert.ok(!dust.ok && /too small/i.test(dust.reason));
});
