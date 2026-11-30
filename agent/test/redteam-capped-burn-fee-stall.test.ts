/**
 * Red team vs 8124add (Next up 32), the cross-chain burn: a capped `closeLpAndBurn` made only of a stranger's dust
 * reverts the router's fee check on every retry, so the burn rungs make NO progress at all — no refire budget, no
 * tail of dust, no replenishment needed.
 *
 * Setup: the account's real Base LP position (the loop's LP leg) was opened while the venue could not stake it
 * (`SlipstreamLpVenue._stake` → false: gauge not activated or emissionCap 0, or item 73's gas-short deposit), so it is
 * an NPM token like any stranger's and not `own`. An outsider minted 24 same-pool dust positions of 3 USDC units each
 * to the account before the open, so ERC-721 enumeration lists them first.
 *
 * The keeper's burn probes (`probeValues(..., "burn")`) price each id with a single-id `closeLpAndBurn`, maxFeeBps 0
 * → maxFee = 1; the router refuses `maxFee > burned × 100 / 10 000` (`StrategyRouter.sol:702-704`), so a 3-unit dust
 * probe reverts and the id stays null. The probe budget (24) is spent before the real id, which stays null too. Every
 * id ranks alike, enumeration order decides, and the capped plan is 18 dust ids: expected proceeds unknown, so
 * maxFee = feeFor(idle). With idle USDC 0 (any earlier `burnAmount = max` swept it), the call burns 54 units and the
 * router's cap is 0: `MaxFeeTooLarge(1, 0)`, the whole `execAsKeeper` reverts in simulation, nothing closes, and the
 * next tick plans the identical transaction. Before 8124add the last resort carried all 25 ids and burned $50,000.
 *
 * The router arithmetic below is an independent copy of `closeLpAndBurn`'s two checks (MAX_CCTP_FEE_BPS = 100);
 * the mock router does not implement `MaxFeeTooLarge`. Pure planning only. Passing = the attack fails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { strategyRouterAbi } from "../src/abi/oilskin.js";
import { planBurn, type PlannedPosition, type PoolInfo } from "../src/dispatch/policy.js";
import { NO_SWAP } from "../src/dispatch/quote.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A } from "./fixtures.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const POOL = ("0x" + "0".repeat(24) + "d1".repeat(20)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const REAL = 7n;
const REAL_VALUE = 50_000_000_000n;
const DUST_VALUE = 3n;
const MAX_CCTP_FEE_BPS = 100n; // StrategyRouter.sol:63

/** What a close of `id` returns on chain (what the probe would have learned had it not reverted). */
const trueValue = (id: bigint) => (id === REAL ? REAL_VALUE : DUST_VALUE);

/** The router's two refusals in `closeLpAndBurn` after the close, for a `burnAmount = max` call. */
function routerRefusal(maxFee: bigint, burned: bigint): string | null {
  if (burned === 0n) return null; // the KB-1 "burns nothing and says so" branch
  if (maxFee >= burned) return `MaxFeeNotBelowAmount(${maxFee}, ${burned})`;
  const cap = (burned * MAX_CCTP_FEE_BPS) / 10_000n;
  if (maxFee > cap) return `MaxFeeTooLarge(${maxFee}, ${cap})`;
  return null;
}

/** The single-id probe the dispatcher runs (maxFeeBps 0, idle 0 in the plan; the chain burns the whole balance). */
function probe(id: bigint, idleOnChain: bigint): bigint | null {
  const plan = planBurn({ account: ACCOUNT_A, action: "burn-emergency", router: ROUTER, positions: [{ id, poolId: POOL, valueUsdc: null }], pools: pools(), idleUsdc: 0n, usdcNeeded: null, maxFeeBps: 0, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 });
  assert.equal(plan.kind, "CALLS");
  if (plan.kind !== "CALLS") return null;
  const { args } = decodeFunctionData({ abi: strategyRouterAbi, data: plan.calls[0]!.data });
  const maxFee = (args as unknown as [{ maxFee: bigint }])[0].maxFee;
  return routerRefusal(maxFee, trueValue(id) + idleOnChain) === null ? trueValue(id) : null;
}

function pools(): Map<Hex, PoolInfo> {
  return new Map([[POOL, { sqrtPriceX96: SQRT_P, swap: NO_SWAP, needsSwap: false }]]);
}

/** readLpState + probeValues for the padded account: 24 dust first in enumeration, then the real id; 24 probes. */
function positionsAfterProbes(idle: bigint, realStaked: boolean): PlannedPosition[] {
  const enumerated: PlannedPosition[] = [];
  if (realStaked) enumerated.push({ id: REAL, poolId: POOL, valueUsdc: null, own: true }); // the venue's record lists it first
  for (let i = 0; i < 24; i++) enumerated.push({ id: 1000n + BigInt(i), poolId: POOL, valueUsdc: null });
  if (!realStaked) enumerated.push({ id: REAL, poolId: POOL, valueUsdc: null });
  let probed = 0;
  for (const p of enumerated) {
    if (probed >= 24) break;
    probed += 1;
    p.valueUsdc = probe(p.id, idle);
  }
  return enumerated;
}

function firstTx(action: "burn-emergency" | "burn-derisk", idle: bigint, realStaked: boolean) {
  const plan = planBurn({ account: ACCOUNT_A, action, router: ROUTER, positions: positionsAfterProbes(idle, realStaked), pools: pools(), idleUsdc: idle, usdcNeeded: action === "burn-derisk" ? 20_000_000_000n : null, maxFeeBps: 2, minFinalityThreshold: 1000, bandToleranceBps: 100, nowS: 1_800_000_000n, txDeadlineS: 120 });
  assert.equal(plan.kind, "CALLS", JSON.stringify(plan, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  if (plan.kind !== "CALLS") throw new Error("unreachable");
  let balance = idle;
  const refusals: string[] = [];
  const ids: bigint[] = [];
  for (const c of plan.calls) {
    const p = (decodeFunctionData({ abi: strategyRouterAbi, data: c.data }).args as unknown as [{ positionIds: readonly bigint[]; maxFee: bigint }])[0];
    ids.push(...p.positionIds);
    balance += p.positionIds.reduce((a, id) => a + trueValue(id), 0n);
    const why = routerRefusal(p.maxFee, balance);
    if (why) refusals.push(why);
    balance = 0n;
  }
  return { ids, refusals };
}

describe("red team vs 8124add: a capped dust-only closeLpAndBurn reverts every retry (Passing = the attack fails)", () => {
  for (const action of ["burn-emergency", "burn-derisk"] as const) {
    it(`${action}, idle 0: the keeper's transaction passes the router's fee checks`, () => {
      const { refusals, ids } = firstTx(action, 0n, false);
      assert.deepEqual(refusals, [], `${action}: ${ids.length} ids, ${ids.includes(REAL) ? "with" : "WITHOUT"} the $50,000 position; the router refuses ${refusals.join(", ")} — the whole execAsKeeper reverts, nothing closes, and the next tick plans the same transaction`);
    });
    it(`${action}, idle 0: the $50,000 position rides in the first transaction`, () => {
      const { ids } = firstTx(action, 0n, false);
      assert.ok(ids.includes(REAL), `${action}: the transaction carries ${ids.length} stranger ids and not the account's own position`);
    });
  }
  it("control: the same pad with the position staked (own) passes both checks — the gap is the unstaked case", () => {
    for (const action of ["burn-emergency", "burn-derisk"] as const) {
      const { refusals, ids } = firstTx(action, 0n, true);
      assert.deepEqual(refusals, []);
      assert.ok(ids.includes(REAL));
    }
  });
});
