import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ENTRY_HF_FLOOR,
  HF_HYSTERESIS,
  HF_LADDER,
  rungById,
  entryHfForLtv,
  rungFor,
  isRungCleared,
  liquidationDropPct,
  rungDropPct,
  assertBps,
} from "../dist/index.js";

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

test("ladder constants are the pinned values: the 1.13 floor's ladder 1.12 / 1.09 / 1.07 / 1.05, disarming at rung + 0.02 (the hysteresis minimum; Next up 89)", () => {
  assert.equal(ENTRY_HF_FLOOR, 1.13);
  assert.equal(HF_HYSTERESIS, 0.05, "the hysteresis SCALE (0.05 at a 1.55 entry); the floor's own hysteresis is hysteresisFor(1.13)");
  assert.equal(hysteresisFor(ENTRY_HF_FLOOR), 0.02);
  assert.deepEqual(
    HF_LADDER.map((r) => [r.id, r.hf, r.disarmHf, r.severity, r.action]),
    [
      ["warn", 1.12, 1.14, 1, "notify"],
      ["repay", 1.09, 1.11, 2, "repay"],
      ["derisk", 1.07, 1.09, 3, "derisk"],
      ["emergency", 1.05, 1.07, 4, "emergency-unwind"],
    ],
  );
  for (const r of HF_LADDER) {
    assert.equal(r.disarmHf, Number((r.hf + hysteresisFor(ENTRY_HF_FLOOR)).toFixed(2)), `${r.id} disarm`);
  }
  for (let i = 1; i < HF_LADDER.length; i++) {
    assert.ok(HF_LADDER[i].hf < HF_LADDER[i - 1].hf);
    assert.ok(HF_LADDER[i].severity > HF_LADDER[i - 1].severity);
  }
  assert.ok(HF_LADDER[0].hf < ENTRY_HF_FLOOR, "warn sits under the floor — a position never opens inside its own alarm");
  assert.ok(Object.isFrozen(HF_LADDER));
});

test("entryHfForLtv = LT / LTV (cbBTC, WETH, a low-LT asset)", () => {
  close(entryHfForLtv(7800, 5000), 1.56);
  close(entryHfForLtv(8300, 5000), 1.66);
  close(entryHfForLtv(7800, 3000), 2.6);
  close(entryHfForLtv(6000, 4000), 1.5);
  assert.equal(entryHfForLtv(7800, 0), Number.POSITIVE_INFINITY);
  assert.throws(() => entryHfForLtv(7800.5, 5000), RangeError);
  assert.throws(() => entryHfForLtv(7800, -1), RangeError);
  assert.throws(() => entryHfForLtv(NaN, 5000), RangeError);
  assert.throws(() => entryHfForLtv(10001, 5000), RangeError);
});

test("rungFor returns the most severe fired rung and is healthy at/above warn", () => {
  assert.equal(rungFor(2.0), null);
  // the default ladder is the 1.13 floor's: 1.12 / 1.09 / 1.07 / 1.05
  assert.equal(rungFor(1.12), null, "boundary: hf == warn is not below warn");
  assert.equal(rungFor(1.1199)?.id, "warn");
  assert.equal(rungFor(1.09)?.id, "warn");
  assert.equal(rungFor(1.0899)?.id, "repay");
  assert.equal(rungFor(1.07)?.id, "repay");
  assert.equal(rungFor(1.0699)?.id, "derisk");
  assert.equal(rungFor(1.05)?.id, "derisk");
  assert.equal(rungFor(1.0499)?.id, "emergency");
  assert.equal(rungFor(0.5)?.id, "emergency");
  assert.equal(rungFor(0)?.id, "emergency");
  assert.equal(rungFor(Number.POSITIVE_INFINITY), null, "Aave no-debt sentinel is healthy");
});

test("rungFor fails closed on unreadable input", () => {
  assert.throws(() => rungFor(NaN), TypeError);
  assert.throws(() => rungFor(-0.1), TypeError);
  assert.throws(() => rungFor(undefined as any), TypeError);
  assert.throws(() => rungFor("1.4" as any), TypeError);
});

