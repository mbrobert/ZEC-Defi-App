/**
 * RT-20261126-34, fresh-eyes review of 129002f. The node here forwards to a sequencer whose pool enforces the
 * replacement rule (a send at a held nonce must offer at least 110 % of BOTH the held max fee and the held tip, or it
 * is "replacement transaction underpriced"), and `poolVisible` says whether the node's own pending count and
 * transaction reads show it: Base's public node keeps nothing in its own pool, so pending == latest while a send
 * waits at the sequencer.
 *
 * Finding 1: on such a node the replay guard reads "never reached the node" and re-plans; the re-send at the same nonce
 * went out at viem's current fees, not raised over the held version — "underpriced" for ever, an uncounted wait.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, numberToHex, parseTransaction, type Hex } from "viem";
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

function rig(opts: { poolVisible: boolean; repriceMaxFeePerGasWei?: bigint }) {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  /** The sequencer's pool: one held send per nonce. */
  const seq = new Map<number, Hex>();
  const log: string[] = [];
  const answer = { lose: false };
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
      let n = latest();
      if (opts.poolVisible && String(p[1]) === "pending") while (seq.has(n)) n += 1;
      return `0x${n.toString(16)}`;
    }
    if (args.method === "eth_getTransactionByHash") {
      if (!opts.poolVisible) return null;
      for (const raw of seq.values()) {
        if (keccak256(raw).toLowerCase() !== String(p[0]).toLowerCase()) continue;
        const tx = parseTransaction(raw);
        return { hash: keccak256(raw), from: KEEPER, to: tx.to, nonce: numberToHex(tx.nonce ?? 0), input: tx.data ?? "0x", value: "0x0", gas: numberToHex(tx.gas ?? 0n), maxFeePerGas: numberToHex(tx.maxFeePerGas ?? 0n), maxPriorityFeePerGas: numberToHex(tx.maxPriorityFeePerGas ?? 0n), type: "0x2", chainId: numberToHex(base.id), blockNumber: null, blockHash: null, transactionIndex: null, accessList: [], v: "0x0", yParity: "0x0", r: numberToHex(1n, { size: 32 }), s: numberToHex(1n, { size: 32 }) };
      }
      return null;
    }
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const tx = parseTransaction(raw);
      const n = tx.nonce ?? 0;
      if (n < latest()) throw new Error("nonce too low");
      const held = seq.get(n);
      if (held) {
        if (keccak256(held) === keccak256(raw)) throw new Error("already known");
        const h = parseTransaction(held);
        if (tx.maxFeePerGas! * 10n < h.maxFeePerGas! * 11n || tx.maxPriorityFeePerGas! * 10n < h.maxPriorityFeePerGas! * 11n) {
          log.push(`underpriced nonce ${n} fee=${tx.maxFeePerGas} tip=${tx.maxPriorityFeePerGas}`);
          throw new Error("replacement transaction underpriced");
        }
      }
      seq.set(n, raw);
      if (answer.lose) {
        answer.lose = false;
        throw new Error("request timed out after relay");
      }
      return keccak256(raw);
    }
    return orig(args as never);
  };
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const config = { ...CFG, ...(opts.repriceMaxFeePerGasWei !== undefined ? { repriceMaxFeePerGasWei: opts.repriceMaxFeePerGasWei } : {}) };
  const dispatcher = () => new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: ladderFor(1.25), log: new Logger(memorySink().sink, "debug"), config, now: () => new Date(Number(chain.nowS) * 1000) });
  const valuation = async () => {
    const ctx = await reader.readReserveContexts();
    const v = evaluateSnapshot(await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber), { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  const heldAt = (n: number) => {
    const raw = seq.get(n);
    return raw ? { hash: keccak256(raw), ...parseTransaction(raw) } : null;
  };
  return { chain, seq, log, answer, dispatcher, valuation, heldAt };
}

describe("RT-20261126-34 review: a re-send at a nonce whose earlier version is known is priced over it", () => {
  it("pool-less node: a lost-answer send the base fee priced out is replaced at the same nonce, not 'underpriced' for ever", async () => {
    const r = rig({ poolVisible: false });
    const d = r.dispatcher();
    let rec = record();
    const persist = async (i: { nonce?: number; txHash?: Hex }) => {
      rec = { ...rec, sentNonce: i.nonce, sentTxHash: i.txHash };
    };
    r.answer.lose = true;
    const first = await d.dispatch({ record: rec, valuation: await r.valuation(), persistBeforeSend: persist });
    assert.equal(first.status, "FAILED");
    const held0 = r.heldAt(0)!;
    r.chain.gasPrice *= 3n; // the base fee is now past the held send's max fee
    assert.ok(held0.maxFeePerGas! < r.chain.gasPrice);
    const res = await d.dispatch({ record: { ...rec, status: "FAILED" }, valuation: await r.valuation(), persistBeforeSend: persist });
    assert.equal(res.status, "SENT", `${JSON.stringify(res)} · ${r.log.join(" | ")}`);
    const held = r.heldAt(0)!;
    assert.notEqual(held.hash, held0.hash, "the held version was replaced");
    assert.ok(held.maxFeePerGas! >= r.chain.gasPrice, "the replacement is includable");
    assert.ok(held.maxFeePerGas! * 10n >= held0.maxFeePerGas! * 11n, "max fee ≥ 110 % of the replaced version");
    assert.ok(held.maxPriorityFeePerGas! * 10n >= held0.maxPriorityFeePerGas! * 11n, "tip ≥ 110 % of the replaced version");
    assert.equal(r.log.length, 0, `no underpriced answers: ${r.log.join(" | ")}`);
  });

  it("pool-less node: each further rise is answered by a replacement over the version before it", async () => {
    const r = rig({ poolVisible: false });
    const d = r.dispatcher();
    let rec = record();
    const persist = async (i: { nonce?: number; txHash?: Hex }) => {
      rec = { ...rec, sentNonce: i.nonce, sentTxHash: i.txHash };
    };
    r.answer.lose = true;
    await d.dispatch({ record: rec, valuation: await r.valuation(), persistBeforeSend: persist });
    for (let i = 0; i < 3; i++) {
      r.chain.gasPrice *= 3n;
      const before = r.heldAt(0)!;
      r.answer.lose = true;
      await d.dispatch({ record: { ...rec, status: "FAILED" }, valuation: await r.valuation(), persistBeforeSend: persist });
      const after = r.heldAt(0)!;
      assert.notEqual(after.hash, before.hash, `round ${i}: replaced · ${r.log.join(" | ")}`);
      assert.ok(after.maxFeePerGas! >= r.chain.gasPrice, `round ${i}: includable`);
    }
    assert.equal(r.log.length, 0, r.log.join(" | "));
  });

  it("a bump that would pass repriceMaxFeePerGasWei goes out at the current fees instead (a truly dropped send is still re-sent)", async () => {
    const r = rig({ poolVisible: false, repriceMaxFeePerGasWei: 1n });
    const d = r.dispatcher();
    let rec = record();
    const persist = async (i: { nonce?: number; txHash?: Hex }) => {
      rec = { ...rec, sentNonce: i.nonce, sentTxHash: i.txHash };
    };
    r.answer.lose = true;
    await d.dispatch({ record: rec, valuation: await r.valuation(), persistBeforeSend: persist });
    r.seq.clear(); // the sequencer dropped it
    const res = await d.dispatch({ record: { ...rec, status: "FAILED" }, valuation: await r.valuation(), persistBeforeSend: persist });
    assert.equal(res.status, "SENT", JSON.stringify(res));
  });
});
