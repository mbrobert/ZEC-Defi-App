/**
 * RT-20261129-10 (MASTER-PLAN Next up 119, founder's answers 2026-11-29): a burn never asks for a fee the router refuses
 * for what it expects to burn, a probe asks for 0, and in a burn plan a probed value too small to carry any fee ranks
 * after the unprobed ids. The router's cap is mirrored from its source and pinned here.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { strategyRouterAbi } from "../src/abi/oilskin.js";
import { MAX_CCTP_FEE_BPS, planAction, planBurn, routerFeeCap, selectIds, type PlannedPosition, type PoolInfo } from "../src/dispatch/policy.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const pools = () => new Map<Hex, PoolInfo>([[POOL, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }]]);

function maxFees(positions: PlannedPosition[], maxFeeBps: number, idle = 0n, action: "burn-emergency" | "burn-derisk" = "burn-emergency"): bigint[] {
  const plan = planBurn({ account: ACCOUNT_A, action, router: ROUTER, positions, pools: pools(), idleUsdc: idle, usdcNeeded: action === "burn-derisk" ? 1_000_000n : null, maxFeeBps, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 });
  assert.equal(plan.kind, "CALLS");
  if (plan.kind !== "CALLS") return [];
  return plan.calls.map((c) => (decodeFunctionData({ abi: strategyRouterAbi, data: c.data }).args as unknown as [{ maxFee: bigint }])[0].maxFee);
}

describe("RT-20261129-10: the burn's fee bound and the dust order", () => {
  it("the mirrored cap is the router's own constant", () => {
    const src = readFileSync(join(import.meta.dirname, "../../../contracts/src/router/StrategyRouter.sol"), "utf8");
    assert.match(src, new RegExp(`uint256 public constant MAX_CCTP_FEE_BPS = ${MAX_CCTP_FEE_BPS};`));
  });

  it("for every expected burn and every fee bps, the bound is within the router's cap for that burn", () => {
    for (const bps of [0, 1, 2, 13, 50, 100]) {
      // RT-20261126-20 (triage bypass a79f537): a plan whose only closable value is a probed id too small to carry any
      // fee (under 100 units) is no longer a burn at all — it is NOTHING, and the Solana side answers. These values were
      // pinned as CALLS when the floor covered only idle-only plans; they are pinned as NOTHING below instead.
      for (const v of [1n, 3n, 54n, 99n]) {
        const plan = planBurn({ account: ACCOUNT_A, action: "burn-emergency", router: ROUTER, positions: [{ id: 1n, poolId: POOL, valueUsdc: v }], pools: pools(), idleUsdc: 0n, usdcNeeded: null, maxFeeBps: bps, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 });
        assert.equal(plan.kind, "NOTHING", `bps ${bps}, dust ${v}`);
      }
      for (const v of [100n, 101n, 9_999n, 10_000n, 1_234_567n, 50_000_000_000n]) {
        const [fee] = maxFees([{ id: 1n, poolId: POOL, valueUsdc: v }], bps);
        assert.ok(fee! <= routerFeeCap(v), `bps ${bps}, expected ${v}: fee ${fee} over the router's cap ${routerFeeCap(v)}`);
      }
    }
  });

  it("a probe (one unvalued id, idle 0, maxFeeBps 0) asks for a fee of 0", () => {
    assert.deepEqual(maxFees([{ id: 1n, poolId: POOL, valueUsdc: null }], 0), [0n]);
  });

  it("a fee-bearing burn is unchanged: a known $50,000 at 2 bps still asks ⌈2 bps⌉ + 1", () => {
    assert.deepEqual(maxFees([{ id: 1n, poolId: POOL, valueUsdc: 50_000_000_000n }], 2), [10_000_001n]);
  });

  it("in a burn plan, unfeeable dust ranks after an unprobed id; the unwind's order is untouched", () => {
    const dust = (id: bigint): PlannedPosition => ({ id, poolId: POOL, valueUsdc: 3n });
    const positions: PlannedPosition[] = [...Array.from({ length: 24 }, (_, i) => dust(1000n + BigInt(i))), { id: 7n, poolId: POOL, valueUsdc: null }];
    const burn = selectIds(positions, "emergency-unwind", null, 0n, true);
    assert.equal(burn.ids[0]!.id, 7n, "the unprobed id first in a burn plan");
    const unwind = selectIds(positions, "emergency-unwind", null, 0n);
    assert.notEqual(unwind.ids[0]!.id, 7n, "the unwind's ranking is unchanged (a positive probe ahead of an unprobed id)");
    // a fee-carrying probed value still outranks an unprobed id
    const big: PlannedPosition[] = [{ id: 9n, poolId: POOL, valueUsdc: 100n }, { id: 7n, poolId: POOL, valueUsdc: null }];
    assert.equal(selectIds(big, "emergency-unwind", null, 0n, true).ids[0]!.id, 9n);
    // and planAction (unwind) builds no burn: its signature never sees `burn`
    assert.equal(typeof planAction, "function");
  });

  it("review F1: in burn-derisk a zero-probed real position is chosen ahead of 20 stranger dust ids, every time", () => {
    const U: PlannedPosition = { id: 7n, poolId: POOL, valueUsdc: 0n };
    const dust = Array.from({ length: 20 }, (_, i): PlannedPosition => ({ id: 1000n + BigInt(i), poolId: POOL, valueUsdc: 50n }));
    const sel = selectIds([...dust, U], "derisk", 1_000_000n, 0n, true);
    assert.ok(sel.ids.some((p) => p.id === 7n), `U left out: ${sel.ids.map((p) => p.id).join(",")}`);
    assert.ok(sel.ids.findIndex((p) => p.id === 7n) < sel.ids.findIndex((p) => p.valueUsdc === 50n), "the 0 before the dust");
  });

  it("review F2: an id is listed once", () => {
    const pos: PlannedPosition[] = [
      { id: 1n, poolId: POOL, valueUsdc: 100n },
      { id: 2n, poolId: POOL, valueUsdc: 99n },
      { id: 3n, poolId: POOL, valueUsdc: 99n },
    ];
    for (const burn of [true, false]) {
      const ids = selectIds(pos, "derisk", 1_000_000n, 0n, burn).ids.map((p) => p.id);
      assert.equal(new Set(ids).size, ids.length, `burn ${burn}: ${ids.join(",")}`);
    }
  });

  it("review F3: an unwind's unvalued share keeps the order it came in (unprobed and zero as listed)", () => {
    const pos: PlannedPosition[] = [
      { id: 1n, poolId: POOL, valueUsdc: 0n },
      { id: 2n, poolId: POOL, valueUsdc: null },
      { id: 3n, poolId: POOL, valueUsdc: 0n },
      { id: 4n, poolId: POOL, valueUsdc: null },
    ];
    assert.deepEqual(selectIds(pos, "derisk", 1_000_000n, 0n).ids.map((p) => p.id), [1n, 2n, 3n], "as listed, as before");
    assert.deepEqual(selectIds(pos, "derisk", 1_000_000n, 0n, true).ids.map((p) => p.id).slice(0, 2), [2n, 4n], "a burn plan puts the unprobed first");
  });
});
