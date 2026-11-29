/**
 * RT-20261124-23 (red team, 2026-11-24): same-pool dust NFTs sent to the account blow the gas of the keeper's
 * emergency unwind, so the last-resort rung can never be sent.
 *
 * Passing = the attack fails.
 *
 * The attack: an outsider mints N liquidity-1, out-of-range positions in the SAME pool as the victim's real
 * Slipstream position, recipient = the victim's OilskinAccount (NPM.mint uses _mint: no callback, no refusal).
 * SlipstreamLpVenue.positionsOf lists them (up to 512 unstaked), readLpState keeps every id ownedPool reports as
 * owned, and probeValues values them at 0 or leaves them null. This test drives the pure planner with exactly
 * that list: one real id worth $50,000 followed by 512 dust ids (half probed at 0, half unvalued).
 *
 * The safe outcome asserted: the ONE transaction the keeper sends (every call in a plan rides in one
 * execAsKeeper) carries a bounded number of position ids — at most MAX_IDS_PER_TX — and the real id is in it.
 * Each id is a full close in the router's closeMany (stakedContains, ownerOf, positions, collect, decrease,
 * collect, burn, fee reads: ~150-300k gas on the real NPM), so 513 ids is ~77M-150M gas: over op-geth's 50M
 * eth_call/eth_estimateGas cap, over EIP-7825's 2^24, and the simulation fails on every tick with the same plan.
 * Today the planner puts every id of the pool into one unwind / closeLpAndBurn, so these assertions fail.
 *
 * Pure planning only: no I/O, no network, no environment.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { strategyRouterAbi } from "../src/abi/oilskin.js";
import { closeCount, planAction, planBurn, selectIds, type PlannedPosition, type PoolInfo } from "../src/dispatch/policy.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const POOL_A = ("0x" + "aa".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const REAL_ID = 1n;
const REAL_VALUE = 50_000_000_000n; // $50,000 of USDC (6 decimals)
const DUST = 512; // SlipstreamLpVenue MAX_ENUMERATION: the whole unstaked window filled with dust

/**
 * A generous per-transaction bound. Even at the low end of a real Slipstream close (~150k gas per id), 64 ids is
 * ~9.6M gas: under EIP-7825's 2^24 and well under a 50M eth_call cap. Any fix that bounds the batch (or drops
 * zero/unvalued ids while a valued id exists) passes this.
 */
const MAX_IDS_PER_TX = 64;

function poolMap(...ids: Hex[]): Map<Hex, PoolInfo> {
  return new Map(ids.map((id) => [id, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }]));
}

/** What readLpState + probeValues hand the planner after the pad: the real id first, then 512 dust ids. */
function paddedPositions(): PlannedPosition[] {
  const out: PlannedPosition[] = [{ id: REAL_ID, poolId: POOL_A, valueUsdc: REAL_VALUE }];
  for (let i = 0; i < DUST; i++) {
    // Half probed (a liquidity-1 out-of-range position returns 0 USDC), half past the 24-probe budget or reverted.
    out.push({ id: 1000n + BigInt(i), poolId: POOL_A, valueUsdc: i % 2 === 0 ? 0n : null });
  }
  return out;
}

type Decoded = { positionIds: readonly bigint[] };
function decodeIds(data: Hex): bigint[] {
  const { args } = decodeFunctionData({ abi: strategyRouterAbi, data });
  return [...((args as unknown as [Decoded])[0].positionIds)];
}

const base = {
  account: ACCOUNT_A,
  router: ROUTER,
  collateralAsset: CBBTC,
  pools: poolMap(POOL_A),
  idleUsdc: 0n,
  bandToleranceBps: 100,
  nowS: 1_800_000_000n,
  txDeadlineS: 120,
};

