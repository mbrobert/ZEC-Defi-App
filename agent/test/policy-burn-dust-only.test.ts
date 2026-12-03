/**
 * RT-20261126-20 (triage bypass a79f537): the idle-only floor (D29's 95 % of the grossed-up need, or "can carry a fee"
 * with no need) held only when no id was selected, so a stranger's dust LP NFT sent to an LP-less account was selected
 * and burned as the rung's crossing. A plan whose only closable value is dust (probed under the router's fee cap) or 0
 * is now held to the same rule. An unprobed id, or any id known to carry a fee, keeps the plan: a real position smaller
 * than the need still crosses.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { grossForFee, planBurn, type PlannedPosition, type PoolInfo } from "../src/dispatch/policy.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const OTHER = ("0x" + "bb".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const NEED = 3_000_000_000n;
const pools = () => new Map<Hex, PoolInfo>([[POOL, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }], [OTHER, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }]]);
const plan = (positions: PlannedPosition[], idle: bigint, need: bigint | null, action: "burn-emergency" | "burn-derisk" = "burn-emergency") =>
  planBurn({ account: ACCOUNT_A, action, router: ROUTER, positions, pools: pools(), idleUsdc: idle, usdcNeeded: need, maxFeeBps: 2, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 });
const dust = (id: bigint, v = 3n): PlannedPosition => ({ id, poolId: POOL, valueUsdc: v });

describe("RT-20261126-20: a burn whose only closable value is dust is NOTHING", () => {
  for (const action of ["burn-emergency", "burn-derisk"] as const) {
    it(`${action}: one stranger dust NFT and no idle — NOTHING, with a need and without`, () => {
      assert.equal(plan([dust(9n)], 0n, NEED, action).kind, "NOTHING");
      assert.equal(plan([dust(9n)], 0n, null, action).kind, "NOTHING");
    });
    it(`${action}: twenty dust ids of 99 units (1,980 together) are still nothing`, () => {
      const ids = Array.from({ length: 20 }, (_, i) => dust(100n + BigInt(i), 99n));
      assert.equal(plan(ids, 0n, NEED, action).kind, "NOTHING");
      assert.equal(plan(ids, 0n, null, action).kind, "NOTHING");
    });
    it(`${action}: ids probed at 0 count as nothing`, () => {
      assert.equal(plan([dust(9n, 0n)], 0n, NEED, action).kind, "NOTHING");
      assert.equal(plan([dust(9n, 0n)], 0n, null, action).kind, "NOTHING");
    });
    it(`${action}: dust plus idle under 95 % of the grossed-up need is NOTHING; at 95 % it crosses`, () => {
      const gross = grossForFee(NEED, 2);
      const floor = (gross * 9_500n + 9_999n) / 10_000n;
      assert.equal(plan([dust(9n)], floor - 1n, NEED, action).kind, "NOTHING");
      assert.equal(plan([dust(9n)], floor, NEED, action).kind, "CALLS");
    });
    it(`${action}: dust plus a fee-carrying idle balance with no need given crosses`, () => {
      assert.equal(plan([dust(9n)], 100n, null, action).kind, "CALLS");
    });
  }
  it("a real position smaller than the need still crosses (Next up 107's partial crossing is unchanged)", () => {
    assert.equal(plan([{ id: 1n, poolId: POOL, valueUsdc: 1_500_000_000n }], 0n, NEED).kind, "CALLS");
    assert.equal(plan([{ id: 1n, poolId: POOL, valueUsdc: 100n }], 0n, null).kind, "CALLS");
  });
  it("an unprobed id keeps the plan (the burn probe; a real position past the probe budget)", () => {
    assert.equal(plan([{ id: 1n, poolId: POOL, valueUsdc: null }], 0n, null).kind, "CALLS");
    assert.equal(plan([{ id: 1n, poolId: POOL, valueUsdc: null }, dust(9n)], 0n, NEED).kind, "CALLS");
  });
  it("the pool the transaction closes decides: a dust pool ranked first is not rescued by a real pool left for later", () => {
    // dust worth more raw units than the other pool's unfeeable 0 — the burn pool is the dust pool
    const p = plan([dust(9n, 99n), { id: 2n, poolId: OTHER, valueUsdc: 0n }], 0n, NEED);
    assert.equal(p.kind, "NOTHING");
  });
  // Review of 9cb19e9: the pools are ranked by summed probed value (an unprobed id counts 0), so one stranger dust id in
  // another pool outranked the account's own position and the whole burn was NOTHING. A dust-only pool is passed over
  // for the next pool that can carry a fee or is unprobed; NOTHING only when no pool qualifies.
  it("a stranger's dust pool ranked first does not hide the account's own unprobed position in another pool", () => {
    const p = plan([{ id: 9n, poolId: POOL, valueUsdc: 3n }, { id: 1n, poolId: OTHER, valueUsdc: null, own: true }], 0n, NEED);
    assert.equal(p.kind, "CALLS");
    if (p.kind !== "CALLS") return;
    assert.deepEqual(p.closeIds, [1n]);
    // the dust pool is not left over for a re-arm: closing it alone is NOTHING
    assert.equal(p.leftOver, 0);
  });
  it("twenty dust ids worth more raw units than a real pool do not hide the real pool", () => {
    const ids = Array.from({ length: 20 }, (_, i) => dust(100n + BigInt(i), 99n));
    const p = plan([...ids, { id: 1n, poolId: OTHER, valueUsdc: 500n }], 0n, NEED);
    assert.equal(p.kind, "CALLS");
    if (p.kind !== "CALLS") return;
    assert.deepEqual(p.closeIds, [1n]);
  });
  it("a qualifying pool still left over after the burn pool is counted for the re-arm; a dust pool is not", () => {
    const THIRD = ("0x" + "cc".repeat(32)) as Hex;
    const ps = new Map<Hex, PoolInfo>([...pools(), [THIRD, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }]]);
    const p = planBurn({ account: ACCOUNT_A, action: "burn-emergency", router: ROUTER, pools: ps, idleUsdc: 0n, usdcNeeded: NEED, maxFeeBps: 2, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120,
      positions: [dust(9n), { id: 1n, poolId: OTHER, valueUsdc: 2_000_000_000n }, { id: 2n, poolId: THIRD, valueUsdc: 1_000_000_000n }] });
    assert.equal(p.kind, "CALLS");
    if (p.kind !== "CALLS") return;
    assert.deepEqual(p.closeIds, [1n]);
    assert.ok(p.leftOver > 0, "the third pool is left over for a later crossing");
    const q = plan([dust(9n), { id: 1n, poolId: OTHER, valueUsdc: 2_000_000_000n }], 0n, NEED);
    assert.equal(q.kind, "CALLS");
    if (q.kind !== "CALLS") return;
    assert.equal(q.leftOver, 0, "the dust pool alone would be NOTHING, so it is not left over");
  });
});
