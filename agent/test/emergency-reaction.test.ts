/**
 * MASTER-PLAN Next up 89, Stage 1 — the speed gate (founder, 2026-11-28: measure the keeper's emergency step before
 * any floor goes down).
 *
 * Replays every ZEC/USD round on Base (VERIFIED-BASE-FACTS Addendum 32, stored as a sample) for positions entered at
 * 1.25 and at 1.13 in the week before the 2026-11-10 crash, at every second of poll phase, with the keeper's real
 * default poll (`CONFIG_DEFAULTS.healthPollMs`, 30 s) and the shared ladder's emergency rung. The worst fall from the
 * emergency rung (1.05) to liquidation in the whole series took 149 s (rounds 6108→6111); every emergency close goes
 * out before liquidation, the worst with 114 s to spare. Base's ~2 s blocks fit inside that, so the gate is met by
 * today's keeper.
 *
 * Not modelled, and why: the venue's TWAP guard never refused on this series (ZEC never ran 500 ticks from its 300 s
 * average), and the founder kept it (2026-11-29); a dispatch that fails and retries (RT-20261126-1, a separate item);
 * BTC/ETH (Aave's cbBTC/WETH triggers), which were not measured. A 5 s poll near the bottom was built and dropped
 * (review of 3db39fe): the keeper's retry and escalation budgets count ticks, so a faster poll gives up on a failing
 * rung ~6× sooner, fleet-wide.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ladderFor } from "@zyo/shared";
import { CONFIG_DEFAULTS } from "../src/config.js";

// Run from test/ (tsx) or dist/test/ (the suite): walk up to the repository root.
const SAMPLE = "services/yield/samples/zec-usd-chainlink-base-rounds-2026-11-28.csv";
let root = dirname(fileURLToPath(import.meta.url));
while (!existsSync(join(root, SAMPLE)) && dirname(root) !== root) root = dirname(root);
const rows = readFileSync(join(root, SAMPLE), "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .map((l) => {
    const c = l.split(",");
    return { t: Number(c[3]), p: Number(BigInt(c[2]) / 10n ** 12n) / 1e6 };
  });

function priceAt(t: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  if (t < rows[0]!.t) return rows[0]!.p;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (rows[m]!.t <= t) lo = m;
    else hi = m - 1;
  }
  return rows[lo]!.p;
}

/** Worst seconds between the keeper's emergency send and the first reading under HF 1, over the crash week. */
function replay(entryHf: number, pollS: number): { worstSpareS: number; late: number; positions: number } {
  const emergency = ladderFor(entryHf).find((r) => r.id === "emergency")!.hf;
  const TICK_S = 3; // one tick's reads and simulation, generous for a handful of accounts
  const from = Date.UTC(2026, 10, 3) / 1000;
  const to = Date.UTC(2026, 10, 10, 16, 30) / 1000;
  let worstSpareS = Infinity;
  let late = 0;
  let positions = 0;
  for (let start = from; start < to; start += 60) {
    const p0 = priceAt(start);
    let liqT: number | null = null;
    for (const r of rows) {
      if (r.t <= start) continue;
      if (r.t > start + 10 * 86_400) break;
      if ((entryHf * r.p) / p0 < 1) {
        liqT = r.t;
        break;
      }
    }
    if (liqT === null) continue;
    for (let phase = 0; phase < pollS; phase += 1) {
      positions++;
      let t = liqT - 3_600 + phase; // the keeper has been polling for an hour by then
      let sent: number | null = null;
      while (t < liqT + 600) {
        if ((entryHf * priceAt(t)) / p0 < emergency) {
          sent = t + TICK_S;
          break;
        }
        t += TICK_S + pollS;
      }
      if (sent === null || sent >= liqT) late++;
      else worstSpareS = Math.min(worstSpareS, liqT - sent);
    }
  }
  return { worstSpareS, late, positions };
}

test("the speed gate: replaying the 2026-11-10 crash, today's 30 s keeper sends every emergency close before liquidation, the worst with 114 s to spare", () => {
  const pollS = CONFIG_DEFAULTS.healthPollMs / 1000;
  assert.equal(pollS, 30);
  for (const entry of [1.25, 1.13]) {
    const r = replay(entry, pollS);
    assert.ok(r.positions > 100_000, `entry ${entry}: ${r.positions} positions`);
    assert.equal(r.late, 0, `entry ${entry}: an emergency close went out after liquidation`);
    assert.equal(r.worstSpareS, 114, `entry ${entry}: worst seconds to spare`);
  }
});
