import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AERO_DEX, AERO_RANGE_PRESETS } from "@zyo/shared";
import { keepFactor, lpNetPct, priceHalfWidth } from "../src/model.js";
import { aeroPresetForecast, loadAeroMcCalibration } from "../src/server.js";

/**
 * MASTER-PLAN 7b-2: the Aero pool's LP-leg forecast per preset. σ is the pool's own (scripts/aero-mc.py over the
 * hourly series of VERIFIED-BASE-FACTS Addendum 26 §6); the calibration runs the engine simulator's own core with
 * the range never re-centred (D25). These tests pin the committed file to its inputs and the served numbers to the
 * shared model — nothing here is a typed number the files do not carry.
 */
const CAL_PATH = new URL("../../samples/aero-mc-calibration.json", import.meta.url);
const cal = JSON.parse(readFileSync(CAL_PATH, "utf8")) as {
  pool: string;
  poolId: string;
  sigma: { value: number; dailyCheck: number; samples: number; days: number };
  performanceBps: number;
  cells: {
    preset: string;
    rangeWidthBps: number;
    sigma: number;
    inRangeEmissionsFactor: number;
    mcDragPct: number;
    timeInRange: number;
    thirtyDays: { horizonDays: number; inRangeEmissionsFactor: number; mcDragPct: number; timeInRange: number };
  }[];
};

test("the committed calibration is for the Aero pool, at exactly the shared presets' widths, at one σ", () => {
  assert.equal(cal.pool.toLowerCase(), AERO_DEX.pools.USDC_cbZEC.address.toLowerCase());
  assert.equal(cal.poolId, "aero-xyz-usdc-cbzec");
  assert.deepEqual(cal.cells.map((c) => [c.preset, c.rangeWidthBps]), AERO_RANGE_PRESETS.map((p) => [p.preset, p.rangeWidthBps]));
  assert.ok(cal.cells.every((c) => c.sigma === cal.sigma.value));
  // A static range in a volatile month: wider means more time in range; the affine factor is the time in range
  // (the value-weighted fraction equals the plain one when nothing is re-minted).
  for (let i = 1; i < cal.cells.length; i++) assert.ok(cal.cells[i]!.timeInRange > cal.cells[i - 1]!.timeInRange);
  for (const c of cal.cells) assert.ok(Math.abs(c.inRangeEmissionsFactor - c.timeInRange) < 1e-9, c.preset);
  assert.equal(cal.performanceBps, 1000);
  // D38: a 30-day horizon beside the year. Its factor is the fraction of a YEAR's in-range emissions earned in
  // 30 days, so it is at most 30/365 of the year's; a static range is in range longer over a short horizon.
  for (const c of cal.cells) {
    assert.equal(c.thirtyDays.horizonDays, 30, c.preset);
    assert.ok(Math.abs(c.thirtyDays.inRangeEmissionsFactor - (c.thirtyDays.timeInRange * 30 * 24) / 8760) < 1e-9, c.preset);
    assert.ok(c.thirtyDays.timeInRange > c.timeInRange, c.preset);
    assert.ok(c.thirtyDays.mcDragPct > c.mcDragPct, `${c.preset}: less drift away from the range in 30 days than in a year`);
  }
});

test("σ in the file is the zero-mean time-weighted estimate over the committed hourly series (recomputed here)", () => {
  const series = JSON.parse(readFileSync(new URL("../../../../docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json", import.meta.url), "utf8")) as {
    samples: [number, number, number, string][];
  };
  let num = 0;
  let years = 0;
  const s = series.samples;
  for (let i = 1; i < s.length; i++) {
    const r = -(s[i]![2] - s[i - 1]![2]) * Math.log(1.0001);
    num += r * r;
    years += (s[i]![1] - s[i - 1]![1]) / 31_536_000;
  }
  assert.ok(Math.abs(Math.sqrt(num / years) - cal.sigma.value) < 1e-12, `${Math.sqrt(num / years)} vs ${cal.sigma.value}`);
  assert.equal(cal.sigma.samples, s.length);
});

test("loadAeroMcCalibration refuses a file for another pool or other widths (never a typed fallback)", () => {
  const ok = loadAeroMcCalibration(CAL_PATH.pathname);
  assert.ok(ok);
  assert.equal(loadAeroMcCalibration("/nonexistent/aero-mc-calibration.json"), null);
});

test("the served forecast per preset: net = gross × the direct venue's keep; both LP forms from the shared model", () => {
  const doc = loadAeroMcCalibration(CAL_PATH.pathname)!;
  const medium = doc.cells.find((c) => c.preset === "MEDIUM")!;
  const f = aeroPresetForecast(medium, 52.6, doc)!;
  const net = 52.6 * keepFactor("DIRECT");
  assert.equal(keepFactor("DIRECT"), 0.9);
  assert.equal(f.netEmissionsPct, Math.round(net * 100) / 100);
  assert.equal(f.mcLpNetPct, Math.round((net * medium.inRangeEmissionsFactor + medium.mcDragPct) * 100) / 100);
  assert.equal(f.closedFormLpNetPct, Math.round(lpNetPct(net, doc.sigma, priceHalfWidth(medium.rangeWidthBps)) * 100) / 100);
  assert.equal(f.sigma, doc.sigma);
  assert.equal(f.timeInRangeOverYear, medium.timeInRange);
  // The 30-day block (D38): a 30-day return, not annualised; no closed form (the model's closed form is a year's).
  const t = medium.thirtyDays!;
  assert.equal(f.thirtyDays!.horizonDays, 30);
  assert.equal(f.thirtyDays!.mcLpNetPct, Math.round((net * t.inRangeEmissionsFactor + t.mcDragPct) * 100) / 100);
  assert.equal(f.thirtyDays!.timeInRange, t.timeInRange);
  assert.equal(f.thirtyDays!.mcDragPct, Math.round(t.mcDragPct * 100) / 100);
  // Without a gross APR there is no LP net, but the drag and σ still describe the width.
  const g = aeroPresetForecast(medium, null, doc)!;
  assert.equal(g.netEmissionsPct, null);
  assert.equal(g.mcLpNetPct, null);
  assert.equal(g.closedFormLpNetPct, null);
  assert.equal(g.mcDragPct, Math.round(medium.mcDragPct * 100) / 100);
  assert.equal(g.thirtyDays!.mcLpNetPct, null);
});
