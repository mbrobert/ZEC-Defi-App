import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_VIEW_AGE_MS, MAX_VIEW_FUTURE_SKEW_MS, canSignWithMarketSource, canSignWithView } from "../lib/solana/sign-gate";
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
