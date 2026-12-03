import { test } from "node:test";
import assert from "node:assert/strict";
import { HF_LADDER, ladderBpsFor, ladderFor, rungById } from "@zyo/shared";
import { rungFireHf } from "../src/solana/dispatcher.js";
import { planProtect, type PlanInput } from "../src/solana/policy.js";
import type { SolanaValuation } from "../src/solana/valuation.js";
/** The 1.25 floor's ladder (1.23 / 1.16 / 1.09 / 1.05) these fixtures were written for; the shared default is the 1.13 floor's since Next up 89. */
const LADDER_125 = ladderFor(1.25);

type Ok = Extract<SolanaValuation, { kind: "OK" }>;
const ZEC = 100_000_000n;
const USDC = 1_000_000n;
const LT = 0.65;
const CAP = 0.4;
const DEBT = 3990; // the localnet fixture: 10 ZEC at $1,000, borrowed at Kamino's 40 % cap → HF 1.629
const R = { warn: rungById("warn", LADDER_125), repay: rungById("repay", LADDER_125), derisk: rungById("derisk", LADDER_125), emergency: rungById("emergency", LADDER_125) };
/** Midway between two adjacent rungs' thresholds: inside the milder rung's band, above the more severe one. */
const between = (mild: typeof R.warn, severe: typeof R.warn) => (mild.hf + severe.hf) / 2;
/** The price that puts 10 ZEC against `debt` USDC at `hf`. */
const priceAt = (hf: number, debt = DEBT) => (hf * debt) / (10 * LT);
const P_REPAY = priceAt(between(R.repay, R.derisk)); // HF 1.125 on the floor's ladder, ≈ $690.58
const P_DERISK = priceAt(between(R.derisk, R.emergency)); // HF 1.07, ≈ $656.83
const MARGIN_BPS = 50;
/** What the plan aims at: the disarm level plus the margin. */
const targetHf = (r: typeof R.warn) => r.disarmHf * (1 + MARGIN_BPS / 10_000);

/** 10 ZEC at `price`, `debt` USDC, LT 65 %, Kamino cap 40 %. */
function ok(price: number, debt: number, idleUsdc = 0): Ok {
  const collateralUsd = 10 * price;
  return {
    kind: "OK",
    hf: (collateralUsd * LT) / debt,
    debtUsdc: BigInt(Math.round(debt * 1e6)),
    collateralZec: 10n * ZEC,
    collateralCtokens: 10n * ZEC,
    zecUsd: price,
    liquidationThresholdBps: 6500,
    loanToValueBps: Math.round((debt / collateralUsd) * 10_000),
    ltvCapBps: 4000,
    idleUsdc: BigInt(Math.round(idleUsdc * 1e6)),
    idleZec: 0n,
    independent: true,
    saleAllowed: true,
    zecChecksWhole: true,
  };
}
const rung = (id: "repay" | "derisk" | "emergency") => ({ id: LADDER_125.findIndex((r) => r.id === id), disarmHf: rungById(id, LADDER_125).disarmHf });
const grant = (over: Partial<PlanInput["grant"]> = {}): PlanInput["grant"] => ({ live: true, allowedRungs: 0b1111, repayLeft: 5_000n * USDC, sellLeft: 5n * ZEC, sellAllowed: true, maxSellSlippageBps: 200, ...over });
const base = (v: Ok, r: ReturnType<typeof rung>, over: Partial<PlanInput> = {}): PlanInput => ({ valuation: v, rung: r, grant: grant(), keeperUsdc: 10_000n * USDC, saleDiscountBps: 0, marginBps: MARGIN_BPS, ...over });

