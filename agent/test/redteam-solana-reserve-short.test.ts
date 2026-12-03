/**
 * RT-20261127-5 (Medium) — the cross-chain reserve can never answer the repay rung it exists for.
 *
 * Flaw (agent half, proven here):
 *   agent/src/solana/policy.ts:92   planProtect plans repay-only only when idle >= need (need sized to the
 *                                   rung's disarm level x (1 + marginBps));
 *   agent/src/solana/policy.ts:129  otherwise the sale branch, which with keeperUsdc = 0 (the default
 *                                   KEEPER_MAX_SALE_USDC = 0, agent/src/solana/config.ts:89 via
 *                                   agent/src/solana/dispatcher.ts:256) returns the TRANSIENT refusal
 *                                   "keeper capital short" — retried, then abandoned (monitor.ts:294);
 *   agent/src/solana/pair.ts:75     a repay is always answered on Solana, never bridged, so no top-up is asked.
 * The reserve is sized by packages/shared/src/health.ts:418 `reserveUnitsFor` (= solana health.rs
 * `reserve_units_for`, ceil(D x (disarm2 - rung2) / disarm2)): the lift from EXACTLY the repay rung to its
 * disarm level. The rung only fires strictly below the rung (keeper_protect.rs:77-85 `expected_rung`), so at
 * every firing the need exceeds the reserve and the idle USDC sits unused while HF falls.
 *
 * On chain the same all-or-nothing rule refuses a partial repay of all the idle USDC:
 *   solana/programs/oilskin/src/instructions/keeper_protect.rs:295-298
 *     require!(hf_after >= rung.disarm_hf_bps || repay_exhausted || (sell_zec > 0 && sell_exhausted),
 *              OilskinError::ProtectionIneffective)
 * with the repay budget = the whole debt (web/lib/solana/plan.ts:211), so repay_exhausted is never true.
 * That localnet half is proven separately; this file is the pure agent half.
 *
 * Related: BACKLOG O-7 accepts the overshoot on the premise "the rung repaid what it had" / "a cross-chain
 * top-up is requested" — neither happens in today's code.
 *
 * What a fix must make true: on a cross-chain loop position at the repay rung with idle USDC = the reserve,
 * HF just under the rung and no keeper capital, the keeper APPLIES the reserve (a repay-only plan spending the
 * idle USDC, which the program must accept as "all idle spent") or routes a cross-chain top-up for the
 * difference — never a transient "keeper capital short" refusal while the reserve sits unused.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ladderFor, ladderBpsFor, reserveUnitsFor, rungById } from "@zyo/shared";
import { planProtect, usdcNeededFor, type PlanInput } from "../src/solana/policy.js";
import { bridgeDecision } from "../src/solana/pair.js";
import type { SolanaValuation } from "../src/solana/valuation.js";

type Ok = Extract<SolanaValuation, { kind: "OK" }>;
const ZEC = 100_000_000n;
const USDC = 1_000_000n;
const LT = 0.65;
const ENTRY_HF = 1.625; // Kamino's 40 % cap at LT 65 % (crosschain.spec.ts:245)
const ENTRY_HF_BPS = 16_250;
const DEBT = 4_000; // USDC
const DEBT_UNITS = BigInt(DEBT) * USDC;
const MARGIN_BPS = 50; // planMarginBps default (agent/src/solana/config.ts:90)
const LADDER = ladderFor(ENTRY_HF);
const REPAY = rungById("repay", LADDER);
const REPAY_IX = LADDER.findIndex((r) => r.id === "repay");
const RESERVE = reserveUnitsFor(DEBT_UNITS, ENTRY_HF_BPS);

/** The price that puts 10 ZEC against `debt` USDC at `hf`. */
const priceAt = (hf: number, debt = DEBT) => (hf * debt) / (10 * LT);

