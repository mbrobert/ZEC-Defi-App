/**
 * RT-20261128-9 (Low) — a pending or completed cbZEC venue change stops every cbZEC holder's keeper re-grant.
 *
 * `cbZecGrantPriceUsd` (web/lib/execute.ts) prices the keeper's cbZEC budget line through
 * `readCbZecLane(..., account: null)` and returns an Error unless the lane is "open". The lane is shut, correctly
 * for NEW loans, while the registry holds a pending cbZEC venue (`pendingVenue(cbZEC).venue` non-zero) or once
 * `venueOf(cbZEC)` is no longer the pinned venue. But an EXISTING holder's position still sits on the pinned venue
 * and still needs its keeper grant renewed; for the whole timelock (or until the site's pins catch up) the
 * dashboard cannot size the grant and throws for cbZEC, so the position runs unprotected once the grant lapses.
 * The registry owner (or a lying RPC that only has to answer `pendingVenue`) can trigger this.
 *
 * What this proves: with a pending venue, or a moved venue, and every other answer the deploy's, the grant price is
 * still a number (re-granting an existing position is not an open). Control: the same chains still keep the lane
 * shut for opens, and the honest chain prices the grant.
 *
 * Passing = the attack fails (the re-grant is still priced). Fails on today's code: an Error comes back.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ATK, PINS, REGISTRY, ZERO, chain } from "./support/cbzecChain";
import { readCbZecLane } from "../lib/cbzec";
import { cbZecGrantPriceUsd } from "../lib/execute";

const PENDING = { "registry.pendingVenue": { venue: ATK, priceFeed: ZERO, eta: 1n } };
const MOVED = { "registry.venueOf": ATK };

test("control: the honest chain prices a cbZEC re-grant", async () => {
  const p = await cbZecGrantPriceUsd(chain().client, { registry: REGISTRY, pins: PINS, zecUsd: 745.73894 });
  assert.ok(typeof p === "number" && p > 0, String(p));
});

test("control: a pending or moved cbZEC venue still keeps the lane shut for new loans", async () => {
  for (const over of [PENDING, MOVED]) {
    const l = await readCbZecLane(chain(over).client, { registry: REGISTRY, pins: PINS, account: null });
    assert.equal(l.status, "shut", JSON.stringify(Object.keys(over)));
  }
});

test("RT-20261128-9: a cbZEC venue change pending in the registry does not stop an existing holder's keeper re-grant", async () => {
  const p = await cbZecGrantPriceUsd(chain(PENDING).client, { registry: REGISTRY, pins: PINS, zecUsd: 745.73894 });
  assert.ok(typeof p === "number" && p > 0, `the re-grant is refused while a venue change waits: ${p instanceof Error ? p.message : String(p)}`);
});

test("RT-20261128-9: a cbZEC venue that moved in the registry does not stop an existing holder's keeper re-grant", async () => {
  const p = await cbZecGrantPriceUsd(chain(MOVED).client, { registry: REGISTRY, pins: PINS, zecUsd: 745.73894 });
  assert.ok(typeof p === "number" && p > 0, `the re-grant is refused after the venue moved: ${p instanceof Error ? p.message : String(p)}`);
});