test("repay-only from idle USDC when it covers the lift to the disarm level (HF inside the repay band → ≥ repay's disarm)", () => {
  // 10 ZEC at P_REPAY; debt $3,990 → HF midway between repay (1.16) and de-risk (1.09), the localnet scenario; idle = the borrowed USDC
  const v = ok(P_REPAY, DEBT, DEBT);
  assert.ok(v.hf < R.repay.hf && v.hf > R.derisk.hf, `hf ${v.hf}`);
  const p = planProtect(base(v, rung("repay")));
  assert.equal(p.kind, "repay-only");
  if (p.kind === "repay-only") {
    // need = D − C·P·LT ÷ (disarm × 1.005): 3990 − 10 × 690.58 × 0.65 ÷ 1.1859 ≈ 204.9 USDC
    const need = DEBT - (10 * P_REPAY * LT) / targetHf(R.repay);
    assert.ok(Math.abs(Number(p.repayUsdc) / 1e6 - need) < 0.01, `${p.repayUsdc} vs ${need}`);
    assert.ok(p.expectedHf >= R.repay.disarmHf, String(p.expectedHf));
    assert.ok(p.expectedHf < R.repay.disarmHf + 0.03, `sized to the level, not a blanket repay: ${p.expectedHf}`);
    assert.equal(p.sellZec, 0n);
  }
});

test("a sale when idle USDC is short: sized so HF reaches the disarm level AND Kamino's 40 % cap allows the withdraw; the keeper pays fair value by default", () => {
  // 10 ZEC at P_DERISK; debt $3,990 → HF midway between de-risk (1.09) and emergency (1.05); no idle USDC
  const v = ok(P_DERISK, DEBT, 0);
  assert.ok(v.hf < R.derisk.hf && v.hf > R.emergency.hf, `hf ${v.hf}`);
  const p = planProtect(base(v, rung("derisk")));
  assert.equal(p.kind, "sale");
  if (p.kind === "sale") {
    const Y = Number(p.sellZec) / 1e8, X = Number(p.keeperUsdcIn) / 1e6;
    // fair value: X ≈ Y × the price
    assert.ok(Math.abs(X - Y * P_DERISK) < 1, `X=${X} Y=${Y}`);
    // HF after ≥ de-risk's disarm level (1.11) and LTV after ≤ 40 %
    const debtAfter = DEBT - X, collAfter = (10 - Y) * P_DERISK;
    assert.ok((collAfter * LT) / debtAfter >= R.derisk.disarmHf, `hf ${(collAfter * LT) / debtAfter}`);
    assert.ok(debtAfter / collAfter <= CAP + 1e-6, `ltv ${debtAfter / collAfter}`);
    // the cap, not the level, decides the size here: the debt-to-collateral it needs is the larger of the two
    const yLevel = (targetHf(R.derisk) * DEBT - 10 * P_DERISK * LT) / (P_DERISK * (targetHf(R.derisk) - LT));
    const yCap = (DEBT - 10 * P_DERISK * CAP) / (P_DERISK * (1 - CAP));
    assert.ok(yCap > yLevel, `cap ${yCap} vs level ${yLevel}`);
    assert.ok(Math.abs(Y - yCap * (1 + MARGIN_BPS / 10_000)) < 1e-4, `Y ${Y} vs ${yCap}`);
    assert.ok(p.expectedHf >= R.derisk.disarmHf);
    assert.equal(p.repayUsdc, p.keeperUsdcIn, "no idle USDC: the whole repayment is the keeper's");
  }
});

test("idle USDC is used first, then the keeper's; a discount within the allowance lowers what the keeper pays", () => {
  // idle USDC worth half the lift to de-risk's disarm level (≈ 163 USDC at 1.11 × 1.005 from HF 1.07): not enough alone
  const need = DEBT - (10 * P_DERISK * LT) / targetHf(R.derisk);
  const idle = Math.floor(need / 2);
  const v = ok(P_DERISK, DEBT, idle);
  const fair = planProtect(base(v, rung("derisk")));
  const discounted = planProtect(base(v, rung("derisk"), { saleDiscountBps: 100 }));
  assert.equal(fair.kind, "sale");
  assert.equal(discounted.kind, "sale");
  if (fair.kind === "sale" && discounted.kind === "sale") {
    assert.equal(fair.repayUsdc - fair.keeperUsdcIn, BigInt(idle) * USDC, "the idle USDC repays first");
    assert.ok(discounted.keeperUsdcIn < fair.keeperUsdcIn || discounted.sellZec > fair.sellZec);
  }
  const tooMuch = planProtect(base(v, rung("derisk"), { saleDiscountBps: 300 }));
  assert.equal(tooMuch.kind, "refused");
  if (tooMuch.kind === "refused") assert.equal(tooMuch.permanent, true);
});

