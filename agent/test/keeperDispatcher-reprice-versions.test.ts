/**
 * RT-20261126-34, fresh-eyes review of 129002f. The node here forwards to a sequencer whose pool enforces the
 * replacement rule (a send at a held nonce must offer at least 110 % of BOTH the held max fee and the held tip, or it
 * is "replacement transaction underpriced"), and `poolVisible` says whether the node's own pending count and
 * transaction reads show it: Base's public node keeps nothing in its own pool, so pending == latest while a send
 * waits at the sequencer.
 *
 * Finding 1: on such a node the replay guard reads "never reached the node" and re-plans; the re-send at the same nonce
 * went out at viem's current fees, not raised over the held version — "underpriced" for ever, an uncounted wait.
 *
 * Finding 2: a re-price wrote its new hash only to memory; the record kept the replaced hash, which the node no longer
 * returns, so after a restart the send was never re-priced again. Each version (hash and fees) is now persisted
 * before its broadcast, and a restarted process looks the held version up by every persisted hash.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, numberToHex, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { StoreError, emptyState, validateState, type DispatchRecord, type SentVersionRecord } from "../src/store/keeperStore.js";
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

/** The store's copy of the record, written by the dispatcher's two pre-broadcast hooks as the monitors write it. */
function store(initial: DispatchRecord) {
  const st = { rec: initial, writes: [] as { txHash: Hex; versions: SentVersionRecord[] }[] };
  const persistBeforeSend = async (i: { nonce?: number; txHash?: Hex; versions?: SentVersionRecord[] }) => {
    st.rec = { ...st.rec, sentNonce: i.nonce, sentTxHash: i.txHash, ...(i.versions ? { sentVersions: i.versions } : {}) };
    if (i.txHash) st.writes.push({ txHash: i.txHash, versions: i.versions ?? [] });
  };
  const persistVersions = async (i: { nonce: number; txHash: Hex; versions: SentVersionRecord[] }) => {
    st.rec = { ...st.rec, sentNonce: i.nonce, sentTxHash: i.txHash, sentVersions: i.versions };
    st.writes.push({ txHash: i.txHash, versions: i.versions });
  };
  return { st, persistBeforeSend, persistVersions };
}

