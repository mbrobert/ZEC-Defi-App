/**
 * Four defects in the keeper's planner, found 2026-11-22 by a pass over code no audit had covered
 * (`docs/AUDIT-2026-11-22.md`, "Fixed on 2026-11-22, third batch"). Each case below failed before its fix.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { strategyRouterAbi } from "../src/abi/oilskin.js";
import { VENUE_MAX_BAND_BPS, bandFor, planBurn, selectIds, type PoolInfo } from "../src/dispatch/policy.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const POOL_A = ("0x" + "aa".repeat(32)) as Hex;
const POOL_B = ("0x" + "bb".repeat(32)) as Hex;
const Q96 = 1n << 96n;
const pools = (...ids: Hex[]) => new Map<Hex, PoolInfo>(ids.map((id) => [id, { sqrtPriceX96: Q96, swap: NO_SWAP, needsSwap: false }]));
const base = { account: ACCOUNT_A, router: ROUTER, pools: pools(POOL_A, POOL_B), idleUsdc: 0n, usdcNeeded: null, maxFeeBps: 2, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 };
const MAX_CCTP_FEE_BPS = 100n; // StrategyRouter.MAX_CCTP_FEE_BPS — the per-call cap the router applies
const decoded = (data: Hex) => (decodeFunctionData({ abi: strategyRouterAbi, data }).args as unknown as [{ positionIds: bigint[]; maxFee: bigint }])[0];

describe("KB-1: every burn call's fee bound fits the router's per-call cap", () => {
  it("a large pool and a small one: the small pool's call no longer carries a bound sized from the whole batch", () => {
    const plan = planBurn({ ...base, action: "burn-emergency", positions: [
      { id: 1n, poolId: POOL_A, valueUsdc: 10_000_000_000n },
      { id: 2n, poolId: POOL_B, valueUsdc: 50_000_000n },
    ], idleUsdc: 10_000_000n });
    assert.equal(plan.kind, "CALLS");
    if (plan.kind !== "CALLS") return;
    const expected = [10_000_000_000n + 10_000_000n, 50_000_000n]; // the idle USDC rides the first call
    plan.calls.forEach((c, i) => {
      const p = decoded(c.data);
      const cap = (expected[i]! * MAX_CCTP_FEE_BPS) / 10_000n;
      assert.ok(p.maxFee <= cap, `call ${i}: maxFee ${p.maxFee} above the router's cap ${cap} — before KB-1 the small pool's was 2,010,001 against 500,000`);
      assert.ok(p.maxFee < expected[i]!);
    });
  });
});

describe("KB-2: an id that could not be valued is not treated as worthless", () => {
  it("the valuable id behind a failed probe is closed when what is known does not cover the need", () => {
    const s = selectIds([{ id: 1n, poolId: POOL_A, valueUsdc: 100_000_000n }, { id: 2n, poolId: POOL_A, valueUsdc: null }], "derisk", 10_000_000_000n, 0n);
    assert.ok(s.ids.some((p) => p.id === 2n), "before KB-2 only the $100 id was closed, against a $10,000 need");
    assert.equal(s.sizing, "mixed");
    assert.equal(s.expectedProceedsUsdc, 100_000_000n, "a lower bound — the unvalued id is not counted in it");
  });

  it("24 valued dust ids and one unvalued past the probe budget: the rung's count share of the unvalued ids comes too", () => {
    const dust = Array.from({ length: 24 }, (_, i) => ({ id: BigInt(i + 1), poolId: POOL_A, valueUsdc: 1_000_000n }));
    const s = selectIds([...dust, { id: 25n, poolId: POOL_A, valueUsdc: null }], "derisk", 10_000_000_000n, 0n);
    assert.ok(s.ids.some((p) => p.id === 25n));
  });

  it("when what is known covers the need, the unvalued ids are left alone, as before", () => {
    const s = selectIds([{ id: 1n, poolId: POOL_A, valueUsdc: 9_000_000_000n }, { id: 2n, poolId: POOL_A, valueUsdc: 1_000_000_000n }, { id: 3n, poolId: POOL_A, valueUsdc: null }], "repay", 500_000_000n, 0n);
    assert.deepEqual(s.ids.map((p) => p.id), [1n]);
    assert.equal(s.sizing, "value");
  });
});

describe("KB-3: an emergency burn with one unvalued id keeps a real fee bound", () => {
  it("what is known is the lower bound — not zero, which became a 1-unit bound Circle downgrades from Fast", () => {
    const plan = planBurn({ ...base, action: "burn-emergency", positions: [
      { id: 1n, poolId: POOL_A, valueUsdc: 50_000_000_000n },
      { id: 2n, poolId: POOL_A, valueUsdc: null },
    ] });
    assert.equal(plan.kind, "CALLS");
    if (plan.kind !== "CALLS") return;
    assert.equal(plan.expectedProceedsUsdc, 50_000_000_000n);
    assert.ok(decoded(plan.calls[0]!.data).maxFee >= (50_000_000_000n * 2n) / 10_000n, "at least Circle's 2 bp on what is known");
  });
});

describe("KB-4: a band the venues would refuse is refused before it is simulated", () => {
  it("±21.9 % on price is the widest the venues take; ±22 % throws by name", () => {
    const ok = bandFor(Q96, 2_190);
    assert.ok(ok.maxSqrtPriceX96 * 10_000n <= ok.minSqrtPriceX96 * (10_000n + VENUE_MAX_BAND_BPS));
    assert.throws(() => bandFor(Q96, 2_200), /wider than the venues accept/);
    assert.throws(() => bandFor(Q96, 5_000), /wider than the venues accept/);
  });

  it("the venue constant the keeper mirrors is the one both LP venues declare", () => {
    for (const f of ["SlipstreamLpVenue.sol", "SnuggleLpVenue.sol"]) {
      const sol = readFileSync(join(import.meta.dirname, "../../../contracts/src/venues", f), "utf8");
      assert.match(sol, new RegExp(`uint256 public constant MAX_BAND_BPS = ${VENUE_MAX_BAND_BPS};`), f);
    }
  });
});