test("a repay-only grant (sell budget zero by the owner's choice) refuses the sale by name, not as an exhausted budget", () => {
  const v = ok(P_DERISK, DEBT, 0);
  const r = planProtect(base(v, rung("derisk"), { grant: grant({ sellLeft: 0n, sellAllowed: false }) }));
  assert.equal(r.kind, "refused");
  if (r.kind === "refused") {
    assert.match(r.reason, /owner chose repay-only/);
    assert.doesNotMatch(r.reason, /exhausted/);
    assert.equal(r.permanent, false, "the owner may add USDC or re-grant; the next tick re-reads");
  }
  const exhausted = planProtect(base(v, rung("derisk"), { grant: grant({ sellLeft: 0n, sellAllowed: true }) }));
  assert.equal(exhausted.kind, "refused");
  if (exhausted.kind === "refused") assert.match(exhausted.reason, /exhausted/);
});

test("bounds: a binding grant budget clamps and says so (the program accepts an exhausted budget); short keeper capital refuses", () => {
  const v = ok(P_DERISK, DEBT, 0);
  const clamped = planProtect(base(v, rung("derisk"), { grant: grant({ sellLeft: ZEC / 2n }) }));
  assert.equal(clamped.kind, "sale");
  if (clamped.kind === "sale") {
    assert.equal(clamped.sellZec, ZEC / 2n);
    assert.match(clamped.note ?? "", /sell budget binds/);
  }
  const broke = planProtect(base(v, rung("derisk"), { keeperUsdc: 100n * USDC }));
  assert.equal(broke.kind, "refused");
  if (broke.kind === "refused") {
    assert.match(broke.reason, /keeper capital short/);
    assert.equal(broke.permanent, false);
  }
  const repayOnlyClamped = planProtect(base(ok(P_REPAY, DEBT, DEBT), rung("repay"), { grant: grant({ repayLeft: 100n * USDC }) }));
  assert.equal(repayOnlyClamped.kind, "repay-only");
  if (repayOnlyClamped.kind === "repay-only") {
    assert.equal(repayOnlyClamped.repayUsdc, 100n * USDC);
    assert.match(repayOnlyClamped.note ?? "", /repay budget binds/);
  }
});

test("refusals by name: no live grant, a rung the grant excludes, an account already above the disarm level", () => {
  const v = ok(P_REPAY, DEBT, DEBT);
  assert.equal(planProtect(base(v, rung("repay"), { grant: grant({ live: false }) })).kind, "refused");
  const notAllowed = planProtect(base(v, rung("repay"), { grant: grant({ allowedRungs: 0b1000 }) }));
  assert.equal(notAllowed.kind, "refused");
  if (notAllowed.kind === "refused") assert.equal(notAllowed.permanent, true);
  const healthy = planProtect(base(ok(1000, DEBT, DEBT), rung("repay")));
  assert.equal(healthy.kind, "refused");
  if (healthy.kind === "refused") assert.match(healthy.reason, /already at or above/);
  // just above repay's disarm level (1.18) — inside warn's band, but not repay's to act on
  const aboveDisarm = planProtect(base(ok(priceAt(R.repay.disarmHf + 0.005), DEBT, DEBT), rung("repay")));
  assert.equal(aboveDisarm.kind, "refused");
  if (aboveDisarm.kind === "refused") assert.match(aboveDisarm.reason, /already at or above/);
});

test("M-1 (2026-11-16): a clamped repay never exceeds the repay budget left — the clamp is done in base units, not by a float round trip", () => {
  // 128.000008 USDC round-trips through Number(x)/1e6·1e6 as 128000008.00000001 → ceil 128000009: one unit over
  // the budget, which the program refuses (RepayBudgetExceeded) every tick while the position sits unprotected.
  const repayLeft = 128_000_008n;
  const p = planProtect(base(ok(P_REPAY, DEBT, DEBT), rung("repay"), { grant: grant({ repayLeft }) }));
  assert.equal(p.kind, "repay-only");
  if (p.kind === "repay-only") assert.ok(p.repayUsdc <= repayLeft, `repayUsdc ${p.repayUsdc} > repayLeft ${repayLeft}`);
});

