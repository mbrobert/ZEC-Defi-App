import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { parseDeploymentPins } from "../lib/env";
import { pinsFor } from "../lib/reads";
import { DEMO_DEPLOYMENT } from "../lib/plan";

/**
 * RT-20261124-8: the addresses the web signs over are pinned in the build's env (NEXT_PUBLIC_OILSKIN_*,
 * filled from docs/DEPLOYMENTS.md), never taken from the read RPC. These pin the parser and the lookup
 * readDeployment uses by default.
 */

const REG = "0x5555555555555555555555555555555555555555"; // digits only: equal to its checksum
const LP = "0x6666666666666666666666666666666666666666";
const SWAP = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DIRECT = "0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d";
const FACTORY = "0x1212121212121212121212121212121212121212";
const ROUTER = "0x3434343434343434343434343434343434343434";

const raw = (over: Partial<Record<"registry" | "lpVenue" | "swapAdapter" | "lpVenueDirect", string>> = {}) => ({
  registry: REG,
  lpVenue: LP,
  swapAdapter: SWAP,
  lpVenueDirect: "none",
  ...over,
});

test("parseDeploymentPins: three addresses and a direct venue that is an address or exactly none", () => {
  const want = { registry: getAddress(REG), lpVenue: getAddress(LP), swapAdapter: getAddress(SWAP), lpVenueDirect: null };
  assert.deepEqual(parseDeploymentPins(raw()), want);
  assert.deepEqual(parseDeploymentPins(raw({ lpVenueDirect: " NONE " })), want);
  assert.deepEqual(parseDeploymentPins(raw({ lpVenueDirect: DIRECT })), { ...want, lpVenueDirect: getAddress(DIRECT) });
  assert.deepEqual(parseDeploymentPins(raw({ registry: ` ${REG} ` })), want, "surrounding spaces are trimmed");
});

test("parseDeploymentPins: a pin in any letter case comes back checksummed, so viem never refuses it at signing time", () => {
  const upper = "0x" + "AB".repeat(20);
  const p = parseDeploymentPins(raw({ lpVenue: upper, swapAdapter: SWAP.toUpperCase().replace("0X", "0x"), lpVenueDirect: upper }));
  assert.ok(p);
  assert.equal(p.lpVenue, getAddress(upper.toLowerCase()));
  assert.equal(p.swapAdapter, getAddress(SWAP));
  assert.equal(p.lpVenueDirect, getAddress(upper.toLowerCase()));
  assert.equal(p.registry, getAddress(REG));
});

test("parseDeploymentPins: an empty direct venue is malformed, never none", () => {
  assert.equal(parseDeploymentPins(raw({ lpVenueDirect: "" })), null);
  assert.equal(parseDeploymentPins(raw({ lpVenueDirect: "   " })), null);
  assert.equal(parseDeploymentPins(raw({ lpVenueDirect: "nothing" })), null);
});

test("parseDeploymentPins: any missing or malformed address is null, so writes stay off rather than half pinned", () => {
  for (const k of ["registry", "lpVenue", "swapAdapter"] as const) {
    assert.equal(parseDeploymentPins(raw({ [k]: "" })), null, `${k} missing`);
    assert.equal(parseDeploymentPins(raw({ [k]: "0x1234" })), null, `${k} short`);
    assert.equal(parseDeploymentPins(raw({ [k]: "0xZZ55555555555555555555555555555555555555" })), null, `${k} not hex`);
  }
  assert.equal(parseDeploymentPins(raw({ lpVenueDirect: "0x1234" })), null);
  assert.equal(parseDeploymentPins({}), null);
});

const envPins = { registry: REG, lpVenue: LP, swapAdapter: SWAP, lpVenueDirect: null } as const;

test("pinsFor: the env factory and router get the env pins, compared without regard to case", () => {
  const ctx = { factory: FACTORY, router: ROUTER, pins: envPins, configured: true };
  assert.deepEqual(pinsFor(FACTORY, ROUTER, ctx), envPins);
  assert.deepEqual(pinsFor(FACTORY.toUpperCase().replace("0X", "0x") as never, ROUTER, ctx), envPins);
  assert.equal(pinsFor(FACTORY, "0x4545454545454545454545454545454545454545", ctx), null, "another router: no record");
  assert.equal(pinsFor("0x4545454545454545454545454545454545454545", ROUTER, ctx), null, "another factory: no record");
});

test("pinsFor: the demo pair is pinned to the demo record only while no deployment is configured", () => {
  const unconfigured = { factory: "", router: "", pins: null, configured: false };
  assert.deepEqual(pinsFor(DEMO_DEPLOYMENT.factory, DEMO_DEPLOYMENT.router, unconfigured), {
    registry: DEMO_DEPLOYMENT.registry,
    lpVenue: DEMO_DEPLOYMENT.lpVenue,
    swapAdapter: DEMO_DEPLOYMENT.swapAdapter,
    lpVenueDirect: DEMO_DEPLOYMENT.lpVenueDirect,
  });
  const configured = { factory: FACTORY, router: ROUTER, pins: envPins, configured: true };
  assert.equal(pinsFor(DEMO_DEPLOYMENT.factory, DEMO_DEPLOYMENT.router, configured), null, "a build with a real deployment never accepts the demo pair");
  assert.equal(pinsFor(FACTORY, ROUTER, unconfigured), null, "an unconfigured build has no env record");
});

// ---------------------------------------------------------------- the cbZEC lane's pins (Base cbZEC wizard, P2)
import { parseCbzecPins } from "../lib/env";

const VENUE = "0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
const GUARD = "0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b";

test("parseCbzecPins: both addresses → pinned (checksummed); both exactly none → none", () => {
  const p = parseCbzecPins({ venue: VENUE, guard: GUARD.toUpperCase().replace("0X", "0x") });
  assert.equal(p.status, "pinned");
  if (p.status === "pinned") {
    assert.equal(p.venue, getAddress(VENUE));
    assert.equal(p.guard, getAddress(GUARD));
  }
  assert.deepEqual(parseCbzecPins({ venue: "none", guard: " NONE " }), { status: "none" });
});

test("parseCbzecPins: unset, one-sided, malformed → not pinned, with a reason; the lane stays shut, the deployment is untouched", () => {
  assert.equal(parseCbzecPins({}).status, "unset");
  assert.equal(parseCbzecPins({ venue: "", guard: "" }).status, "unset");
  for (const raw of [{ venue: VENUE, guard: "" }, { venue: "", guard: GUARD }, { venue: VENUE, guard: "none" }, { venue: "none", guard: GUARD }, { venue: "0x1234", guard: GUARD }, { venue: VENUE, guard: "nothing" }]) {
    const p = parseCbzecPins(raw);
    assert.equal(p.status, "malformed", JSON.stringify(raw));
    if (p.status === "malformed") assert.ok(p.why.length > 10);
  }
});