test("hysteresis: a fired rung clears only at disarmHf", () => {
  assert.equal(isRungCleared("warn", 1.12), false);
  assert.equal(isRungCleared("warn", 1.1399), false);
  assert.equal(isRungCleared("warn", 1.14), true);
  assert.equal(isRungCleared(rungById("emergency"), 1.07), true);
  assert.equal(isRungCleared("emergency", 1.069), false);
  assert.equal(isRungCleared("repay", NaN), false, "fail closed");
});

test("liquidationDropPct and rungDropPct", () => {
  close(liquidationDropPct(7800, 5000), (1 - 5000 / 7800) * 100); // ≈ 35.9 %
  close(liquidationDropPct(8300, 5000), (1 - 5000 / 8300) * 100); // ≈ 39.8 %
  close(liquidationDropPct(7800, 3000), (1 - 3000 / 7800) * 100);
  assert.equal(liquidationDropPct(7800, 0), 100);
  assert.equal(liquidationDropPct(0, 5000), 0);
  assert.equal(liquidationDropPct(5000, 6000), 0, "already liquidatable → clamp at 0");
  // warn fires at price × warn.hf × LTV / LT
  close(rungDropPct("warn", 7800, 5000), (1 - (rungById("warn").hf * 5000) / 7800) * 100);
  close(rungDropPct("emergency", 7800, 5000), (1 - (rungById("emergency").hf * 5000) / 7800) * 100);
  assert.ok(rungDropPct("emergency", 7800, 5000) < liquidationDropPct(7800, 5000));
  assert.ok(rungDropPct("warn", 7800, 5000) < rungDropPct("repay", 7800, 5000));
});

test("assertBps", () => {
  assert.doesNotThrow(() => assertBps(0, "x"));
  assert.doesNotThrow(() => assertBps(10000, "x"));
  for (const bad of [-1, 10001, 1.5, NaN, Infinity, "5000"]) {
    assert.throws(() => assertBps(bad as number, "x"), RangeError);
  }
});

// ---------------------------------------------------------------------------
// The derived ladder (BUILD-PLAN-2026-09-12 §2b, step A4)
// ---------------------------------------------------------------------------
import {
  ladderFor,
  hysteresisFor,
  hfFromWad,
  entryHfAtLtvBps,
  rungDropPctAtHf,
  ladderForRecorded,
  offeredLtvBounds,
  ltvForEntryHfBps,
  drawdownToLiquidationPct,
  HF_MARKS,
  MIN_LADDER_ENTRY_HF,
  LADDER_RUNG_FACTORS,
  EMERGENCY_HF_MIN,
  HF_HYSTERESIS_MIN,
  ladderBpsFor,
  MAX_LADDER_ENTRY_HF,
  hysteresisBpsFor,
  reserveFractionFor,
  reserveUnitsFor,
  positionNetPct,
  idleReserveFractionFor,
  LADDER_RUNG_FACTORS_PCT,
  EMERGENCY_HF_MIN_BPS,
  HF_HYSTERESIS_MIN_BPS,
  HF_HYSTERESIS_SCALE_BPS,
  HF_HYSTERESIS_SPAN_BPS,
} from "../dist/index.js";

test("HF_LADDER is ladderFor(ENTRY_HF_FLOOR) rung for rung — ladderFor(1.13) since Next up 89 — and ladderFor(1.25) and ladderFor(1.55) are unchanged", () => {
  assert.deepEqual(ladderFor(1.13), HF_LADDER);
  assert.deepEqual(
    ladderFor(1.25).map((r) => [r.id, r.hf, r.disarmHf]),
    [["warn", 1.23, 1.25], ["repay", 1.16, 1.18], ["derisk", 1.09, 1.11], ["emergency", 1.05, 1.07]],
  );
  assert.equal(hysteresisFor(1.25), 0.02, "max(0.02, 0.05 × 0.25 ÷ 0.55 = 0.0227) → 0.02");
  assert.deepEqual(
    ladderFor(1.55).map((r) => [r.id, r.hf, r.disarmHf]),
    [["warn", 1.5, 1.55], ["repay", 1.35, 1.4], ["derisk", 1.2, 1.25], ["emergency", 1.05, 1.1]],
  );
  assert.equal(hysteresisFor(1.55), HF_HYSTERESIS);
  assert.ok(Object.isFrozen(ladderFor(1.25)) && Object.isFrozen(ladderFor(1.25)[0]));
});