test("M-1 (2026-11-16): a sale repays no more of the Account's idle USDC than it holds, and the whole repayment stays inside the repay budget", () => {
  // 64.000026 USDC idle round-trips to 64000027 — one unit the Account does not have.
  const idle = 64_000_026n;
  const v = { ...ok(P_DERISK, DEBT, 0), idleUsdc: idle };
  const p = planProtect(base(v, rung("derisk")));
  assert.equal(p.kind, "sale");
  if (p.kind === "sale") assert.ok(p.repayUsdc - p.keeperUsdcIn <= idle, `idle part ${p.repayUsdc - p.keeperUsdcIn} > idle ${idle}`);
  // and with the repay budget binding the sale: idle + keeper's payment ≤ the budget
  const repayLeft = 128_000_008n;
  const b = planProtect(base(v, rung("derisk"), { grant: grant({ repayLeft }) }));
  assert.equal(b.kind, "sale");
  if (b.kind === "sale") {
    assert.ok(b.repayUsdc <= repayLeft, `repayUsdc ${b.repayUsdc} > repayLeft ${repayLeft}`);
    assert.ok(b.repayUsdc - b.keeperUsdcIn <= idle, `idle part ${b.repayUsdc - b.keeperUsdcIn} > idle ${idle}`);
    assert.match(b.note ?? "", /repay budget binds the sale/);
  }
});