function assertBoundedTx(plan: ReturnType<typeof planAction>, label: string, fn: "unwind" | "closeLpAndBurn") {
  assert.equal(plan.kind, "CALLS", `${label}: the keeper must still produce a protective plan`);
  if (plan.kind !== "CALLS") return;
  const perCall = plan.calls.map((c) => {
    const { functionName } = decodeFunctionData({ abi: strategyRouterAbi, data: c.data });
    assert.equal(functionName, fn, `${label}: every call is the one signed router selector`);
    return decodeIds(c.data);
  });
  const all = perCall.flat();
  assert.ok(all.includes(REAL_ID), `${label}: the real $50,000 position must be closed by the transaction the keeper sends`);
  assert.ok(
    perCall[0].includes(REAL_ID),
    `${label}: the real position must ride in the FIRST call, ahead of any stranger's dust`
  );
  // The whole plan is ONE execAsKeeper transaction: the bound is on the sum, not per call.
  assert.ok(
    all.length <= MAX_IDS_PER_TX,
    `${label}: attacker's same-pool dust padded the keeper's single transaction to ${all.length} position ids ` +
      `(${perCall.map((p) => p.length).join(" + ")} across ${perCall.length} call(s)); at ~150-300k gas per close that is ` +
      `~${Math.round((all.length * 150_000) / 1e6)}M-${Math.round((all.length * 300_000) / 1e6)}M gas, over EIP-7825's 16.7M per-transaction cap ` +
      `(and at the upper end ${all.length * 300_000 > 50_000_000 ? "over" : "near"} a 50M eth_call cap), so the simulation fails every tick and the rung is never sent`
  );
  const dustClosed = all.filter((id) => id !== REAL_ID).length;
  assert.ok(
    dustClosed <= MAX_IDS_PER_TX - 1,
    `${label}: ${dustClosed} zero-value / unvalued stranger ids were put in the protective close alongside a valued id`
  );
}

describe("RT-20261124-23: same-pool dust padding vs the keeper's close plans (Passing = the attack fails)", () => {
  it("precondition: the dust really is in the selection the last-resort rung closes", () => {
    const sel = selectIds(paddedPositions(), "emergency-unwind", null, 0n);
    // This pins today's behaviour the attack relies on; it is not the safe-outcome assertion.
    assert.ok(sel.ids.some((p) => p.id === REAL_ID));
    assert.equal(closeCount(DUST, "repay"), 171, "the repay short branch adds ⌈512/3⌉ dust ids");
  });

  it("emergency-unwind: the single unwind transaction carries a bounded id count, real position first", () => {
    const plan = planAction({ ...base, action: "emergency-unwind", positions: paddedPositions(), usdcNeeded: null });
    assertBoundedTx(plan, "emergency-unwind", "unwind");
  });

  it("emergency-unwind with a known need: still bounded (the 1/1 fraction ignores usdcNeeded)", () => {
    const plan = planAction({ ...base, action: "emergency-unwind", positions: paddedPositions(), usdcNeeded: 60_000_000_000n });
    assertBoundedTx(plan, "emergency-unwind (need $60,000)", "unwind");
  });

  it("burn-emergency (closeLpAndBurn): the single burn transaction carries a bounded id count, real position first", () => {
    const plan = planBurn({
      ...base,
      action: "burn-emergency",
      positions: paddedPositions(),
      usdcNeeded: null,
      maxFeeBps: 2,
      minFinalityThreshold: 1000,
    });
    assertBoundedTx(plan, "burn-emergency", "closeLpAndBurn");
  });

  it("repay, short branch (need > valued LP): the dust share added by count stays bounded", () => {
    const plan = planAction({ ...base, action: "repay", positions: paddedPositions(), usdcNeeded: 60_000_000_000n });
    assertBoundedTx(plan, "repay (short)", "unwind");
  });

  it("derisk, short branch: the dust share added by count stays bounded", () => {
    const plan = planAction({ ...base, action: "derisk", positions: paddedPositions(), usdcNeeded: 60_000_000_000n });
    assertBoundedTx(plan, "derisk (short)", "unwind");
  });
});
