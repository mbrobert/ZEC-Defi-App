import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PRICE_DISAGREEMENT_BPS, MAX_VIEW_AGE_MS, MAX_VIEW_FUTURE_SKEW_MS, SOLANA_PRICE_MISMATCH_WORDS, SOLANA_STALE_VIEW_WORDS, canSignWithMarketSource, canSignWithView, priceCrossCheckProblem } from "../lib/solana/sign-gate";
import { SCOPE_PRICES_LEN, decodeScopePrice } from "../lib/solana/reads";
import { demoSolanaBorrow, normalizeSolanaBorrow, unavailableSolanaBorrow } from "../lib/solana/yield";

const NOW = Date.parse("2026-11-22T12:00:00Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const liveView = (sampledAt: unknown) => ({ ...normalizeSolanaBorrow({ stale: false }, "live"), sampledAt: sampledAt as string | null });

test("live session: the demo snapshot (the hook's fallback) can never lead to a signature, though it says stale:false and allowed:true", () => {
  const d = demoSolanaBorrow();
  assert.equal(d.stale, false);
  assert.equal(d.allowed, true);
  assert.equal(canSignWithView(d, "live", NOW), false);
});

test("live session: unavailable and stale live views are blocked; a fresh live view passes", () => {
  assert.equal(canSignWithView(unavailableSolanaBorrow("kamino_unavailable"), "live", NOW), false);
  assert.equal(canSignWithView(normalizeSolanaBorrow({ stale: true, sampledAt: iso(0) }, "live"), "live", NOW), false);
  assert.equal(canSignWithView(normalizeSolanaBorrow({ stale: false, sampledAt: iso(0) }, "live"), "live", NOW), true);
});

test("demo session: unchanged, never blocked here", () => {
  assert.equal(canSignWithView(demoSolanaBorrow(), "demo", NOW), true);
});

test("Base market: a snapshot cannot size a live signature", () => {
  assert.equal(canSignWithMarketSource("snapshot", "live"), false);
  assert.equal(canSignWithMarketSource("live", "live"), true);
  assert.equal(canSignWithMarketSource("snapshot", "demo"), true);
});

test("live session: a fresh view passes at the edges of the age and skew bounds", () => {
  assert.equal(canSignWithView(liveView(iso(0)), "live", NOW), true);
  assert.equal(canSignWithView(liveView(iso(-MAX_VIEW_AGE_MS)), "live", NOW), true);
  assert.equal(canSignWithView(liveView(iso(MAX_VIEW_FUTURE_SKEW_MS)), "live", NOW), true);
});

test("attack: a service that says stale:false on a read older than the bound → refused on the view's own timestamp", () => {
  assert.equal(canSignWithView(liveView(iso(-MAX_VIEW_AGE_MS - 1)), "live", NOW), false);
  assert.equal(canSignWithView(liveView("2020-01-01T00:00:00Z"), "live", NOW), false);
});

test("attack: a missing, empty or unparseable timestamp → refused", () => {
  for (const t of [null, undefined, "", "   ", "yesterday", "NaN", 12345]) assert.equal(canSignWithView(liveView(t), "live", NOW), false, String(t));
});

test("attack: a timestamp in the future beyond the skew → refused", () => {
  assert.equal(canSignWithView(liveView(iso(MAX_VIEW_FUTURE_SKEW_MS + 1)), "live", NOW), false);
  assert.equal(canSignWithView(liveView(iso(86_400_000)), "live", NOW), false);
});

test("attack: a non-finite `now` → refused", () => {
  assert.equal(canSignWithView(liveView(iso(0)), "live", NaN), false);
});

test("demo session: an old or missing timestamp never blocks", () => {
  assert.equal(canSignWithView(liveView(null), "demo", NOW), true);
  assert.equal(canSignWithView(liveView("2020-01-01T00:00:00Z"), "demo", NOW), true);
});

// ── the price cross-check (AUDIT-2026-11-22, web pass: the loan was sized from the service's price alone) ──

const chainAt = (priceUsd: number, ageS = 30) => ({ priceUsd, unixTimestamp: Math.floor(NOW / 1000) - ageS });

test("attack: the rates service inflates the ZEC price so a larger loan looks healthy → refused when Scope's own price is more than 500 bps away", () => {
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 960, chain: chainAt(800), now: NOW }), SOLANA_PRICE_MISMATCH_WORDS);
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 640, chain: chainAt(800), now: NOW }), SOLANA_PRICE_MISMATCH_WORDS);
  // 5.01 % is out, 4.99 % is in
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 840.08, chain: chainAt(800), now: NOW }), SOLANA_PRICE_MISMATCH_WORDS);
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 839.9, chain: chainAt(800), now: NOW }), null);
});

test("the two sources agreeing lets the wizard continue; a demo session is never blocked", () => {
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 801.2, chain: chainAt(800), now: NOW }), null);
  assert.equal(priceCrossCheckProblem({ sessionMode: "demo", servicePriceUsd: 5, chain: null, now: NOW }), null);
  assert.equal(MAX_PRICE_DISAGREEMENT_BPS, 500);
});

test("attack: make the chain read fail or go stale so there is nothing to compare against → no second opinion, no signature", () => {
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 800, chain: null, now: NOW }), SOLANA_PRICE_MISMATCH_WORDS);
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 800, chain: chainAt(800, 601), now: NOW }), SOLANA_PRICE_MISMATCH_WORDS);
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 800, chain: chainAt(800, -120), now: NOW }), SOLANA_PRICE_MISMATCH_WORDS);
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: 800, chain: { priceUsd: 0, unixTimestamp: Math.floor(NOW / 1000) }, now: NOW }), SOLANA_PRICE_MISMATCH_WORDS);
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: null, chain: chainAt(800), now: NOW }), SOLANA_STALE_VIEW_WORDS);
  assert.equal(priceCrossCheckProblem({ sessionMode: "live", servicePriceUsd: Number.NaN, chain: chainAt(800), now: NOW }), SOLANA_STALE_VIEW_WORDS);
});

test("decodeScopePrice reads the entry the keeper reads, and refuses anything that is not Scope's price table", () => {
  const b = new Uint8Array(SCOPE_PRICES_LEN);
  const dv = new DataView(b.buffer);
  const o = 40 + 430 * 56;
  dv.setBigUint64(o, 76_190_000_000n, true); // 761.90 with 8 decimals
  dv.setBigUint64(o + 8, 8n, true);
  dv.setBigUint64(o + 24, 1_795_348_800n, true);
  assert.deepEqual(decodeScopePrice(b, 430), { priceUsd: 761.9, unixTimestamp: 1_795_348_800 });
  assert.equal(decodeScopePrice(b, 431), null, "an empty entry is not a price");
  assert.equal(decodeScopePrice(new Uint8Array(100), 430), null, "wrong length");
  assert.equal(decodeScopePrice(null, 430), null);
  assert.equal(decodeScopePrice(b, -1), null);
  dv.setBigUint64(o + 8, 40n, true);
  assert.equal(decodeScopePrice(b, 430), null, "an exponent no price has");
});