test("RT-20261127-15: a discounted sale is planned only when idle USDC cannot reach the disarm level, and lands within one hysteresis of what the rung needs", () => {
  const HYST = 0.02; // the floor ladder's hysteresis, the program's SaleTooLarge tolerance (generated HF_HYSTERESIS_BPS)
  const capHf = LT / CAP; // 1.625: the HF Kamino's 40 % cap allows a withdraw at
  // Idle just over the bare need (Kamino's count) but under the margined one: no discounted sale (the program would
  // refuse SaleNotNeeded) — all the idle is repaid instead.
  const price = priceAt(R.repay.hf - 0.001);
  const v0 = ok(price, DEBT, 0);
  const bare = DEBT * (1 - v0.hf / R.repay.disarmHf);
  const v = ok(price, DEBT, bare + 0.5);
  const p = planProtect(base(v, rung("repay"), { saleDiscountBps: 100 }));
  assert.equal(p.kind, "repay-only", JSON.stringify(p, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
  if (p.kind === "repay-only") assert.equal(p.repayUsdc, v.idleUsdc, "all the idle USDC");
  // Fair value (discount 0) is not bounded by the program; today's plan is unchanged there.
  // Idle short: the discounted sale is sized to the larger of the disarm level and the cap, plus the keeper's margin.
  for (const [r, hf] of [["repay", R.repay.hf - 0.01], ["derisk", between(R.derisk, R.emergency)], ["emergency", R.emergency.hf - 0.01]] as const) {
    const s = planProtect(base(ok(priceAt(hf), DEBT, 0), rung(r), { saleDiscountBps: 200 }));
    assert.equal(s.kind, "sale", `${r}: ${JSON.stringify(s, (_k, x) => (typeof x === "bigint" ? x.toString() : x))}`);
    if (s.kind === "sale") {
      const bound = Math.max(rung(r).disarmHf, capHf) + HYST;
      assert.ok(s.expectedHf <= bound, `${r}: HF after ${s.expectedHf} within ${bound}`);
      assert.ok(s.expectedHf >= Math.min(rung(r).disarmHf, capHf), `${r}: HF after ${s.expectedHf} still reaches the rung`);
    }
  }
});

test("RT-20261127-3: no sale over what Kamino's ZEC withdrawal cap still lets out — the idle USDC is repaid instead, else a wait", () => {
  const v = { ...ok(P_DERISK, DEBT, 0) };
  const free = planProtect(base(v, rung("derisk")));
  assert.equal(free.kind, "sale", "control: no cap read → today's sale");
  if (free.kind !== "sale") return;
  const roomy = planProtect(base({ ...v, zecWithdrawRoom: free.sellZec }, rung("derisk")));
  assert.equal(roomy.kind, "sale", "exactly enough room: the sale stands");
  const capped = planProtect(base({ ...v, zecWithdrawRoom: free.sellZec - 1n }, rung("derisk")));
  assert.equal(capped.kind, "refused");
  if (capped.kind === "refused") {
    assert.equal(capped.permanent, false, "the interval resets: a wait, not the owner's problem");
    assert.match(capped.reason, /withdrawal cap/);
  }
  // Idle that lifts HF out of the rung still goes to the debt (RT-20261127-5); less is kept for the sale, a wait.
  const r = { ...rung("derisk"), fireHf: R.derisk.hf };
  const lift = DEBT - (10 * P_DERISK * LT) / R.derisk.hf + 1;
  const withIdle = planProtect(base({ ...ok(P_DERISK, DEBT, lift), zecWithdrawRoom: 0n }, r));
  assert.equal(withIdle.kind, "repay-only", "the idle USDC still goes to the debt (RT-20261127-5)");
  if (withIdle.kind === "repay-only") {
    assert.equal(withIdle.repayUsdc, BigInt(Math.round(lift * 1e6)));
    assert.match(withIdle.note ?? "", /withdrawal cap/);
  }
  const kept = planProtect(base({ ...ok(P_DERISK, DEBT, 50), zecWithdrawRoom: 0n }, r));
  assert.equal(kept.kind, "refused", "50 USDC does not lift HF out of the rung: kept for the sale");
  if (kept.kind === "refused") assert.equal(kept.permanent, false);
});

test("review of RT-20261127-5 (M): where the sale only waits, a dust donation is not repaid as the rung's answer — idle is repaid only when it lifts HF out of the rung", () => {
  const show = (x: unknown) => JSON.stringify(x, (_k, y) => (typeof y === "bigint" ? y.toString() : y));
  const r = { ...rung("derisk"), fireHf: R.derisk.hf };
  const dust = 1n; // one base unit, sent by anyone to the Account's USDC token account
  const dusted = (v: Ok): Ok => ({ ...v, idleUsdc: dust });
  const v = ok(P_DERISK, DEBT, 0);
  // The three waits: a klend price check clear, Kamino's withdrawal cap, the sell budget's period.
  const waits: [string, PlanInput][] = [
    ["a price check clear", base({ ...dusted(v), saleAllowed: false }, r)],
    ["the withdrawal cap", base({ ...dusted(v), zecWithdrawRoom: 0n }, r)],
    ["the sell budget used up", base(dusted(v), r, { grant: grant({ sellLeft: 0n }) })],
  ];
  for (const [why, input] of waits) {
    const p = planProtect(input);
    assert.equal(p.kind, "refused", `${why}: ${show(p)}`);
    if (p.kind === "refused") {
      assert.equal(p.permanent, false, `${why}: a wait`);
      assert.match(p.reason, /is kept for the sale/, why);
    }
  }
  // Idle that lifts HF out of the rung (above its fire level) is repaid in full while the sale waits.
  const atFire = DEBT - (10 * P_DERISK * LT) / R.derisk.hf; // what lifts HF exactly to the de-risk rung's fire level
  const lift = atFire + 0.5;
  const big = planProtect(base({ ...ok(P_DERISK, DEBT, lift), saleAllowed: false }, r));
  assert.equal(big.kind, "repay-only", show(big));
  if (big.kind === "repay-only") {
    assert.equal(big.repayUsdc, BigInt(Math.round(lift * 1e6)));
    assert.ok(big.expectedHf >= R.derisk.hf, String(big.expectedHf));
  }
  // …and idle just short of that is kept.
  const short = planProtect(base({ ...ok(P_DERISK, DEBT, atFire - 0.5), saleAllowed: false }, r));
  assert.equal(short.kind, "refused", show(short));
  // A wait with no fire level known never plans a partial repay.
  const blind = planProtect(base({ ...ok(P_DERISK, DEBT, lift), saleAllowed: false }, rung("derisk")));
  assert.equal(blind.kind, "refused", show(blind));
  // A repay that exhausts the repay budget is still planned (the program accepts it), dust or not.
  const exhaust = planProtect(base({ ...ok(P_DERISK, DEBT, 50), saleAllowed: false }, r, { grant: grant({ repayLeft: 40n * USDC }) }));
  assert.equal(exhaust.kind, "repay-only", show(exhaust));
  // Where no sale can come (keeper capital short — RT-20261127-5's own case), all the idle is still repaid.
  const capitalShort = planProtect(base(ok(P_DERISK, DEBT, 50), r, { keeperUsdc: 0n }));
  assert.equal(capitalShort.kind, "repay-only", show(capitalShort));
  if (capitalShort.kind === "repay-only") assert.equal(capitalShort.repayUsdc, 50n * USDC);
});

test("review of RT-20261127-5: the dispatcher reads the rung's fire level from the ladder the program judges the Account by", () => {
  // A recorded entry HF derives the ladder (ladder_for_recorded); none, or one under the minimum, is the floor's.
  for (const i of [1, 2, 3]) {
    assert.equal(rungFireHf(16_250n, i), ladderBpsFor(16_250)[i]!.hfBps / 10_000);
    assert.equal(rungFireHf(0n, i), HF_LADDER[i]!.hf);
    assert.equal(rungFireHf(11_000n, i), HF_LADDER[i]!.hf);
  }
  assert.equal(rungFireHf(16_250n, 7), undefined);
});

test("RT-20261126-37: a sale at a USDC borrow factor of 120 % lands Kamino's HF (debt × 1.2) at the disarm level and leaves its LTV under the cap", () => {
  const BF = 1.2;
  // Kamino's HF with the factor: C·P·LT ÷ (D × BF). A price that puts it midway in the de-risk band.
  const price = (between(R.derisk, R.emergency) * DEBT * BF) / (10 * LT);
  const v: Ok = { ...ok(price, DEBT), hf: (10 * price * LT) / (DEBT * BF), loanToValueBps: Math.round(((DEBT * BF) / (10 * price)) * 10_000), debtBorrowFactor: BF };
  const p = planProtect(base(v, rung("derisk"), { grant: grant({ repayLeft: 50_000n * USDC, sellLeft: 10n * ZEC }), keeperUsdc: 50_000n * USDC }));
  assert.equal(p.kind, "sale", JSON.stringify(p, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
  if (p.kind !== "sale") return;
  const sold = Number(p.sellZec) / 1e8;
  const repaid = Number(p.repayUsdc) / 1e6;
  const kaminoAfter = ((10 - sold) * price * LT) / ((DEBT - repaid) * BF);
  assert.ok(kaminoAfter >= R.derisk.disarmHf, `Kamino's HF after the sale ${kaminoAfter} under the disarm level ${R.derisk.disarmHf}`);
  assert.ok(Math.abs(p.expectedHf - kaminoAfter) < 1e-9, `the plan's expected HF ${p.expectedHf} is Kamino's ${kaminoAfter}`);
  // klend's withdraw bound: the weighted debt stays under the cap of what is left.
  assert.ok((DEBT - repaid) * BF <= (10 - sold) * price * CAP + 1e-6, "Kamino's LTV cap would refuse the withdraw");
  // Without the factor the same plan would have been sized for HF = C·P·LT ÷ D and landed short by Kamino's count.
  const unweighted = planProtect(base({ ...v, debtBorrowFactor: undefined }, rung("derisk"), { grant: grant({ repayLeft: 50_000n * USDC, sellLeft: 10n * ZEC }), keeperUsdc: 50_000n * USDC }));
  if (unweighted.kind === "sale") assert.ok(((10 - Number(unweighted.sellZec) / 1e8) * price * LT) / ((DEBT - Number(unweighted.repayUsdc) / 1e6) * BF) < R.derisk.disarmHf, "control: the factor-blind size falls short");
});

test("RT-20261126-38: with the USDC reserve Obsolete beside an Active ZEC one (klend refuses the withdraw) no sale is planned: idle USDC is repaid, else a counted refusal", () => {
  const why = "Kamino marked the USDC reserve Obsolete and the ZEC reserve is Active";
  const short = planProtect(base({ ...ok(P_DERISK, DEBT, 50), saleRefusal: why }, rung("derisk")));
  assert.equal(short.kind, "repay-only");
  if (short.kind === "repay-only") {
    assert.equal(short.repayUsdc, 50n * USDC, "all the idle USDC");
    assert.equal(short.sellZec, 0n);
  }
  const none = planProtect(base({ ...ok(P_DERISK, DEBT), saleRefusal: why }, rung("derisk")));
  assert.equal(none.kind, "refused");
  if (none.kind === "refused") {
    assert.equal(none.permanent, false);
    assert.match(none.reason, /Obsolete/);
  }
  // control: the same position without the refusal sells
  assert.equal(planProtect(base(ok(P_DERISK, DEBT), rung("derisk"))).kind, "sale");
});