/** 10 ZEC at `price`, `debt` USDC, LT 65 %, Kamino cap 40 %, idle USDC in base units (same shape as solana-policy.test.ts). */
function ok(price: number, debt: number, idleUnits: bigint): Ok {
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
    idleUsdc: idleUnits,
    idleZec: 0n,
    independent: true,
    // Setup only (2026-12-02 import): Next up 37 / 133 added these fields; every klend check set, as on the day of the proof.
    saleAllowed: true,
    zecChecksWhole: true,
  };
}
const repayRung = { id: REPAY_IX, disarmHf: REPAY.disarmHf };
/** The grant the web writes: repay budget = the whole debt (plan.ts:211), all rungs, sales allowed. */
const grant = (over: Partial<PlanInput["grant"]> = {}): PlanInput["grant"] => ({ live: true, allowedRungs: 0b1111, repayLeft: DEBT_UNITS, sellLeft: 5n * ZEC, sellAllowed: true, maxSellSlippageBps: 200, ...over });
/** keeperUsdc 0n: the default KEEPER_MAX_SALE_USDC = 0 (config.ts:89, dispatcher.ts:256). */
const input = (v: Ok, over: Partial<PlanInput> = {}): PlanInput => ({ valuation: v, rung: repayRung, grant: grant(), keeperUsdc: 0n, saleDiscountBps: 0, marginBps: MARGIN_BPS, ...over });

test("control: the ladder and the reserve are the shared/on-chain ones (entry 1.625 → repay 1.40, disarm 1.46; reserve ≈ 4.11 % of debt)", () => {
  assert.equal(REPAY.hf, 1.4);
  assert.equal(REPAY.disarmHf, 1.46);
  const bps = ladderBpsFor(ENTRY_HF_BPS)[1]!;
  assert.equal(bps.hfBps, 14_000);
  assert.equal(bps.disarmHfBps, 14_600);
  // ceil(4,000 USDC × 600 / 14,600)
  assert.equal(RESERVE, (DEBT_UNITS * 600n + 14_599n) / 14_600n);
  assert.ok(Math.abs(Number(RESERVE) / Number(DEBT_UNITS) - 600 / 14_600) < 1e-6);
});

test("control: the harness is sound — with idle USDC covering the margined need, the same scene plans repay-only", () => {
  const v0 = ok(priceAt(1.3999), DEBT, 0n);
  const need = usdcNeededFor(v0, REPAY.disarmHf * (1 + MARGIN_BPS / 10_000));
  const v = ok(priceAt(1.3999), DEBT, need + USDC); // one USDC above the margined need
  const p = planProtect(input(v));
  assert.equal(p.kind, "repay-only", JSON.stringify(p, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
  if (p.kind === "repay-only") assert.ok(p.expectedHf >= REPAY.disarmHf, String(p.expectedHf));
});

test("control: at HF just under the rung the reserve is short of the lift even with ZERO margin (the on-chain need), by construction", () => {
  const v = ok(priceAt(1.3999), DEBT, RESERVE);
  assert.ok(v.hf < REPAY.hf, `the repay rung fires: hf ${v.hf} < ${REPAY.hf} (keeper_protect.rs expected_rung is strict)`);
  const needNoMargin = usdcNeededFor(v, REPAY.disarmHf);
  const needMargined = usdcNeededFor(v, REPAY.disarmHf * (1 + MARGIN_BPS / 10_000));
  assert.ok(needNoMargin > RESERVE, `on-chain need ${needNoMargin} vs reserve ${RESERVE}`);
  assert.ok(needMargined > needNoMargin);
  // Context (passes today): the repay rung is never routed over the bridge for a top-up (pair.ts:75).
  const route = bridgeDecision({ action: "repay", status: "linked", burnerAvailable: true, inFlightAgeS: null, stallS: 600, idleCoversNeed: false });
  assert.equal(route.route, "solana");
});

test("RT-20261127-5 SAFE OUTCOME: at the repay rung with idle USDC = the reserve and no keeper capital, the keeper applies the reserve instead of refusing 'keeper capital short'", () => {
  const v = ok(priceAt(1.3999), DEBT, RESERVE);
  assert.ok(v.hf < REPAY.hf && v.hf > rungById("derisk", LADDER).hf, `inside the repay band: hf ${v.hf}`);
  const p = planProtect(input(v));
  const shown = JSON.stringify(p, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
  assert.ok(
    !(p.kind === "refused" && /keeper capital short/.test(p.reason)),
    `RT-20261127-5: the reserve (${RESERVE} units, sized for HF exactly at the rung) sits unused at HF ${v.hf.toFixed(4)}: ${shown}`
  );
  assert.equal(p.kind, "repay-only", `the reserve is applied repay-only: ${shown}`);
  if (p.kind === "repay-only") assert.equal(p.repayUsdc, RESERVE, "the whole idle reserve reaches the debt");
});
