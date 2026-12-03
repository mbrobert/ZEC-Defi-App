/**
 * Next up 25 (D29, founder 2026-11-29): the keeper's reserve top-up threshold. The keeper aims a little above each
 * rung's disarm level (`planMarginBps`), so a reserve held at exactly one requirement is routinely a few basis points
 * short of that target: rungs 3–4 crossed the bridge for the difference, and rung 2 (answered on Solana) sold ZEC for
 * it (`MODEL-RESERVE-2026-09-19.md` §5 item 4, `BACKLOG.md` O-7). The program refuses an action that leaves HF under
 * disarm (`ProtectionIneffective`), so the gap cannot simply be left for a later check. The founder's answer: when the
 * Account's own USDC covers at least 95 % of the need AND reaches the bare disarm level, repay it all on Solana,
 * without the margin, on the record's first attempt; otherwise (and on any retry) today's route.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rungById } from "@zyo/shared";
import { bridgeDecision, TOPUP_SKIP_COVER_BPS } from "../src/solana/pair.js";
import { planProtect, usdcNeededFor, type PlanInput } from "../src/solana/policy.js";
import type { SolanaValuation } from "../src/solana/valuation.js";

type Ok = Extract<SolanaValuation, { kind: "OK" }>;
const ZEC = 100_000_000n;
const USDC = 1_000_000n;
const LT = 0.65;
const MARGIN_BPS = 50;

function ok(price: number, debt: number, idleUsdcUnits: bigint): Ok {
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
    idleUsdc: idleUsdcUnits,
    idleZec: 0n,
    independent: true,
    saleAllowed: true,
    zecChecksWhole: true,
  };
}
const derisk = { id: 2, disarmHf: rungById("derisk").disarmHf };
const plan = (v: Ok, over: Partial<PlanInput> = {}) =>
  planProtect({ valuation: v, rung: derisk, grant: { live: true, allowedRungs: 0b1111, repayLeft: 5_000n * USDC, sellLeft: 5n * ZEC, sellAllowed: true, maxSellSlippageBps: 200 }, keeperUsdc: 10_000n * USDC, saleDiscountBps: 0, marginBps: MARGIN_BPS, ...over });

/** A position a little under the de-risk disarm level, and its two needs: with the keeper's margin and without. */
function scene() {
  const debt = 3990;
  const price = (derisk.disarmHf * 0.995 * debt) / (10 * LT); // HF half a percent under disarm
  const v0 = ok(price, debt, 0n);
  const margined = usdcNeededFor(v0, derisk.disarmHf * (1 + MARGIN_BPS / 10_000));
  const bare = usdcNeededFor(v0, derisk.disarmHf);
  return { price, debt, margined, bare };
}

test("the founder's number: 95 %", () => {
  assert.equal(TOPUP_SKIP_COVER_BPS, 9_500);
});

test("bridgeDecision: a small gap is answered on Solana; anything else crosses as today", () => {
  const base = { action: "derisk", status: "linked" as const, burnerAvailable: true, inFlightAgeS: null, stallS: 1800, idleCoversNeed: false };
  const small = bridgeDecision({ ...base, smallGap: true });
  assert.equal(small.route, "solana");
  assert.match(small.reason, /95 %.*without the keeper's margin/);
  assert.equal(bridgeDecision({ ...base, smallGap: false }).route, "bridge", "today's route, pinned");
});

test("planProtect marginless: idle at 97 % of the margined need but over the bare need is a repay of ALL of it, landing at or above disarm", () => {
  const s = scene();
  assert.ok(s.margined > s.bare, "the margin makes a difference here");
  const idle = (s.margined * 97n) / 100n;
  assert.ok(idle >= s.bare, "scene: the idle USDC reaches the bare disarm level");
  const v = ok(s.price, s.debt, idle);
  const p = plan(v, { marginless: true });
  assert.equal(p.kind, "repay-only", JSON.stringify(p, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
  if (p.kind !== "repay-only") return;
  assert.equal(p.repayUsdc, idle, "all the idle USDC goes to the debt");
  assert.ok(p.expectedHf >= derisk.disarmHf, `expected HF ${p.expectedHf} ≥ disarm ${derisk.disarmHf}`);
  // Today's behaviour on the same inputs, pinned: with the margin, idle falls short and the keeper sells ZEC.
  assert.equal(plan(v).kind, "sale");
});

test("planProtect marginless: idle under the bare need is refused, never a sale — the caller then takes today's route", () => {
  const s = scene();
  const v = ok(s.price, s.debt, s.bare - 1n);
  const p = plan(v, { marginless: true });
  assert.equal(p.kind, "refused");
});