test("the worked rows of BUILD-PLAN §2b: e = 1.30 → 1.27 / 1.19 / 1.11 / 1.05, e = 1.25 → 1.23 / 1.16 / 1.09 / 1.05; hysteresis 0.03 and 0.02", () => {
  assert.deepEqual(ladderFor(1.3).map((r) => r.hf), [1.27, 1.19, 1.11, 1.05]);
  assert.deepEqual(ladderFor(1.25).map((r) => r.hf), [1.23, 1.16, 1.09, 1.05]);
  assert.equal(hysteresisFor(1.3), 0.03);
  assert.equal(hysteresisFor(1.25), 0.02);
  assert.deepEqual(ladderFor(1.3).map((r) => r.disarmHf), [1.3, 1.22, 1.14, 1.08]);
  assert.deepEqual(ladderFor(1.25).map((r) => r.disarmHf), [1.25, 1.18, 1.11, 1.07]);
  // Kamino's top on ZEC (LT 65 % at its 40 % cap): every rung sits above today's fixed ladder.
  assert.deepEqual(ladderFor(1.625).map((r) => r.hf), [1.57, 1.4, 1.23, 1.06]);
  // A generous position, D10 (2026-09-13): `warn` still follows the buffer, but the ACTING rungs are
  // capped at MAX_LADDER_ENTRY_HF's — 2.60 was 2.46 / 2.02 / 1.58 / 1.14 before the cap.
  assert.deepEqual(ladderFor(2.6).map((r) => r.hf), [2.46, 1.64, 1.36, 1.09]);
  assert.equal(hysteresisFor(2.6), 0.15);
});

test("D10: the acting rungs stop deriving above MAX_LADDER_ENTRY_HF, `warn` does not, and nothing at or below the cap moves", () => {
  // At and below the cap the rule is unchanged, rung for rung and disarm for disarm.
  for (const e of [1.25, 1.3, 1.55, 1.625, 1.9, 2.0]) {
    const L = ladderFor(e);
    const acting = ladderFor(Math.min(e, MAX_LADDER_ENTRY_HF));
    assert.deepEqual(L.map((r) => [r.hf, r.disarmHf]), acting.map((r) => [r.hf, r.disarmHf]), String(e));
  }
  const cap = ladderFor(MAX_LADDER_ENTRY_HF);
  assert.deepEqual(cap.map((r) => r.hf), [1.91, 1.64, 1.36, 1.09], "the cap's own ladder");

  // Above it, every ACTING rung is the cap's — trigger and disarm — however high the entry goes.
  for (const e of [2.05, 2.6, 4, 10, 78, 500]) {
    const L = ladderFor(e);
    assert.deepEqual(
      L.slice(1).map((r) => [r.id, r.hf, r.disarmHf]),
      cap.slice(1).map((r) => [r.id, r.hf, r.disarmHf]),
      `acting rungs at entry ${e}`
    );
    // …and `warn` keeps deriving, because a notification costs the owner nothing.
    assert.equal(L[0]!.action, "notify");
    assert.ok(L[0]!.hf > cap[0]!.hf, `warn still derives at ${e}`);
    assert.ok(L[0]!.hf < e, `warn sits under the entry at ${e}`);
  }

  // The defect this fixes: at entry 78 the keeper used to REPAY at 50.28 and DE-RISK at 28.72.
  const wild = ladderFor(78);
  assert.equal(rungFor(50.28, wild)!.id, "warn", "a position 50× clear of liquidation is notified, not repaid");
  assert.equal(rungFor(50.28, wild)!.action, "notify");
  assert.equal(rungFor(1.63, wild)!.id, "repay", "and the acting rungs still bite where danger is real");
  assert.equal(rungFor(1.35, wild)!.id, "derisk");
  assert.equal(rungFor(1.08, wild)!.id, "emergency");

  // The integer twin the Solana program runs agrees at every one of those entries.
  for (const e of [1.25, 2.0, 2.6, 10, 78]) {
    const f = ladderFor(e);
    const b = ladderBpsFor(Math.round(e * 10_000));
    assert.deepEqual(
      b.map((r) => [r.id, r.hfBps, r.disarmHfBps]),
      f.map((r) => [r.id, Math.round(r.hf * 10_000), Math.round(r.disarmHf * 10_000)]),
      `bps twin at ${e}`
    );
  }
});

