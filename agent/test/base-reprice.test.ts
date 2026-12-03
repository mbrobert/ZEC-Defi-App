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
 * RT-20261126-34 (Next up 60): the re-pricing's edges, on the red team's mempool rig (copied from
 * redteam-base-stuck-fee.test.ts: a send whose max fee is under the base fee cannot be included).
 *   • a send the market has not priced out is never re-sent;
 *   • when the OLD version mines after all (the replacement lost the race), confirm finds it by its own hash;
 *   • a replacement over `repriceMaxFeePerGasWei` is not sent.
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

async function rig(cap?: bigint) {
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
  const raws: Hex[] = [];
  const broadcasts: { nonce: number; maxFeePerGas: bigint }[] = [];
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
      raws.push(raw);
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
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: ladderFor(1.25), log: new Logger(sink.sink, "debug"), config: { ...CFG, repriceMaxFeePerGasWei: cap }, now: () => new Date(Number(chain.nowS) * 1000) });
  const valuation = async (account: Address) => {
    const ctx = await reader.readReserveContexts();
    const snap = await reader.readAccount(account, ctx, chain.blockNumber);
    const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  const landedFor = (a: Address) => oil.executed.filter((e) => e.mutate && e.account.toLowerCase() === a.toLowerCase()).length;
  const landed = () => oil.executed.filter((e) => e.mutate).length;
  return { chain, oil, dispatcher, valuation, pool, raws, execute, broadcasts, latest, mine, landed, landedFor };
}

async function sentRepay(cap?: bigint) {
  const r = await rig(cap);
  const rec = record(ACCOUNT_A, "repay", "repay", 1.15);
  const first = await r.dispatcher.dispatch({ record: rec, valuation: await r.valuation(ACCOUNT_A) });
  assert.equal(first.status, "SENT", JSON.stringify(first));
  const hash = (first as { txHash: Hex }).txHash;
  return { r, sent: { ...rec, status: "SENT" as const, txHash: hash, sentNonce: 0 }, hash };
}

describe("RT-20261126-34: re-pricing a priced-out send", () => {
  it("a send the market has not priced out is left as it is", async () => {
    const { r, sent, hash } = await sentRepay();
    const c = await r.dispatcher.confirm(sent);
    assert.deepEqual(c, { status: "SENT", txHash: hash });
    assert.equal(r.broadcasts.length, 1, "nothing re-sent");
  });

  it("the replacement loses the race: the old version mines, and confirm judges ITS receipt", async () => {
    const { r, sent, hash } = await sentRepay();
    r.chain.gasPrice *= 3n;
    const c = await r.dispatcher.confirm(sent);
    assert.equal(c.status, "SENT");
    const next = (c as { txHash: Hex }).txHash;
    assert.notEqual(next, hash, "re-priced under a new hash");
    assert.equal(r.broadcasts.length, 2);
    assert.equal(r.broadcasts[1].nonce, 0, "same nonce");
    assert.ok(r.broadcasts[1].maxFeePerGas >= r.chain.gasPrice, "a fee that can be included");
    // The old raw mines instead of the replacement (a sequencer that took it before the replacement arrived).
    r.pool.delete(0);
    await r.execute(r.raws[0]);
    const done = await r.dispatcher.confirm({ ...sent, txHash: next });
    assert.equal(done.status, "CONFIRMED", JSON.stringify(done));
    assert.equal((done as { txHash: Hex }).txHash, hash, "the version that mined is the one confirmed");
    assert.equal(r.landedFor(ACCOUNT_A), 1);
  });

  it("a replacement over the keeper's fee cap is not sent", async () => {
    const { r, sent, hash } = await sentRepay(1_500_000n);
    r.chain.gasPrice *= 3n;
    const c = await r.dispatcher.confirm(sent);
    assert.deepEqual(c, { status: "SENT", txHash: hash });
    assert.equal(r.broadcasts.length, 1, "nothing re-sent over the cap");
  });
});