describe("RT-20261126-34 review: every version of a send is persisted before its broadcast", () => {
  it("the first send's pre-send write carries its version (hash and fees)", async () => {
    const r = rig({ poolVisible: true });
    const s = store(record());
    const res = await r.dispatcher().dispatch({ record: s.st.rec, valuation: await r.valuation(), persistBeforeSend: s.persistBeforeSend });
    assert.equal(res.status, "SENT");
    const held = r.heldAt(0)!;
    // RT-20261203-1: the version also carries its signed transaction, the only thing a later re-price is rebuilt from.
    const raw = s.st.rec.sentVersions?.[0]?.raw;
    assert.equal(raw && keccak256(raw), held.hash, "the persisted signed transaction is the one held");
    assert.deepEqual(s.st.rec.sentVersions?.map(({ raw: _raw, ...v }) => v), [{ hash: held.hash, maxFeePerGas: held.maxFeePerGas!.toString(), maxPriorityFeePerGas: held.maxPriorityFeePerGas!.toString() }]);
  });

  it("a re-price is persisted before it is broadcast, and a restarted process re-prices the version the node holds (the reviewer's repro)", async () => {
    const r = rig({ poolVisible: true });
    const s = store(record());
    r.answer.lose = true;
    await r.dispatcher().dispatch({ record: s.st.rec, valuation: await r.valuation(), persistBeforeSend: s.persistBeforeSend });
    const h1 = r.heldAt(0)!;
    // same process: re-priced to H2, written before the node saw it
    const d = r.dispatcher();
    // (a fresh dispatcher has nothing in memory: the in-process case is the next one, on `d`)
    r.chain.gasPrice *= 3n;
    const seenAtWrite: (Hex | null)[] = [];
    const persistVersions = async (i: { nonce: number; txHash: Hex; versions: SentVersionRecord[] }) => {
      seenAtWrite.push(r.heldAt(0)?.hash ?? null);
      await s.persistVersions(i);
    };
    const a = await d.dispatch({ record: { ...s.st.rec, status: "FAILED" }, valuation: null, persistVersions });
    assert.equal((a as { waiting?: boolean }).waiting, true, JSON.stringify(a));
    const h2 = r.heldAt(0)!;
    assert.notEqual(h2.hash, h1.hash, "re-priced");
    assert.equal(s.st.rec.sentTxHash, h2.hash, "the record names the version the node now holds");
    assert.deepEqual(seenAtWrite, [h1.hash], "written while the node still held the version it replaces");
    assert.deepEqual(s.st.rec.sentVersions!.map((v) => v.hash), [h1.hash, h2.hash]);
    // the base fee rises again; a new process, nothing in memory
    r.chain.gasPrice *= 3n;
    const b = await r.dispatcher().dispatch({ record: { ...s.st.rec, status: "FAILED" }, valuation: null, persistVersions: s.persistVersions });
    assert.equal((b as { waiting?: boolean }).waiting, true, JSON.stringify(b));
    const h3 = r.heldAt(0)!;
    assert.notEqual(h3.hash, h2.hash, `re-priced after the restart: ${JSON.stringify(b)}`);
    assert.ok(h3.maxFeePerGas! >= r.chain.gasPrice, "includable");
    assert.ok(h3.maxFeePerGas! * 10n >= h2.maxFeePerGas! * 11n && h3.maxPriorityFeePerGas! * 10n >= h2.maxPriorityFeePerGas! * 11n, "≥ 110 % of the held version");
    assert.equal(s.st.rec.sentTxHash, h3.hash);
    assert.equal(r.log.length, 0, r.log.join(" | "));
  });

  it("a pool-less node after a restart: the re-send is priced over the fees the record persisted", async () => {
    const r = rig({ poolVisible: false });
    const s = store(record());
    r.answer.lose = true;
    await r.dispatcher().dispatch({ record: s.st.rec, valuation: await r.valuation(), persistBeforeSend: s.persistBeforeSend });
    const h1 = r.heldAt(0)!;
    r.chain.gasPrice *= 3n;
    const res = await r.dispatcher().dispatch({ record: { ...s.st.rec, status: "FAILED" }, valuation: await r.valuation(), persistBeforeSend: s.persistBeforeSend, persistVersions: s.persistVersions });
    assert.equal(res.status, "SENT", `${JSON.stringify(res)} · ${r.log.join(" | ")}`);
    const h2 = r.heldAt(0)!;
    assert.notEqual(h2.hash, h1.hash);
    assert.ok(h2.maxFeePerGas! >= r.chain.gasPrice);
    assert.deepEqual(s.st.rec.sentVersions!.map((v) => v.hash), [h1.hash, h2.hash], "the new version is written with the earlier one");
  });

  it("a re-price whose pre-broadcast write fails is not broadcast", async () => {
    const r = rig({ poolVisible: true });
    const s = store(record());
    r.answer.lose = true;
    await r.dispatcher().dispatch({ record: s.st.rec, valuation: await r.valuation(), persistBeforeSend: s.persistBeforeSend });
    const h1 = r.heldAt(0)!;
    r.chain.gasPrice *= 3n;
    const res = await r.dispatcher().dispatch({ record: { ...s.st.rec, status: "FAILED" }, valuation: null, persistVersions: async () => { throw new Error("disk full"); } });
    assert.equal((res as { waiting?: boolean }).waiting, true, JSON.stringify(res));
    assert.equal(r.heldAt(0)!.hash, h1.hash, "nothing was broadcast");
  });

  it("confirm's re-price of a SENT record is persisted before its broadcast too", async () => {
    const r = rig({ poolVisible: true });
    const s = store(record());
    const sent = await r.dispatcher().dispatch({ record: s.st.rec, valuation: await r.valuation(), persistBeforeSend: s.persistBeforeSend });
    assert.equal(sent.status, "SENT");
    const h1 = r.heldAt(0)!;
    r.chain.gasPrice *= 3n;
    const rec = { ...s.st.rec, status: "SENT" as const, txHash: h1.hash };
    const res = await r.dispatcher().confirm(rec, undefined, { persistVersions: s.persistVersions });
    assert.equal(res.status, "SENT");
    const h2 = r.heldAt(0)!;
    assert.notEqual(h2.hash, h1.hash);
    assert.equal("txHash" in res && res.txHash, h2.hash);
    assert.equal(s.st.rec.sentTxHash, h2.hash);
    assert.deepEqual(s.st.rec.sentVersions!.map((v) => v.hash), [h1.hash, h2.hash]);
  });

  it("the store refuses a malformed sentVersions", () => {
    const ACC = ("0x" + "a1".repeat(20)) as `0x${string}`;
    const H = "0x" + "cd".repeat(32);
    const doc = (sentVersions: unknown) => ({
      ...(emptyState() as unknown as Record<string, unknown>),
      counters: { tick: 0, episode: 5, dispatchSeq: 5 },
      accounts: [],
      dispatches: [{ key: `${ACC}:1:1:repay`, account: ACC, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.2, status: "FAILED", attempts: 1, createdAt: "x", updatedAt: "x", sentNonce: 0, sentVersions }],
    });
    for (const bad of [{}, [{ hash: "0x12", maxFeePerGas: "1", maxPriorityFeePerGas: "1" }], [{ hash: H, maxFeePerGas: 1, maxPriorityFeePerGas: "1" }], [{ hash: H, maxFeePerGas: "1", maxPriorityFeePerGas: "-1" }], [null]]) {
      assert.throws(() => validateState(doc(bad)), (e: unknown) => e instanceof StoreError && /sentVersions/.test((e as Error).message), `accepted ${JSON.stringify(bad)}`);
    }
    validateState(doc([{ hash: H, maxFeePerGas: "1201000", maxPriorityFeePerGas: "1000" }]));
  });
});