test("ladderFor: rungs strictly decrease, disarm sits above every trigger, the emergency rung never falls under 1.05, and the entry is never born fired", () => {
  for (let e = MIN_LADDER_ENTRY_HF; e <= 25; e = Math.round((e + 0.01) * 100) / 100) {
    const L = ladderFor(e);
    assert.equal(L.length, 4, String(e));
    for (let i = 0; i < 4; i++) {
      assert.ok(L[i].disarmHf > L[i].hf, `${e} ${L[i].id} disarm`);
      if (i > 0) assert.ok(L[i].hf < L[i - 1].hf, `${e} ${L[i].id} order`);
      assert.ok(L[i].severity === i + 1);
    }
    assert.ok(L[3].hf >= EMERGENCY_HF_MIN, `${e} emergency`);
    assert.ok(L[0].hf < e, `${e} warn under the entry`);
    assert.ok(hysteresisFor(e) >= HF_HYSTERESIS_MIN);
  }
  // the collapse band: below MIN_LADDER_ENTRY_HF the four rungs do not fit and the call refuses
  assert.throws(() => ladderFor(1.09), RangeError);
  assert.throws(() => ladderFor(1.0), RangeError);
  assert.throws(() => ladderFor(NaN), RangeError);
  assert.throws(() => ladderFor(Infinity), RangeError);
  // near the bottom the clamp lifts the rungs one hysteresis (0.02) apart (Next up 89; it was 0.01)
  assert.deepEqual(ladderFor(1.13).map((r) => r.hf), [1.12, 1.09, 1.07, 1.05]);
  assert.throws(() => ladderFor(1.12), RangeError);
});

test("rungFor / isRungCleared / rungDropPct take a derived ladder; defaults stay the floor's", () => {
  const L = ladderFor(1.3);
  assert.equal(rungFor(1.28, L), null);
  assert.equal(rungFor(1.269, L)?.id, "warn");
  assert.equal(rungFor(1.18, L)?.id, "repay");
  assert.equal(rungFor(1.1, L)?.id, "derisk");
  assert.equal(rungFor(1.04, L)?.id, "emergency");
  assert.equal(rungFor(1.28), null, "the default is the 1.25 floor's ladder, where 1.28 sits above the 1.23 warn rung");
  assert.equal(rungFor(1.28, ladderFor(1.55))?.id, "repay", "on the old 1.55 table 1.28 was already under the repay rung");
  assert.equal(isRungCleared("warn", 1.29, L), false);
  assert.equal(isRungCleared("warn", 1.3, L), true);
  assert.equal(isRungCleared(L[1], 1.22), true, "a rung object carries its own disarm");
  // On cbBTC (LT 78 %) at the LTV that HF 1.30 implies (60 %), warn fires on a 2.3 % fall, emergency on 19.2 %.
  const ltv = ltvForEntryHfBps(7800, 1.3);
  assert.equal(ltv, 6000);
  close(rungDropPct("warn", 7800, ltv, L), (1 - (1.27 * 6000) / 7800) * 100);
  close(rungDropPct(L[3], 7800, ltv), (1 - (1.05 * 6000) / 7800) * 100);
  assert.throws(() => rungById("warn", []), Error);
});

