/**
 * MASTER-PLAN Next up 70 — one `OilskinAccount`, two books. The cross-chain loop's LP (`openLpOnly`) and a Base
 * leveraged position's LP share an id space. The router records which book each id is (`lpOnlyId`, read in
 * `readLpState`), and the keeper's planners are told the account's book (`PlanInput.book`):
 *
 *   · a BASE rung (`planAction`) names only ids KNOWN to be Base positions — the mirror case of RT-20261127-4, where a
 *     Base unwind spent the LP a Solana rung needed;
 *   · a BURN rung (`planBurn`) names only the loop's ids — the router refuses a Base id anyway (`KeeperCrossChainBook`),
 *     so the keeper neither plans one nor wastes a transaction on it.
 *
 * An id the router could not be asked about (`lpOnly` undefined) is trusted with neither book: it is left out of the
 * Base plan, and only a loop plan may name it (the chain refuses it there if it is not the loop's).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { planAction, planBurn, type PlanInput, type PlannedPosition, type PoolInfo } from "../src/dispatch/policy.js";
import { bookOf } from "../src/dispatch/keeperDispatcher.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const COLLATERAL = getAddress("0x2000000000000000000000000000000000000009") as Address;
const POOL_A = ("0x" + "aa".repeat(32)) as Hex;
const POOL_B = ("0x" + "bb".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const NOW = 1_800_000_000n;

function poolMap(...ids: Hex[]): Map<Hex, PoolInfo> {
  return new Map(ids.map((id) => [id, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }]));
}

const basePlate: PlanInput = {
  account: getAddress("0x20000000000000000000000000000000000000ac"),
  action: "derisk",
  collateralAsset: COLLATERAL,
  router: ROUTER,
  positions: [],
  pools: poolMap(POOL_A, POOL_B),
  idleUsdc: 0n,
  usdcNeeded: 5_000_000_000n,
  bandToleranceBps: 100,
  nowS: NOW,
  txDeadlineS: 120,
};

/** A Base position worth 9,000 and a loop position worth 12,000 — the loop's larger, so a value-ranked planner would
 * reach for it first if the split were not there. */
const mixed: PlannedPosition[] = [
  { id: 1n, poolId: POOL_A, valueUsdc: 4_000_000_000n, own: true, lpOnly: false },
  { id: 2n, poolId: POOL_A, valueUsdc: 12_000_000_000n, own: true, lpOnly: true },
  { id: 3n, poolId: POOL_B, valueUsdc: 5_000_000_000n, own: true, lpOnly: false },
  { id: 4n, poolId: POOL_B, valueUsdc: 12_000_000_000n, own: true, lpOnly: true },
];

describe("Next up 70 — the account's book", () => {
  it("bookOf: any loop id makes the account the loop's; ids with no book record are a Base book; no ids is none", () => {
    assert.equal(bookOf([{ lpOnly: true }, { lpOnly: false }]), "loop");
    assert.equal(bookOf([{ lpOnly: false }, {}]), "base");
    assert.equal(bookOf([{ lpOnly: true }]), "loop");
    assert.equal(bookOf([]), "none");
  });
});

describe("Next up 70 — a Base rung spends only the Base books", () => {
  it("planAction for a Base account never names a loop id, even when it is the most valuable", () => {
    const plan = planAction({ ...basePlate, book: "base", action: "emergency-unwind", positions: mixed, usdcNeeded: null });
    assert.equal(plan.kind, "CALLS");
    if (plan.kind !== "CALLS") return;
    assert.deepEqual(new Set(plan.closeIds), new Set([1n, 3n]), "the Base ids only; the loop's 2 and 4 are not a Base keeper action's");
  });

  it("an id the router could not be asked about is trusted with neither book", () => {
    const unknown: PlannedPosition[] = [{ id: 7n, poolId: POOL_A, valueUsdc: 9_000_000_000n, own: true }];
    const plan = planAction({ ...basePlate, book: "base", action: "emergency-unwind", positions: unknown, usdcNeeded: null });
    assert.equal(plan.kind, "NOTHING", "a wrong guess would spend the other book; the Base rung does not guess");
  });

  it("the loop's account gives a Base-book plan NOTHING, and says which ids it held back", () => {
    // A mixed read on a loop account: every id reserves as the loop's (a stray Base id the router could not place), so
    // a plan told the account is a Base book names nothing it cannot prove is one.
    const unplaced = mixed.map((p) => ({ id: p.id, poolId: p.poolId, valueUsdc: p.valueUsdc, own: p.own }));
    const plan = planAction({ ...basePlate, book: "base", action: "derisk", positions: unplaced, usdcNeeded: 5_000_000_000n });
    assert.equal(plan.kind, "NOTHING");
    if (plan.kind !== "NOTHING") return;
    assert.match(plan.reason, /4 LP id\(s\) with no book record/);
  });

  it("a repay-only plan (no ids) is unchanged by the split", () => {
    const plan = planAction({ ...basePlate, book: "none", action: "derisk", positions: mixed, usdcNeeded: 3_000_000_000n, idleUsdc: 3_000_000_000n });
    assert.equal(plan.kind, "CALLS");
    if (plan.kind !== "CALLS") return;
    assert.equal(plan.closeIds.length, 0, "the idle USDC covers the need");
    assert.equal(plan.calls.length, 1, "one repay-only unwind");
  });
});

describe("Next up 70 — a burn rung and the loop's record", () => {
  const burnPlate = (positions: PlannedPosition[], idleUsdc: bigint, book: "base" | "loop") => ({
    account: basePlate.account,
    action: "burn-emergency",
    router: ROUTER,
    book,
    positions,
    pools: basePlate.pools,
    idleUsdc,
    usdcNeeded: 3_000_000_000n,
    maxFeeBps: 2,
    minFinalityThreshold: 2000,
    bandToleranceBps: 100,
    nowS: NOW,
    txDeadlineS: 120,
  });

  it("on a loop account a record-less id is still a candidate — an engine re-key drops the record, the chain's debt gate is the line", () => {
    const rekeyed = mixed.map((p) => ({ ...p, lpOnly: undefined }));
    const plan = planBurn(burnPlate(rekeyed, 0n, "loop"));
    assert.equal(plan.kind, "CALLS");
    if (plan.kind !== "CALLS") return;
    assert.ok(plan.closeIds.length > 0, "the loop can still cross after its ids were re-keyed");
  });

  it("on any other account only an id RECORDED as the loop's is named", () => {
    const plan = planBurn(burnPlate(mixed, 0n, "base"));
    assert.equal(plan.kind, "CALLS");
    if (plan.kind !== "CALLS") return;
    for (const id of plan.closeIds) {
      assert.ok(id === 2n || id === 4n, `burn planned id ${id}, which is not recorded as the loop's`);
    }
  });

  it("a burn that can name no loop id and cannot cover the need says why instead of sending", () => {
    const baseOnly: PlannedPosition[] = [{ id: 1n, poolId: POOL_A, valueUsdc: 50_000_000_000n, own: true, lpOnly: false }];
    const plan = planBurn(burnPlate(baseOnly, 1_000_000_000n, "base"));
    assert.equal(plan.kind, "NOTHING");
  });
});
