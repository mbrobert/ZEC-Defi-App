#!/usr/bin/env node
/**
 * Time in range for the Aero USDC/cbZEC pool's range presets (D24), read from the pool's own price history.
 *
 *   node services/yield/scripts/aero-time-in-range.mjs            # print
 *   node services/yield/scripts/aero-time-in-range.mjs --write    # also write the sample file
 *
 * Input: docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json — 874 `slot0()` reads about one hour of
 * chain time apart (VERIFIED-BASE-FACTS Addendum 26 §6). Output: services/yield/samples/aero-time-in-range.json.
 *
 * Two ranges are measured for every width:
 *   - "symmetric": |tick − tick₀| ≤ ln(1 + w) ÷ ln(1.0001), the method of Addendum 26 §6. Its ±10 % row is the
 *     check that this script reads the series the same way (`--check` fails if it does not).
 *   - "venue": the range `SlipstreamLpVenue._centredTicks` opens for a total span of `bps` ticks around tick₀ —
 *     lower = floor(tick₀ − ⌊bps/2⌋, 200), upper = ceil(tick₀ + (bps − ⌊bps/2⌋), 200) — in range while
 *     lower ≤ tick < upper. This is the one the product serves: it is what an open at that preset holds.
 *
 * For each sample as a start with a full horizon after it, the share of the horizon the price sat inside,
 * each sample's state held until the next sample's timestamp ("mean"); "never left" is the share of starts
 * inside at every sample of the horizon. Hourly samples miss moves inside an hour, so "never left" is an
 * upper bound. A reading of one month, not a forecast (D4).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SERIES = join(ROOT, "docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json");
const OUT = join(ROOT, "services/yield/samples/aero-time-in-range.json");
const SPACING = 200;
const LN_TICK = Math.log(1.0001);
const DAY = 86_400;

/** Total tick spans to measure: the four Aero presets (packages/shared width.ts AERO_RANGE_PRESETS). */
const shared = await import(join(ROOT, "packages/shared/dist/index.js"));
const PRESETS = shared.AERO_RANGE_PRESETS.map((p) => ({ preset: p.preset, bps: p.rangeWidthBps }));

const floorTo = (t, s) => Math.floor(t / s) * s;
const ceilTo = (t, s) => Math.ceil(t / s) * s;

export function venueRange(tick0, bps) {
  const half = Math.floor(bps / 2);
  let lower = floorTo(tick0 - half, SPACING);
  let upper = ceilTo(tick0 + (bps - half), SPACING);
  if (upper <= lower) upper = lower + SPACING;
  return { lower, upper };
}

/** [{ ts, tick }] → { starts, meanPct, medianPct, worstPct, neverLeftPct } over `horizon` seconds. */
export function measure(samples, horizon, inside) {
  const last = samples[samples.length - 1].ts;
  const shares = [];
  let never = 0;
  for (let i = 0; i < samples.length; i++) {
    const t0 = samples[i].ts;
    const end = t0 + horizon;
    if (last < end) break;
    let inTime = 0;
    let stayed = true;
    for (let j = i; j < samples.length && samples[j].ts < end; j++) {
      const next = Math.min(samples[j + 1]?.ts ?? end, end);
      const ok = inside(samples[i].tick, samples[j].tick);
      if (ok) inTime += next - samples[j].ts;
      else stayed = false;
    }
    shares.push(inTime / horizon);
    if (stayed) never++;
  }
  const sorted = [...shares].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const pct = (x) => Math.round(x * 1000) / 10;
  return {
    starts: shares.length,
    meanPct: pct(shares.reduce((s, x) => s + x, 0) / shares.length),
    medianPct: pct(median),
    worstPct: pct(sorted[0]),
    neverLeftPct: pct(never / shares.length),
  };
}

const raw = JSON.parse(readFileSync(SERIES, "utf8"));
const samples = raw.samples.map(([block, ts, tick]) => ({ block, ts, tick }));

const symmetric = (halfPct) => {
  const lim = Math.log(1 + halfPct / 100) / LN_TICK;
  return (t0, t) => Math.abs(t - t0) <= lim;
};
const venue = (bps) => (t0, t) => {
  const { lower, upper } = venueRange(t0, bps);
  return lower <= t && t < upper;
};

// The check against Addendum 26 §6's ±10 % row: 1 day 95.2 / 79.6, 7 days 69.6 / 80.5 / 1.2 / 3.0.
const check = {
  day: measure(samples, DAY, symmetric(10)),
  week: measure(samples, 7 * DAY, symmetric(10)),
};
const want = { day: [850, 95.2, 79.6], week: [706, 69.6, 80.5, 1.2, 3.0] };
const got = {
  day: [check.day.starts, check.day.meanPct, check.day.neverLeftPct],
  week: [check.week.starts, check.week.meanPct, check.week.medianPct, check.week.worstPct, check.week.neverLeftPct],
};
const agrees = JSON.stringify(got) === JSON.stringify(want);
if (!agrees) {
  console.error(`the ±10 % symmetric row does not reproduce Addendum 26 §6: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  if (process.argv.includes("--check") || process.argv.includes("--write")) process.exit(1);
}

const presets = PRESETS.map(({ preset, bps }) => ({
  preset,
  rangeWidthBps: bps,
  oneDay: measure(samples, DAY, venue(bps)),
  sevenDays: measure(samples, 7 * DAY, venue(bps)),
}));

const first = samples[0];
const lastS = samples[samples.length - 1];
const out = {
  pool: raw.pool,
  series: "docs/research/aero-usdc-cbzec-pool-hourly-2026-11-26.json",
  window: {
    fromBlock: first.block,
    toBlock: lastS.block,
    from: new Date(first.ts * 1000).toISOString(),
    to: new Date(lastS.ts * 1000).toISOString(),
    days: Math.round(((lastS.ts - first.ts) / DAY) * 100) / 100,
    samples: samples.length,
  },
  method:
    "the range SlipstreamLpVenue._centredTicks opens around each sample's tick (bounds snapped outward to the pool's 200-tick spacing), in range while lower <= tick < upper; mean = share of the horizon inside, each sample held until the next; neverLeft = share of starts inside at every hourly sample (an upper bound). A reading of one month, not a forecast (D4).",
  methodCheck: { addendum26Row: "±10 % symmetric", agrees },
  presets,
};

console.log(JSON.stringify(out, null, 2));
if (process.argv.includes("--write")) {
  writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
  console.error(`wrote ${OUT}`);
}