test("the slider identities: LTV = LT ÷ HF floored to bps; drawdown = 1 − 1 ÷ HF; the two marks", () => {
  assert.equal(ltvForEntryHfBps(7800, 1.55), 5032);
  assert.equal(ltvForEntryHfBps(7800, 1.3), 6000);
  assert.equal(ltvForEntryHfBps(7800, 1.25), 6240);
  assert.equal(ltvForEntryHfBps(8300, 1.55), 5354);
  assert.equal(ltvForEntryHfBps(6500, 1.625), 4000);
  assert.equal(ltvForEntryHfBps(7800, 1000), 7);
  close(drawdownToLiquidationPct(1.55), 35.483870967741936);
  close(drawdownToLiquidationPct(1.3), 23.076923076923077);
  close(drawdownToLiquidationPct(1.25), 20);
  close(drawdownToLiquidationPct(2), 50);
  // LTV ↔ HF round-trips within a bp's worth
  for (const hf of [1.25, 1.3, 1.55, 1.95, 2.6]) close(entryHfForLtv(7800, ltvForEntryHfBps(7800, hf)), hf, 0.002);
  assert.throws(() => ltvForEntryHfBps(7800, 0.99), RangeError);
  assert.throws(() => drawdownToLiquidationPct(0.5), RangeError);
  assert.deepEqual(HF_MARKS.map((m) => [m.id, m.hf]), [["sheltered", 1.55], ["expert", 1.3]]);
  assert.ok(Object.isFrozen(HF_MARKS));
});

test("the floor is a parameter everywhere the offered LTV is derived — the shared default is the pinned 1.13 (cbBTC 69.02 %, WETH 73.45 %; Next up 89), and there is no product cap any more", async () => {
  const { maxOfferedLtvBps, maxOfferedLtvStopBps, ltvPresets, isOfferableLtv } = await import("../dist/index.js");
  assert.equal(maxOfferedLtvBps(7800), 6902);
  assert.equal(maxOfferedLtvBps(7800, 1.25), 6240);
  assert.equal(maxOfferedLtvBps(8300), 7345);
  assert.equal(maxOfferedLtvBps(7800, 1.55), 5032, "at the old floor the derived top was 50.32 % — the 50 % cap that used to clip it is gone");
  assert.equal(maxOfferedLtvBps(6000, 1.55), 3870);
  assert.equal(maxOfferedLtvBps(6000, 1.25), 4800);
  assert.equal(maxOfferedLtvStopBps(6000, 1.25), 4800);
  assert.equal(maxOfferedLtvStopBps(7800, 1.55), 5000);
  assert.equal(ltvPresets(7800, 1.55)[2].ltvBps, 5032);
  assert.equal(ltvPresets(7800)[2].ltvBps, 6902);
  assert.equal(isOfferableLtv(7800, 6902), true);
  assert.equal(isOfferableLtv(7800, 6903), false);
  assert.equal(isOfferableLtv(7800, 6241, 1.25), false);
  assert.equal(isOfferableLtv(7800, 5100, 1.55), false);
  assert.throws(() => maxOfferedLtvBps(7800, 1), RangeError);
});

test("hfFromWad: a router record at 18 decimals becomes the four-decimal number the ladder derives from; 0 stays 0", () => {
  assert.equal(hfFromWad(1_550_080_000_000_000_000n), 1.5500, "1.55008 (the 1.55 choice after the LTV was floored to whole bps) truncates to 1.55");
  assert.equal(hfFromWad(1_300_000_000_000_000_000n), 1.3);
  assert.equal(hfFromWad(1_249_999_999_999_999_999n), 1.2499, "truncated, not rounded");
  assert.equal(hfFromWad(0n), 0);
  assert.deepEqual(ladderFor(hfFromWad(1_300_000_000_000_000_000n)).map((r) => r.hf), [1.27, 1.19, 1.11, 1.05]);
  assert.throws(() => hfFromWad(-1n), RangeError);
});

test("entryHfAtLtvBps truncates LT ÷ LTV to four decimals — the number the router records and hfFromWad reads back; rungDropPctAtHf is 1 − rung ÷ entry", () => {
  assert.equal(entryHfAtLtvBps(7800, 5032), 1.55, "the 1.55 choice after the LTV was floored: 1.55007… → 1.55");
  assert.equal(entryHfAtLtvBps(7800, 5000), 1.56);
  assert.equal(entryHfAtLtvBps(8300, 5000), 1.66);
  assert.equal(entryHfAtLtvBps(6000, 3870), 1.5503);
  assert.equal(entryHfAtLtvBps(7800, 0), Number.POSITIVE_INFINITY);
  const warn = ladderFor(1.95)[0]!;
  assert.ok(Math.abs(rungDropPctAtHf(warn, 1.95) - 100 * (1 - 1.86 / 1.95)) < 1e-9);
  assert.equal(rungDropPctAtHf(warn, Number.POSITIVE_INFINITY), 100);
  assert.equal(rungDropPctAtHf(warn, 1.5), 0, "a rung above the entry has already fired: no fall needed, never negative");
  assert.throws(() => rungDropPctAtHf(warn, 0.9), RangeError);
});

