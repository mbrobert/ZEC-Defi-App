/**
 * RT-20261126-34 (triage bypass cedb472) and the RT-20261126-33 verifier's follow-up. A keeper send is signed before it
 * is broadcast, so its hash is persisted with its nonce and a send whose answer was lost can still be re-priced at its
 * nonce — by this process (in memory) or after a restart (the persisted hash, the node's copy read by it). A re-send
 * the node answers "already known", "nonce too low" or "replacement transaction underpriced" — Base's public node
 * keeps nothing in its own pool, so a send still at the sequencer reads as dropped and is re-sent — is a wait, not a
 * counted "send failed", and the version the node holds stays the one the keeper re-prices.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, numberToHex, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchRecord, SentVersionRecord } from "../src/store/keeperStore.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function record(over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:repay`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.15, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

/** The mempool rig of redteam-base-stuck-fee-lost-answer.test.ts, plus a node answer to inject and pooled-tx reads. */
function rig() {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  const pool = new Map<number, Hex>();
  const broadcasts: { nonce: number; hash: Hex; maxFeePerGas: bigint }[] = [];
  const answer = { next: null as null | "lose" | string };
  /** A node that keeps nothing in its own pool (Base's public node): pending never counts the pool. */
  const opts = { poolVisible: true };
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const pending = () => {
    let n = latest();
    if (!opts.poolVisible) return n;
    while (pool.has(n)) n += 1;
    return n;
  };
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
      return `0x${(String(p[1] ?? "latest") === "pending" ? pending() : latest()).toString(16)}`;
    }
    if (args.method === "eth_getTransactionByHash") {
      for (const raw of pool.values()) {
        if (keccak256(raw).toLowerCase() !== String(p[0]).toLowerCase()) continue;
        const tx = parseTransaction(raw);
        return { hash: keccak256(raw), from: KEEPER, to: tx.to, nonce: numberToHex(tx.nonce ?? 0), input: tx.data ?? "0x", value: "0x0", gas: numberToHex(tx.gas ?? 0n), maxFeePerGas: numberToHex(tx.maxFeePerGas ?? 0n), maxPriorityFeePerGas: numberToHex(tx.maxPriorityFeePerGas ?? 0n), type: "0x2", chainId: numberToHex(base.id), blockNumber: null, blockHash: null, transactionIndex: null, accessList: [], v: "0x0", yParity: "0x0", r: numberToHex(1n, { size: 32 }), s: numberToHex(1n, { size: 32 }) };
      }
    }
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const tx = parseTransaction(raw);
      const nonce = tx.nonce ?? 0;
      const a = answer.next;
      answer.next = null;
      if (a !== null && a !== "lose") throw new Error(a);
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      broadcasts.push({ nonce, hash: keccak256(raw), maxFeePerGas: tx.maxFeePerGas ?? 0n });
      pool.set(nonce, raw);
      if (a === "lose") throw new Error("request timed out after relay");
      return keccak256(raw);
    }
    return orig(args as never);
  };
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const dispatcher = () => new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: ladderFor(1.25), log: new Logger(memorySink().sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000) });
  const valuation = async () => {
    const ctx = await reader.readReserveContexts();
    const v = evaluateSnapshot(await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber), { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  return { chain, pool, broadcasts, answer, opts, dispatcher, valuation };
}

describe("RT-20261126-34: a send is known by hash before it is broadcast", () => {
  it("the pre-send write carries the hash of the transaction then broadcast", async () => {
    const r = rig();
    const pre: { nonce?: number; txHash?: Hex }[] = [];
    const res = await r.dispatcher().dispatch({ record: record(), valuation: await r.valuation(), persistBeforeSend: async (i) => void pre.push(i) });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.equal(pre.length, 1);
    assert.equal(pre[0]!.nonce, 0);
    assert.equal(pre[0]!.txHash, r.broadcasts[0]!.hash);
    assert.equal("txHash" in res && res.txHash, r.broadcasts[0]!.hash);
  });

  it("after a restart, the persisted hash lets the replay guard re-price a lost-answer send the base fee priced out", async () => {
    const r = rig();
    const pre: { nonce?: number; txHash?: Hex; versions?: SentVersionRecord[] }[] = [];
    r.answer.next = "lose";
    const first = await r.dispatcher().dispatch({ record: record(), valuation: await r.valuation(), persistBeforeSend: async (i) => void pre.push(i) });
    assert.equal(first.status, "FAILED");
    r.chain.gasPrice *= 3n;
    // a new process: nothing in memory, only the store's nonce, hash and (RT-20261203-1) the signed version it persisted —
    // a re-price is rebuilt from that, never from the node's copy
    const res = await r.dispatcher().dispatch({ record: record({ status: "FAILED", sentNonce: pre[0]!.nonce, sentTxHash: pre[0]!.txHash, sentVersions: pre[0]!.versions }), valuation: null });
    assert.equal(res.status, "FAILED");
    assert.equal((res as { waiting?: boolean }).waiting, true, JSON.stringify(res));
    assert.equal(r.broadcasts.length, 2, "the stuck nonce re-sent once");
    assert.equal(r.broadcasts[1]!.nonce, 0);
    assert.ok(r.broadcasts[1]!.maxFeePerGas >= r.chain.gasPrice, `re-priced to at least the base fee ${r.chain.gasPrice}: ${r.broadcasts[1]!.maxFeePerGas}`);
  });
});

describe("RT-20261126-33 verifier's follow-up: a re-send the node refuses for its nonce is a wait, not a counted failure", () => {
  for (const said of ["already known", "nonce too low", "replacement transaction underpriced"]) {
    it(`"${said}"`, async () => {
      const r = rig();
      const d = r.dispatcher();
      const pre: { nonce?: number; txHash?: Hex }[] = [];
      // the first send is out at the sequencer; the node keeps nothing in its pool, so its nonce reads as free
      const first = await d.dispatch({ record: record(), valuation: await r.valuation(), persistBeforeSend: async (i) => void pre.push(i) });
      assert.equal(first.status, "SENT");
      r.opts.poolVisible = false;
      r.answer.next = said;
      const res = await d.dispatch({ record: record({ status: "FAILED", sentNonce: 0, sentTxHash: pre[0]!.txHash }), valuation: await r.valuation(), persistBeforeSend: async (i) => void pre.push(i) });
      assert.equal(res.status, "FAILED", JSON.stringify(res));
      assert.equal((res as { waiting?: boolean }).waiting, true, `a wait, never an attempt: ${JSON.stringify(res)}`);
      assert.match((res as { error: string }).error, /already has a send out or is used/);
      // the version the node holds is still the one the keeper knows: once the pool shows it again and the base fee
      // has risen past it, the replay guard re-prices THAT send
      r.opts.poolVisible = true;
      r.chain.gasPrice *= 3n;
      const again = await d.dispatch({ record: record({ status: "FAILED", sentNonce: 0 }), valuation: null });
      assert.equal((again as { waiting?: boolean }).waiting, true, JSON.stringify(again));
      const last = r.broadcasts.at(-1)!;
      assert.equal(last.nonce, 0);
      assert.ok(last.maxFeePerGas >= r.chain.gasPrice, "re-priced");
      const firstFee = r.broadcasts[0]!.maxFeePerGas;
      assert.ok(last.maxFeePerGas * 10n >= firstFee * 11n, "at least 110 % of the version the node held");
    });
  }

  it("any other node error is still a counted send failure", async () => {
    const r = rig();
    r.answer.next = "insufficient funds for gas * price + value";
    const res = await r.dispatcher().dispatch({ record: record(), valuation: await r.valuation(), persistBeforeSend: async () => undefined });
    assert.equal(res.status, "FAILED");
    assert.notEqual((res as { waiting?: boolean }).waiting, true, JSON.stringify(res));
  });
});
