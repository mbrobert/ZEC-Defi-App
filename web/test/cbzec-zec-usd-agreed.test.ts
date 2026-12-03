// RT-20261128-18, review of d2ed604: the cbZEC keeper line's floor (ZEC/USD less 3 %) was built from Chainlink ZEC/USD
// read through the same RPC that answers the Morpho oracle and the pool's slot0 — the row's attacker. A lying RPC
// answering latestRoundData = 1e-8 USD (fresh updatedAt) moved the floor with the price and the line stayed unbounded.
// The floor now takes ZEC/USD only when a second source outside the read RPC (the yield service's ZEC price, the
// same second opinion the Solana sign gate uses) agrees within MAX_PRICE_DISAGREEMENT_BPS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BASE_TOKENS } from "@zyo/shared";
import { agreedZecUsd, grantCapPrices, grantPoolTokenPricing, grantTokenLimits } from "../lib/execute";
import { DEMO_MARKET } from "../lib/demo";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const view = (zecPriceUsd: number | null, o: { source?: "live" | "demo" | "unavailable"; stale?: boolean; ageMs?: number } = {}) => ({
  source: o.source ?? "live",
  stale: o.stale ?? false,
  sampledAt: new Date(NOW - (o.ageMs ?? 30_000)).toISOString(),
  zecPriceUsd,
});

test("agreedZecUsd: Chainlink ZEC/USD is kept only when the yield service's live, fresh price agrees within 5 %", () => {
  assert.equal(agreedZecUsd({ chainlinkUsd: 745.7, service: view(750), now: NOW }), 745.7, "agree: Chainlink's answer");
  assert.equal(agreedZecUsd({ chainlinkUsd: 1e-8, service: view(750), now: NOW }), null, "a lying RPC's ZEC/USD");
  assert.equal(agreedZecUsd({ chainlinkUsd: 745.7, service: view(820), now: NOW }), null, "more than 5 % apart");
  assert.equal(agreedZecUsd({ chainlinkUsd: null, service: view(750), now: NOW }), null, "ZEC/USD unread");
  assert.equal(agreedZecUsd({ chainlinkUsd: 745.7, service: null, now: NOW }), null, "the service unread");
  assert.equal(agreedZecUsd({ chainlinkUsd: 745.7, service: view(null), now: NOW }), null, "the service has no price");
  assert.equal(agreedZecUsd({ chainlinkUsd: 745.7, service: view(750, { stale: true }), now: NOW }), null, "flagged stale");
  assert.equal(agreedZecUsd({ chainlinkUsd: 745.7, service: view(750, { source: "demo" }), now: NOW }), null, "the bundled snapshot");
  assert.equal(agreedZecUsd({ chainlinkUsd: 745.7, service: view(750, { ageMs: 3_600_000 }), now: NOW }), null, "an hour old");
});

test("RT-20261128-18: a lying RPC's ZEC/USD (no second source agreeing) floors nothing — the cbZEC pool line is refused", () => {
  const lying = { ...DEMO_MARKET, zecUsd: 1e-8, zecUsdAgreed: null };
  const [t] = grantPoolTokenPricing(["cbZEC"], lying, { cbZEC: 1e-12 });
  assert.ok(Number.isNaN(t.priceUsd), `priced at ${t.priceUsd}`);
  const cbbtc = { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC" as const, decimals: 8, priceUsd: 80_000 };
  assert.throws(() => grantTokenLimits(1_000, cbbtc, [t]), /no USD price for cbZEC/);
  assert.equal("cbZEC" in grantCapPrices({ implied: { cbZEC: 1e-12 }, market: lying }), false, "no cap from the lying reads");
});

test("RT-20261128-18: an agreed ZEC/USD floors the pool line and the cap as before", () => {
  const m = { ...DEMO_MARKET, zecUsd: 745.7, zecUsdAgreed: 745.7 };
  const [t] = grantPoolTokenPricing(["cbZEC"], m, { cbZEC: 0.5 });
  assert.ok(Math.abs(t.priceUsd - 745.7 * 0.97) < 1e-9, String(t.priceUsd));
  assert.ok(Math.abs((grantCapPrices({ implied: {}, market: m }).cbZEC ?? 0) - 745.7 * 0.97) < 1e-9);
});

test("RT-20261128-18: the dashboard and /new size cbZEC's line from the agreed price; useMarket builds it from the yield service", () => {
  for (const page of ["app/dashboard/page.tsx", "app/new/page.tsx"]) {
    const src = readFileSync(new URL(`../${page}`, import.meta.url), "utf8");
    assert.match(src, /cbZecGrantPriceUsd\([^;]*zecUsd: market\.zecUsdAgreed \?\? null/, page);
    assert.doesNotMatch(src, /zecUsd: market\.zecUsd \?\? null/, page);
  }
  const hooks = readFileSync(new URL("../lib/hooks.ts", import.meta.url), "utf8");
  assert.match(hooks, /zecUsdAgreed: agreedZecUsd\(/);
  assert.match(hooks, /fetchSolanaBorrow\(ENV\.yieldUrl/);
});