test("ladderForRecorded is the keeper's fallback rule: a usable record derives its ladder, anything else is the floor's, and it never throws", () => {
  assert.deepEqual(ladderForRecorded(1.3), { ladder: ladderFor(1.3), derived: true });
  assert.deepEqual(ladderForRecorded(1.55).ladder.map((r) => r.hf), [1.5, 1.35, 1.2, 1.05], "a 1.55 record derives the old table");
  assert.deepEqual(ladderForRecorded(1.13), { ladder: HF_LADDER, derived: true });
  assert.deepEqual(ladderForRecorded(1.25).ladder.map((r) => r.hf), [1.23, 1.16, 1.09, 1.05], "a 1.25 record keeps its ladder");
  for (const bad of [null, undefined, 0, 1.05, 1.12, Number.NaN, Number.POSITIVE_INFINITY]) {
    const r = ladderForRecorded(bad as number | null | undefined);
    assert.equal(r.derived, false, String(bad));
    assert.deepEqual(r.ladder.map((x) => x.hf), [1.12, 1.09, 1.07, 1.05], "anything unusable runs on the 1.13 floor's ladder");
  }
});

test("offeredLtvBounds names what stops the slider — the floor (1.25 here; the default is 1.13) on cbBTC and WETH, Aave's own LTV when it is the smaller, nothing else; a tie names the floor", () => {
  assert.deepEqual(offeredLtvBounds(7800, 7300, 1.25), { maxLtvBps: 6240, minHf: 1.25, binding: "entry_hf_floor" });
  assert.deepEqual(offeredLtvBounds(8300, 8000, 1.25), { maxLtvBps: 6640, minHf: 1.25, binding: "entry_hf_floor" });
  // the default 1.13 on Aave's live Base reserves (LT 84 %, LTV 81 %; Addendum 31): the floor binds at 74.33 %
  assert.deepEqual(offeredLtvBounds(8400, 8100), { maxLtvBps: 7433, minHf: 1.13, binding: "entry_hf_floor" });
  assert.deepEqual(offeredLtvBounds(7800, 7300, 1.55), { maxLtvBps: 5032, minHf: 1.55, binding: "entry_hf_floor" }, "at the old floor: 50.32 %, no cap clipping it to 50");
  assert.deepEqual(offeredLtvBounds(6000, 7300, 1.25), { maxLtvBps: 4800, minHf: 1.25, binding: "entry_hf_floor" });
  assert.deepEqual(offeredLtvBounds(6000, 7300, 1.55), { maxLtvBps: 3870, minHf: 1.5503, binding: "entry_hf_floor" });
  assert.deepEqual(offeredLtvBounds(7800, 4500), { maxLtvBps: 4500, minHf: 1.7333, binding: "venue_max_ltv" });
  assert.deepEqual(offeredLtvBounds(7800, 6000, 1.25), { maxLtvBps: 6000, minHf: 1.3, binding: "venue_max_ltv" }, "Aave's 60 % under the floor's 62.4 %: the venue binds and the slider stops at 1.30");
  assert.deepEqual(offeredLtvBounds(7800, 0), { maxLtvBps: 0, minHf: Number.POSITIVE_INFINITY, binding: "venue_max_ltv" }, "an LTV→0 deprecation offers nothing");
  // A tie (6250 / 1.25 = 5000 exactly, venue 5000): the floor is named — what the user cannot change comes first.
  assert.equal(offeredLtvBounds(6250, 5000, 1.25).binding, "entry_hf_floor");
  assert.throws(() => offeredLtvBounds(0.78, 7300), RangeError);
});

