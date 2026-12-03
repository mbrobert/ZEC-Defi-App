import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, ACCOUNT_B, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

/**
 * RED TEAM RT-20261126-34 (Medium): the Base keeper never re-prices a live transaction.
 *
 * Attacker: none needed — sustained full Base blocks in a crash push the base fee past the 1.2x headroom
 * viem's default estimate gives (keeperDispatcher.ts writeContract carries no fee fields). A party able to
 * keep blocks over target makes it worse.
 *
 * Scene: account A's repay goes out at nonce 0 priced at 1.2 x baseFee + tip. The base fee triples before it
 * is included, so the sequencer holds it, unincludable. `confirm` returns SENT forever and nothing re-sends
 * nonce 0 at a higher fee; account B's emergency unwind takes nonce 1 and queues behind it. Every Base
 * protection, for every account, is frozen until the base fee falls back.
 *
 * The rig is fixM2-nonce-replay.test.ts's mempool (pending counts the pool, latest does not, a same-nonce
 * send replaces), with one change: `mine()` includes a transaction only when its maxFeePerGas covers the
 * current base fee (the mock's `gasPrice`, which it also reports as baseFeePerGas).
 *
 * Passing = the attack fails: the keeper replaces the stuck nonce at a fee that can land and B's unwind lands.
 */

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function record(account: Address, action: string, rung: string, hf: number, over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${account.toLowerCase()}:1:1:${action}`, account: account.toLowerCase() as Address, episode: 1, seq: 1, action, rung, hf, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

async function rig() {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
  cbBtcPosition(chain, ACCOUNT_B, debtForHf(1.04));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  oil.setPositions(ACCOUNT_B, [5n, 6n, 7n, 8n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);

  // The mempool, with a base-fee inclusion rule.
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const broadcasts: { nonce: number; maxFeePerGas: bigint }[] = [];
  const lose = { next: false };
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const pending = () => {
    let n = latest();
    while (pool.has(n)) n += 1;
    return n;
  };
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
      const tag = String(p[1] ?? "latest");
      return `0x${(tag === "pending" ? pending() : latest()).toString(16)}`;
    }
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const tx = parseTransaction(raw);
      const nonce = tx.nonce ?? 0;
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      broadcasts.push({ nonce, maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice ?? 0n });
      pool.set(nonce, raw); // same nonce: a replacement
      if (lose.next) {
        // The node relayed it; the answer never came back (an RPC timeout under sequencer lag).
        lose.next = false;
        throw new Error("request timed out after relay");
      }
      return keccak256(raw);
    }
    return orig(args as never);
  };
  // In nonce order; a transaction whose fee cap is under the base fee cannot be included, and blocks every later nonce.
  const mine = async () => {
    for (let n = latest(); pool.has(n); n = latest()) {
      const raw = pool.get(n)!;
      const tx = parseTransaction(raw);
      const cap = tx.maxFeePerGas ?? tx.gasPrice ?? 0n;
      if (cap < chain.gasPrice) return;
      pool.delete(n);
      await execute(raw);
    }
  };

  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const sink = memorySink();
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: ladderFor(1.25), log: new Logger(sink.sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000) });
  const valuation = async (account: Address) => {
    const ctx = await reader.readReserveContexts();
    const snap = await reader.readAccount(account, ctx, chain.blockNumber);
    const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  const landedFor = (a: Address) => oil.executed.filter((e) => e.mutate && e.account.toLowerCase() === a.toLowerCase()).length;
  const landed = () => oil.executed.filter((e) => e.mutate).length;
  return { chain, oil, dispatcher, valuation, pool, broadcasts, latest, mine, landed, landedFor, lose };
}

/** Five keeper ticks: A (FAILED with its pre-send nonce, as the monitor resumes it) is re-dispatched; B as in the proof. */
async function runTicks(r: Awaited<ReturnType<typeof rig>>, recA: DispatchRecord) {
  let a = recA;
  let b = null as DispatchRecord | null;
  const preA: { nonce?: number }[] = [];
  const pre: { nonce?: number }[] = [];
  const outcomes: string[] = [];
  for (let tick = 0; tick < 5; tick++) {
    if (a.status === "SENT") {
      const c = await r.dispatcher.confirm(a);
      a = { ...a, status: c.status as DispatchRecord["status"], txHash: ("txHash" in c ? c.txHash : undefined) ?? a.txHash };
    } else if (a.status === "FAILED") {
      const c = await r.dispatcher.dispatch({ record: a, valuation: null, persistBeforeSend: async (i) => void preA.push(i) });
      outcomes.push(`A:${c.status}:${"error" in c ? c.error : "reason" in c ? (c as { reason: string }).reason : ""}`);
      a = { ...a, status: c.status as DispatchRecord["status"], txHash: ("txHash" in c ? c.txHash : undefined) ?? a.txHash, sentNonce: preA.length ? preA[preA.length - 1].nonce : a.sentNonce };
    }
    if (b === null) {
      const fresh = record(ACCOUNT_B, "emergency-unwind", "emergency", 1.04);
      const res = await r.dispatcher.dispatch({ record: fresh, valuation: await r.valuation(ACCOUNT_B), persistBeforeSend: async (i) => void pre.push(i) });
      b = { ...fresh, status: res.status as DispatchRecord["status"], txHash: "txHash" in res ? res.txHash : undefined, sentNonce: pre[pre.length - 1]?.nonce };
    } else if (b.status === "SENT") {
      const c = await r.dispatcher.confirm(b);
      b = { ...b, status: c.status as DispatchRecord["status"], txHash: ("txHash" in c ? c.txHash : undefined) ?? b.txHash };
    }
    await r.mine();
    r.chain.blockNumber += 1n;
  }
  return { a, b: b!, outcomes };
}

/** A's repay is relayed at nonce 0 but its send answer is lost (FAILED, sentNonce 0 persisted, no hash); then the base fee rises. */
async function scene(mult: bigint) {
  const r = await rig();
  const recA = record(ACCOUNT_A, "repay", "repay", 1.15);
  const pre: { nonce?: number }[] = [];
  r.lose.next = true;
  const first = await r.dispatcher.dispatch({ record: recA, valuation: await r.valuation(ACCOUNT_A), persistBeforeSend: async (i) => void pre.push(i) });
  assert.equal(first.status, "FAILED", JSON.stringify(first));
  assert.equal(pre[0]?.nonce, 0, "premise: the pre-send nonce 0 was persisted");
  assert.equal(r.broadcasts.length, 1);
  assert.equal(r.pool.has(0), true, "premise: nonce 0 is in the node's pool");
  r.chain.gasPrice *= mult;
  const { a, b, outcomes } = await runTicks(r, { ...recA, status: "FAILED", error: String((first as { error?: string }).error), sentNonce: 0 });
  const trail = r.broadcasts.map((x) => `nonce ${x.nonce} @ maxFee ${x.maxFeePerGas}`).join(", ");
  return { r, a, b, trail, outcomes };
}

describe("RT-20261126-34 bypass (triage verifier): a priced-out send whose send answer was lost is never re-priced", () => {
  it("control: base fee unchanged — A's relayed repay mines and B's emergency unwind lands", async () => {
    const { r, b } = await scene(1n);
    assert.equal(b.status, "CONFIRMED", JSON.stringify(b));
    assert.ok(r.landedFor(ACCOUNT_A) >= 1, "control: A's repay lands");
    assert.equal(r.landedFor(ACCOUNT_B), 1, "control: B's unwind lands");
  });

  it("base fee triples after the lost-answer send — nonce 0 is re-sent at a fee that can be included", async () => {
    const { r, a, trail, outcomes } = await scene(3n);
    const replaced = r.broadcasts.some((x) => x.nonce === 0 && x.maxFeePerGas >= r.chain.gasPrice);
    assert.ok(replaced, `attacker achieved: nonce 0 never re-sent at >= base fee ${r.chain.gasPrice} (broadcasts: ${trail}); A is ${a.status}; A's resumes: ${outcomes.join(" | ")}`);
  });

  it("base fee triples after the lost-answer send — B's emergency unwind (HF 1.04) still lands", async () => {
    const { r, b, trail } = await scene(3n);
    assert.equal(r.landedFor(ACCOUNT_B), 1, `attacker achieved: B's emergency unwind is frozen behind A's lost, underpriced nonce 0 — B is ${b.status} (broadcasts: ${trail})`);
  });
});
