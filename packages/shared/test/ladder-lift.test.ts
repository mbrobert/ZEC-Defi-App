/**
 * MASTER-PLAN Next up 89, Stage 2 (founder, 2026-11-28: "lower toward Aave"; floor 1.13 for every lane).
 *
 * Today's rule lifts each milder rung to "the rung below + 0.01". Below an entry of about 1.20 that packs rungs inside
 * one hysteresis (a rung and its disarm crossed by one feed step), and below 1.13 there is no room for four rungs at
 * all. The new rule lifts each milder rung to "the rung below + the acting hysteresis", and 1.13 (1.05 + 4 × 0.02) is
 * the lowest entry with a ladder. Every ladder from 1.1806 up is unchanged.
 *
 * `legacyLadderBps` is today's rule copied here (the +100 lift, the 1.10 minimum), so the "unchanged above" claim is
 * checked against the old code, not against itself.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ENTRY_HF_FLOOR,
  HF_LADDER,
  LADDER_RUNG_FACTORS_PCT,
  EMERGENCY_HF_MIN_BPS,
  MAX_LADDER_ENTRY_HF_BPS,
  MIN_LADDER_ENTRY_HF,
  hysteresisBpsFor,
  entryHfAtLtvBps,
  ladderBpsFor,
  ladderFor,
  offeredLtvBounds,
} from "../dist/index.js";

const round100 = (x: number) => Math.floor((x + 5_000) / 10_000) * 100;
function legacyLadderBps(e: number): number[] {
  const acting = Math.min(e, MAX_LADDER_ENTRY_HF_BPS);
  const raw = LADDER_RUNG_FACTORS_PCT.map((k, i) => round100(1_000_000 + ((i === 0 ? e : acting) - 10_000) * k));
  const hf = new Array<number>(raw.length);
  hf[3] = Math.max(raw[3]!, EMERGENCY_HF_MIN_BPS);
  for (let i = 2; i >= 0; i--) hf[i] = Math.max(raw[i]!, hf[i + 1]! + 100);
  return hf;
}

test("the floor and the ladder minimum are 1.13; the floor's ladder is 1.12 / 1.09 / 1.07 / 1.05", () => {
  assert.equal(ENTRY_HF_FLOOR, 1.13);
  assert.equal(MIN_LADDER_ENTRY_HF, 1.13);
  assert.deepEqual(HF_LADDER.map((r) => [r.id, r.hf, r.disarmHf]), [
    ["warn", 1.12, 1.14],
    ["repay", 1.09, 1.11],
    ["derisk", 1.07, 1.09],
    ["emergency", 1.05, 1.07],
  ]);
  assert.throws(() => ladderBpsFor(11_299), /entryHfBps/);
  assert.throws(() => ladderFor(1.12), /entryHf/);
});

test("every entry from 1.13 to 5.00, by basis point: strictly decreasing, each gap at least the acting hysteresis, warn under the entry, emergency at least 1.05, no rung moving backwards as the entry rises", () => {
  let prev: readonly { hfBps: number }[] | null = null;
  for (let e = 11_300; e <= 50_000; e++) {
    const l = ladderBpsFor(e);
    const h = hysteresisBpsFor(Math.min(e, MAX_LADDER_ENTRY_HF_BPS));
    assert.ok(l[0]!.hfBps < e, `warn under the entry at ${e}`);
    assert.ok(l[3]!.hfBps >= EMERGENCY_HF_MIN_BPS, `emergency floor at ${e}`);
    for (let i = 0; i < 3; i++) assert.ok(l[i]!.hfBps - l[i + 1]!.hfBps >= h, `gap ${l[i]!.id}→${l[i + 1]!.id} ≥ ${h} at ${e}: ${l.map((r) => r.hfBps)}`);
    if (prev) for (let i = 0; i < 4; i++) assert.ok(l[i]!.hfBps >= prev[i]!.hfBps, `rung ${i} never moves backwards at ${e}`);
    prev = l;
  }
});

test("unchanged from today's rule at every entry from 1.1806 up; changed only between 1.13 and 1.1805, where today's ladder packs rungs inside one hysteresis", () => {
  let changed = 0;
  for (let e = 11_300; e <= 50_000; e++) {
    const now = ladderBpsFor(e).map((r) => r.hfBps);
    const old = legacyLadderBps(e);
    const same = now.every((v, i) => v === old[i]);
    if (e >= 11_806) assert.ok(same, `entry ${e}: ${now} vs today's ${old}`);
    if (!same) changed++;
  }
  assert.ok(changed > 0 && changed <= 506, `${changed} entries changed`);
  // The float twin agrees with the integer rule rung for rung at every 0.01 from the floor.
  for (let c = 113; c <= 500; c++) {
    const f = ladderFor(c / 100).map((r) => Math.round(r.hf * 10_000));
    assert.deepEqual(f, ladderBpsFor(c * 100).map((r) => r.hfBps), `entry ${c / 100}`);
  }
});

test("review of f2b6bb2: the slider's stop is never under the floor or the ladder minimum — every LT from 1 to 10,000 bps at the 1.13 floor (8475 / 7500 used to read 1.1299)", () => {
  for (let lt = 1; lt <= 10_000; lt++) {
    const b = offeredLtvBounds(lt, 10_000);
    if (b.maxLtvBps === 0) continue;
    assert.ok(b.minHf >= 1.13, `LT ${lt}: stop ${b.minHf} under the floor`);
    assert.ok(b.minHf >= MIN_LADDER_ENTRY_HF, `LT ${lt}: stop ${b.minHf} under the ladder minimum`);
  }
  assert.equal(offeredLtvBounds(8475, 8100).minHf, 1.13);
  assert.equal(offeredLtvBounds(7800, 7300).minHf, 1.1301, "cbBTC's stop is unchanged");
  assert.equal(entryHfAtLtvBps(7910, 7000), 1.13);
});

test("review of f2b6bb2: the float ladder agrees with the integer one at every bp from 1.13 to 50.00 (35.50's warn rung used to round 32.395 down)", () => {
  for (let e = 11_300; e <= 500_000; e++) {
    const f = ladderFor(e / 10_000);
    const b = ladderBpsFor(e);
    for (let i = 0; i < 4; i++) {
      if (Math.round(f[i]!.hf * 10_000) !== b[i]!.hfBps || Math.round(f[i]!.disarmHf * 10_000) !== b[i]!.disarmHfBps) {
        assert.fail(`entry ${e / 10_000}, rung ${i}: float ${f[i]!.hf}/${f[i]!.disarmHf}, bps ${b[i]!.hfBps}/${b[i]!.disarmHfBps}`);
      }
    }
  }
});