test("K-L1 (AUDIT-2026-11-16): at an exact half-cent tie the float hysteresis rounds up, as the chain's integer rule does", () => {
  // 0.05 × 0.275 ÷ 0.55 is exactly 0.025; in floating point it came out 0.024999… and rounded to 0.02.
  assert.equal(hysteresisFor(1.275), 0.03);
  assert.equal(hysteresisBpsFor(12_750), 300);
  assert.deepEqual(ladderFor(1.275).map((r) => Math.round(r.disarmHf * 10_000)), ladderBpsFor(12_750).map((r) => r.disarmHfBps));
  assert.deepEqual(ladderFor(1.605).map((r) => Math.round(r.disarmHf * 10_000)), ladderBpsFor(16_050).map((r) => r.disarmHfBps));
  // a non-tie next to it is untouched
  assert.equal(hysteresisFor(1.2749), 0.02);
  assert.equal(hysteresisFor(1.25), 0.02);
  assert.equal(hysteresisFor(1.55), 0.05);
});

test("ladderBpsFor is ladderFor in integers — every BASIS POINT of entry from 1.13 to 25.00, rung for rung, disarm for disarm (the Solana program's rule)", () => {
  // Stepped by 1 bp, not 0.01: a chain record carries four decimals, and the ties live between the cents.
  for (let eBps = Math.round(MIN_LADDER_ENTRY_HF * 10_000); eBps <= 250_000; eBps++) {
    const e = eBps / 10_000;
    const L = ladderFor(e);
    const B = ladderBpsFor(eBps);
    assert.equal(hysteresisBpsFor(eBps), Math.round(hysteresisFor(e) * 10_000), `hysteresis at ${e}`);
    for (let i = 0; i < 4; i++) {
      assert.equal(B[i].id, L[i].id);
      assert.equal(B[i].hfBps, Math.round(L[i].hf * 10_000), `${e} ${L[i].id} rung`);
      assert.equal(B[i].disarmHfBps, Math.round(L[i].disarmHf * 10_000), `${e} ${L[i].id} disarm`);
      assert.equal(B[i].severity, L[i].severity);
    }
  }
  assert.deepEqual(ladderBpsFor(16_250).map((r) => [r.hfBps, r.disarmHfBps]), [[15_700, 16_300], [14_000, 14_600], [12_300, 12_900], [10_600, 11_200]]);
  assert.deepEqual(ladderBpsFor(11_300).map((r) => r.hfBps), HF_LADDER.map((r) => Math.round(r.hf * 10_000)));
  assert.throws(() => ladderBpsFor(11_299), RangeError);
  assert.throws(() => ladderBpsFor(12_500.5), RangeError);
  assert.deepEqual(LADDER_RUNG_FACTORS_PCT, [91, 64, 36, 9]);
  assert.equal(EMERGENCY_HF_MIN_BPS, 10_500);
  assert.equal(HF_HYSTERESIS_MIN_BPS, 200);
  assert.equal(HF_HYSTERESIS_SCALE_BPS, 500);
  assert.equal(HF_HYSTERESIS_SPAN_BPS, 5_500);
});

test("the cross-chain reserve is the rung-2 requirement: 4.11 % of the debt at the 1.625 entry, rounded up in base units, zero debt → zero", () => {
  assert.equal(Math.round(reserveFractionFor(1.625) * 10_000) / 10_000, 0.0411, "(1.46 − 1.40) ÷ 1.46");
  assert.equal(Math.round(reserveFractionFor(1.25) * 10_000) / 10_000, 0.0169, "(1.18 − 1.16) ÷ 1.18");
  // D10: above the cap the repay rung — and so the reserve — stops growing with the entry.
  assert.equal(Math.round(reserveFractionFor(2.6) * 10_000) / 10_000, 0.052, "(1.73 − 1.64) ÷ 1.73, the cap's rung");
  assert.equal(reserveFractionFor(2.6), reserveFractionFor(MAX_LADDER_ENTRY_HF));
  assert.equal(reserveFractionFor(78), reserveFractionFor(MAX_LADDER_ENTRY_HF));
  // 4,000 USDC of debt at entry 1.625: ceil(4_000e6 × 600 / 14_600) = ceil(164,383,561.64) = 164,383,562
  assert.equal(reserveUnitsFor(4_000_000_000n, 16_250), 164_383_562n);
  assert.equal(reserveUnitsFor(0n, 16_250), 0n);
  assert.equal(reserveUnitsFor(1n, 16_250), 1n, "rounds up, never to zero for a positive debt");
  // the same number the float rule gives, within one unit
  const f = reserveFractionFor(1.625) * 4_000_000_000;
  assert.ok(Math.abs(Number(reserveUnitsFor(4_000_000_000n, 16_250)) - f) <= 1);
  assert.throws(() => reserveUnitsFor(-1n, 16_250), RangeError);
  assert.throws(() => reserveUnitsFor(5n, 10_000), RangeError);
});

