/**
 * RT-20261203-13 (Low) — the dashboard showed "Borrowed $0 · no debt" over a live loan when one RPC row dropped.
 *
 * `readVenueHealth` sums `v.debtUsdc ?? 0`, and `readAccount` decided "dust" with `venues.venues.every(...)`, which is
 * vacuously true for the empty list a dropped registry row produces. `debtSumUnproven` flagged only `unknown` kinds, so
 * an ordinary venue whose `debt()` row failed read as zero. The display already has an "unreadable" path for an
 * unproven sum; this pins the rule that a dropped row is not zero debt: it makes the debt display unreadable, and
 * `otherBooksFor` (/new's lower-loan sentence) is unreadable too rather than silently empty.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { debtIsDustOnVenues, debtSumUnproven, type VenueHealth, type VenueHealthRead } from "../lib/reads";
import { otherBooksFor } from "../lib/wizard";

const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const VENUE = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a" as const;

const venue = (over: Partial<VenueHealthRead> = {}): VenueHealthRead => ({
  venue: VENUE,
  kind: "other",
  assets: ["cbBTC"],
  current: true,
  currentFor: ["cbBTC"],
  healthFactor: 1.7,
  debtUsdc: 500,
  debtIsDust: false,
  collateral: [],
  readable: true,
  priceDisagreement: null,
  sameBookAs: null,
  ...over,
});
const health = (venues: VenueHealthRead[], unreadableReason: string | null = null): VenueHealth => ({
  registry: REGISTRY,
  venues,
  healthFactor: unreadableReason === null ? 1.7 : null,
  otherDebtUsdc: venues.reduce((a, v) => a + (v.debtUsdc ?? 0), 0),
  unreadableReason,
});

test("RT-20261203-13: a dropped debt row on an ordinary venue makes the debt sum unreadable, not zero", () => {
  const why = debtSumUnproven(health([venue({ debtUsdc: null, debtIsDust: false, readable: false })], "venue 0x7a7a…7a7a did not answer"));
  assert.ok(why, "the debt display must be unreadable");
  assert.match(why, /did not answer what it owes/);
});

test("RT-20261203-13: a dropped registry row (no venues at all) makes the debt sum unreadable, not zero", () => {
  const why = debtSumUnproven(health([], "registry unreadable for cbBTC"));
  assert.ok(why, "an empty list from a failed registry read is not 'no debt'");
  assert.match(why, /registry unreadable for cbBTC/);
});

test("RT-20261203-13: a venue whose debt READ is proven is still summed (control)", () => {
  assert.equal(debtSumUnproven(health([venue()])), null);
  assert.equal(debtSumUnproven(health([venue({ debtUsdc: 0, debtIsDust: true })])), null, "a proven dust row is no book");
});

test("RT-20261203-13: every([]) on a failed venue read is not proof of no debt", () => {
  assert.equal(debtIsDustOnVenues(true, health([], "registry unreadable for cbBTC")), false);
  assert.equal(debtIsDustOnVenues(true, health([venue({ debtUsdc: null, debtIsDust: false, readable: false })], "venue did not answer")), false);
  assert.equal(debtIsDustOnVenues(true, health([])), true, "a proven empty registry list stays no debt");
  assert.equal(debtIsDustOnVenues(true, health([venue({ debtUsdc: 0, debtIsDust: true })])), true);
  assert.equal(debtIsDustOnVenues(false, health([])), false);
});

test("RT-20261203-13: /new's other-books read is unreadable when the venue list could not be read, not 'no other loan'", () => {
  assert.deepEqual(otherBooksFor(health([], "registry unreadable for cbBTC"), "cbBTC"), { worstHf: Number.NaN, assets: [], unreadable: true });
  assert.equal(otherBooksFor(health([]), "cbBTC"), null, "a proven empty list has no other book");
});
