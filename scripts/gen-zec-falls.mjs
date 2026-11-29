#!/usr/bin/env node
/**
 * gen-zec-falls — how often ZEC fell by each size within 24 hours, from the stored Chainlink ZEC/USD rounds on Base
 * (VERIFIED-BASE-FACTS Addendum 32). Writes web/lib/zec-falls-24h.json for the wizard's low-HF acknowledgment
 * (MASTER-PLAN Next up 89, Stage 3): the sentence quotes these shares, never a typed number.
 *
 *   node scripts/gen-zec-falls.mjs [--check]
 *
 * A window starts every 60 s across the sample (each must end inside it); the price is held between rounds (the feed
 * is a step function); the fall is 1 − (lowest reading in the window ÷ reading at the start). For each fall size the
 * share is the fraction of windows whose fall reached it. --check exits 1 when the committed file differs.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLE = "services/yield/samples/zec-usd-chainlink-base-rounds-2026-11-28.csv";
const OUT = "web/lib/zec-falls-24h.json";
const WINDOW_S = 86_400;
const STEP_S = 60;

const rows = readFileSync(join(root, SAMPLE), "utf8").trim().split("\n").slice(1).map((l) => {
  const c = l.split(",");
  return { round: Number(c[0]), t: Number(c[3]), p: Number(BigInt(c[2]) / 10n ** 12n) / 1e6 };
});
const t0 = rows[0].t;
const t1 = rows[rows.length - 1].t;
// The worst fall from each start: a forward scan with a monotone deque of minima over the next WINDOW_S.
const falls = [];
let j = 0; // first round strictly after the window start
let k = 0; // the round in force at the start
for (let start = t0; start + WINDOW_S <= t1; start += STEP_S) {
  while (k + 1 < rows.length && rows[k + 1].t <= start) k++;
  const p0 = rows[k].p;
  if (j <= k) j = k + 1;
  let lo = p0;
  for (let i = j; i < rows.length && rows[i].t <= start + WINDOW_S; i++) if (rows[i].p < lo) lo = rows[i].p;
  falls.push(1 - lo / p0);
}
const n = falls.length;
const sorted = Float64Array.from(falls).sort();
const rowsOut = [];
for (let tenths = 5; tenths <= 300; tenths += 5) {
  const d = tenths / 1000; // 0.5 %, 1.0 %, … 30 %
  // windows whose fall reached d: n − (first index with fall ≥ d)
  let lo = 0, hi = n;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < d - 1e-12) lo = m + 1; else hi = m; }
  rowsOut.push({ fallPct: tenths / 10, sharePct: Math.round(((n - lo) / n) * 10_000) / 100 });
}
const out = {
  source: "Chainlink ZEC/USD on Base (proxy 0x69e5BC4988a9AF30Ec827C5609c0D41028446ec0), VERIFIED-BASE-FACTS Addendum 32",
  sample: SAMPLE,
  from: new Date(t0 * 1000).toISOString(),
  to: new Date(t1 * 1000).toISOString(),
  rounds: rows.length,
  windowHours: WINDOW_S / 3600,
  startEverySeconds: STEP_S,
  windows: n,
  note: "One period, not a forecast: the share of 24-hour windows in which ZEC fell at least this much from the window's start.",
  rows: rowsOut,
};
const text = JSON.stringify(out, null, 2) + "\n";
if (process.argv.includes("--check")) {
  const now = readFileSync(join(root, OUT), "utf8");
  if (now !== text) { console.error(`${OUT} is stale — run node scripts/gen-zec-falls.mjs`); process.exit(1); }
  console.log(`${OUT} matches ${SAMPLE}`);
} else {
  writeFileSync(join(root, OUT), text);
  console.log(`wrote ${OUT}: ${n} windows, ${rowsOut.length} rows`);
}