test("Y-A (AUDIT-2026-11-16): the position's net pays the borrow on the whole loan and earns the pool's rate only on the deployed share", () => {
  // Base: nothing idle — the identity the product has always shown.
  assert.equal(idleReserveFractionFor("aave", 1.625), 0);
  assert.equal(idleReserveFractionFor(null, 1.625), 0);
  assert.ok(Math.abs(positionNetPct(1.843, 4000, -5.29, 4.828) - (1.843 + 0.4 * (-5.29 - 4.828))) < 1e-12);
  assert.equal(positionNetPct(0.012, 0, 50, 4.828), 0.012, "zero LTV is pure supply");
  // Cross-chain: the rung-2 reserve stays on Solana and earns nothing.
  const R = idleReserveFractionFor("kamino", 1.625);
  assert.equal(R, reserveFractionFor(1.625));
  const withReserve = positionNetPct(0, 4000, 20, 3, R);
  assert.ok(Math.abs(withReserve - 0.4 * ((1 - R) * 20 - 3)) < 1e-12);
  // The old identity was high by exactly LTV × R × lpNet.
  assert.ok(Math.abs(positionNetPct(0, 4000, 20, 3) - withReserve - 0.4 * R * 20) < 1e-12);
  // A losing pool loses less on the share that never went in — the correction has the sign of lpNet.
  assert.ok(positionNetPct(0, 4000, -10, 3, R) > positionNetPct(0, 4000, -10, 3));
  // An entry with no ladder is priced with the minimum's reserve, never thrown on; nonsense is refused.
  assert.equal(idleReserveFractionFor("kamino", 1.0), reserveFractionFor(MIN_LADDER_ENTRY_HF));
  assert.equal(idleReserveFractionFor("kamino", Number.NaN), 0);
  assert.throws(() => positionNetPct(0, 4000, 20, 3, 1.5), RangeError);
  assert.throws(() => positionNetPct(0, 4000, 20, 3, -0.1), RangeError);
});

test("SY-3 (AUDIT-2026-11-22): the offered LTV at a registry floor between the cents is the chain's, never above it", async () => {
  const { offeredLtvBounds: bounds, maxOfferedLtvBps: maxBps, hfFloorFromWad: floorOf } = await import("../dist/index.js");
  // CollateralRegistry.maxOfferedLtvBps: floor(LT × WAD / floorWad), here with LT 7800 and venue LTV 7300
  const chain = (floorWad: bigint) => Number((7800n * 10n ** 18n) / floorWad);
  for (const wad of [1_254_000_000_000_000_000n, 1_250_090_000_000_000_000n, 1_305_000_000_000_000_000n, 1_250_000_000_000_000_000n, 1_550_079_900_000_000_000n]) {
    const offered = bounds(7800, 7300, floorOf(wad)).maxLtvBps;
    const onChain = Math.min(chain(wad), 7300);
    assert.ok(offered <= onChain, `floor ${wad}: offered ${offered} above the chain's ${onChain}`);
    assert.ok(onChain - offered <= 1, `floor ${wad}: offered ${offered}, the chain allows ${onChain}`);
  }
  assert.equal(bounds(7800, 7300, 1.254).maxLtvBps, 6220, "it was 6,240 — an open the registry refuses");
  assert.equal(maxBps(7800, 1.305), 5977, "and 5,954 the other way, under what the chain allows");
  assert.equal(floorOf(1_250_090_000_000_000_000n), 1.2501, "a floor rounds UP to four decimals");
  assert.equal(floorOf(1_250_000_000_000_000_000n), 1.25);
});
