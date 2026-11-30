/**
 * Next up 32 (RT-20261124-23): a keeper transaction closes at most MAX_CLOSE_IDS_PER_TX LP ids, the most valuable
 * first, and ids probed at 0 are left out while any id is worth something. The red team's proof
 * (redteam-lp-dust-emergency.test.ts) pins one padded pool; these pin the edges around it. Pure planning only.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { strategyRouterAbi } from "../src/abi/oilskin.js";
import { MAX_CLOSE_IDS_PER_TX, planAction, planBurn, selectIds, type PlannedPosition, type PoolInfo } from "../src/dispatch/policy.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const POOL_A = ("0x" + "aa".repeat(32)) as Hex;
const POOL_B = ("0x" + "bb".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const pools = new Map<Hex, PoolInfo>([POOL_A, POOL_B].map((id) => [id, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }]));
const base = { account: ACCOUNT_A, router: ROUTER, collateralAsset: CBBTC, pools, idleUsdc: 0n, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 };

const dust = (from: bigint, n: number, poolId: Hex, value: (i: number) => bigint | null): PlannedPosition[] =>
  Array.from({ length: n }, (_, i) => ({ id: from + BigInt(i), poolId, valueUsdc: value(i) }));

function idsPerCall(plan: ReturnType<typeof planAction>): bigint[][] {
  assert.equal(plan.kind, "CALLS");
  if (plan.kind !== "CALLS") return [];
  return plan.calls.map((c) => [...(decodeFunctionData({ abi: strategyRouterAbi, data: c.data }).args as unknown as [{ positionIds: readonly bigint[] }])[0].positionIds]);
}

describe("Next up 32: one keeper transaction closes a bounded number of LP ids", () => {
  it("the bound is the one Addendum 33 derives from the higher measured close: ⌊(2^24 / 2) / 542,478⌋ = 15, and no more than the red team's 32", () => {
    assert.equal(MAX_CLOSE_IDS_PER_TX, Math.floor(16_777_216 / 2 / 542_478));
    assert.ok(MAX_CLOSE_IDS_PER_TX <= 32);
    const facts = readFileSync(new URL("../../../docs/VERIFIED-BASE-FACTS.md", import.meta.url), "utf8");
    const add = facts.slice(facts.indexOf("## Addendum 33"));
    assert.match(add, /16,777,216/);
    assert.match(add, /542,478/);
    assert.match(add, /MAX_CLOSE_IDS_PER_TX = 15/);
  });

  it("two padded pools: the SUM across calls is bounded (the plan is one transaction), and the most valuable pool's best id rides first", () => {
    const positions = [
      ...dust(100n, 300, POOL_B, (i) => (i % 2 ? null : 0n)),
      { id: 2n, poolId: POOL_B, valueUsdc: 3_000_000_000n },
      ...dust(1000n, 300, POOL_A, () => null),
      { id: 1n, poolId: POOL_A, valueUsdc: 40_000_000_000n },
    ];
    const plan = planAction({ ...base, action: "emergency-unwind", positions, usdcNeeded: null });
    const calls = idsPerCall(plan);
    assert.ok(calls.flat().length <= MAX_CLOSE_IDS_PER_TX);
    assert.equal(calls[0]![0], 1n, "the $40,000 position first, in the first call");
    assert.ok(calls.flat().includes(2n), "the second real position is in the same transaction");
    assert.ok(plan.kind === "CALLS" && plan.leftOver > 0, "what was cut is counted");
  });

  it("dust with a tiny positive value cannot crowd out the real position: largest first, bounded", () => {
    const positions = [...dust(1000n, 24, POOL_A, () => 1n), ...dust(2000n, 488, POOL_A, () => null), { id: 1n, poolId: POOL_A, valueUsdc: 50_000_000_000n }];
    for (const action of ["emergency-unwind", "repay", "derisk"]) {
      const calls = idsPerCall(planAction({ ...base, action, positions, usdcNeeded: 60_000_000_000n }));
      assert.equal(calls[0]![0], 1n, `${action}: the real id first`);
      assert.ok(calls.flat().length <= MAX_CLOSE_IDS_PER_TX, `${action}: bounded`);
    }
  });

  it("the cross-chain burn is bounded the same way", () => {
    const positions = [{ id: 1n, poolId: POOL_A, valueUsdc: 50_000_000_000n }, ...dust(1000n, 512, POOL_A, () => null)];
    const plan = planBurn({ ...base, action: "burn-derisk", positions, usdcNeeded: 60_000_000_000n, maxFeeBps: 2, minFinalityThreshold: 1000 });
    const calls = idsPerCall(plan);
    assert.equal(calls[0]![0], 1n);
    assert.ok(calls.flat().length <= MAX_CLOSE_IDS_PER_TX);
  });

  it("an id probed at 0 is ranked after the positive and the unprobed ones, never removed; an account with nothing valued still plans as before", () => {
    const withReal = selectIds([{ id: 2n, poolId: POOL_A, valueUsdc: 0n }, { id: 1n, poolId: POOL_A, valueUsdc: 5n }], "emergency-unwind", null, 0n);
    assert.deepEqual(withReal.ids.map((p) => p.id), [1n, 2n]);
    const allZero = selectIds([{ id: 1n, poolId: POOL_A, valueUsdc: 0n }, { id: 2n, poolId: POOL_A, valueUsdc: 0n }], "emergency-unwind", null, 0n);
    assert.deepEqual(allZero.ids.map((p) => p.id), [1n, 2n], "the last resort still closes what is there");
    const allNull = selectIds(dust(1n, 6, POOL_A, () => null), "repay", null, 0n);
    assert.deepEqual(allNull.ids.map((p) => p.id), [1n, 2n], "the count fallback, in enumeration order, unchanged");
    assert.equal(allNull.leftOver, 0);
  });

  it("a small account is untouched: every id closes, nothing is left over", () => {
    const positions = [{ id: 7n, poolId: POOL_A, valueUsdc: 1_000_000_000n }, { id: 8n, poolId: POOL_B, valueUsdc: 2_000_000_000n }, { id: 9n, poolId: POOL_A, valueUsdc: null }];
    const plan = planAction({ ...base, action: "emergency-unwind", positions, usdcNeeded: null });
    const calls = idsPerCall(plan);
    assert.deepEqual(calls, [[8n], [7n, 9n]], "pool B (worth more) first; within pool A the valued id before the unprobed one");
    assert.ok(plan.kind === "CALLS" && plan.leftOver === 0);
  });
});

describe("Next up 32, review: the account's own positions go first, and a real id probed at 0 is never dropped", () => {
  it("F1: an own position probed at 0 (its unsellable leg kept) still closes, ahead of a stranger's 1-unit dust, in every rung", () => {
    const positions: PlannedPosition[] = [
      { id: 1n, poolId: POOL_A, valueUsdc: 0n, own: true },
      ...dust(1000n, 30, POOL_A, () => 1n),
      ...dust(2000n, 400, POOL_A, () => null),
    ];
    for (const action of ["emergency-unwind", "repay", "derisk"]) {
      const calls = idsPerCall(planAction({ ...base, action, positions, usdcNeeded: 60_000_000_000n }));
      assert.equal(calls[0]![0], 1n, `${action}: the account's own position first`);
      assert.ok(calls.flat().length <= MAX_CLOSE_IDS_PER_TX);
    }
  });

  it("F1 without the own mark (engine venue): a 0 is ranked last, never removed", () => {
    const s = selectIds([{ id: 1n, poolId: POOL_A, valueUsdc: 0n }, { id: 2n, poolId: POOL_A, valueUsdc: 5n }, { id: 3n, poolId: POOL_A, valueUsdc: null }], "emergency-unwind", null, 0n);
    assert.deepEqual(s.ids.map((p) => p.id), [2n, 3n, 1n]);
  });

  it("F2: an own position past the probe budget (unvalued) beats any number of positive dust ids", () => {
    const positions: PlannedPosition[] = [
      ...dust(1000n, 24, POOL_A, () => 3n), // the 24 probes all spent on a stranger's dust
      { id: 1n, poolId: POOL_A, valueUsdc: null, own: true },
      ...dust(2000n, 300, POOL_A, () => null),
    ];
    for (const action of ["emergency-unwind", "repay", "derisk"]) {
      const calls = idsPerCall(planAction({ ...base, action, positions, usdcNeeded: 60_000_000_000n }));
      assert.ok(calls.flat().slice(0, 1).includes(1n), `${action}: the own position rides first`);
    }
    const burn = idsPerCall(planBurn({ ...base, action: "burn-emergency", positions, usdcNeeded: null, maxFeeBps: 2, minFinalityThreshold: 1000 }));
    assert.equal(burn[0]![0], 1n);
  });

  it("the value sizing is unchanged by the own mark: a valued stranger id still counts toward the need, the own one is not skipped", () => {
    const s = selectIds([{ id: 1n, poolId: POOL_A, valueUsdc: null, own: true }, { id: 2n, poolId: POOL_A, valueUsdc: 9_000_000_000n }], "repay", 1_000_000_000n, 0n);
    assert.deepEqual(s.ids.map((p) => p.id), [2n], "the need is met by value; nothing unvalued is added");
    assert.equal(s.sizing, "value");
  });

  it("a short rung under the cap: the unvalued share and the valued ids each keep half the room (KB-2 behind dust, and a real valued id behind unprobed dust)", () => {
    // 24 ids of 1-USDC dust valued (the value loop takes 16 of them for derisk's ⅔), one unvalued id that may be the
    // real position behind a failed probe
    const dust = Array.from({ length: 24 }, (_, i) => ({ id: BigInt(i + 1), poolId: POOL_A, valueUsdc: 1_000_000n }));
    const s1 = selectIds([...dust, { id: 99n, poolId: POOL_A, valueUsdc: null }], "derisk", 10_000_000_000n, 0n);
    assert.ok(s1.ids.some((p) => p.id === 99n), "the unvalued id survives the cap");
    assert.ok(s1.ids.length <= MAX_CLOSE_IDS_PER_TX);
    // the other way: a valued real position (not marked own) and a flood of unprobed dust
    const s2 = selectIds([{ id: 7n, poolId: POOL_A, valueUsdc: 2_000_000_000n }, ...dust.map((d) => ({ ...d, valueUsdc: null }))], "derisk", 10_000_000_000n, 0n);
    assert.equal(s2.ids[0]!.id, 7n, "the valued real position first");
    assert.ok(s2.ids.length <= MAX_CLOSE_IDS_PER_TX);
  });
});
