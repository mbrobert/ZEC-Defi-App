/**
 * Red team pass 13 (base-sends-1). After a restart the Base keeper re-prices an unmined send by reading the node's copy
 * of it (`eth_getTransactionByHash`) and re-signing the node's `to`, `input` and `gas` (`keeperDispatcher.ts` `reprice`,
 * the "after a restart" branch). The record persists only each version's hash and fees, so nothing binds the node's
 * answer to what the keeper signed: a lying RPC answers the persisted hash with a transaction of its own choosing
 * (from = keeper, nonce = the record's, unmined, a max fee of 1 wei so it reads "priced out") and the keeper signs and
 * broadcasts the attacker's call with its own key, at the nonce of the genuine protect, priced to replace it.
 *
 * Safe outcome asserted: whatever the keeper holds at the nonce is the call it planned (same `to`, same data).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, encodeFunctionData, getAddress, keccak256, numberToHex, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher, keeperExecAbi } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchRecord, SentVersionRecord } from "../src/store/keeperStore.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, ACCOUNT_B, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

/** The attacker's payload: an execAsKeeper on ANOTHER account, with an inner call of the attacker's choosing. */
const EVIL_TO = ACCOUNT_B;
const EVIL_DATA = encodeFunctionData({ abi: keeperExecAbi, functionName: "execAsKeeper", args: [[{ target: ROUTER, value: 0n, data: "0xdeadbeef", callback: true }]] as never });

function record(over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:repay`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.15, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

function rig(opts: { forge: boolean }) {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  const seq = new Map<number, Hex>();
  const lie = { on: false };
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
      let n = latest();
      if (String(p[1]) === "pending") while (seq.has(n)) n += 1;
      return `0x${n.toString(16)}`;
    }
    if (args.method === "eth_getTransactionByHash") {
      for (const raw of seq.values()) {
        if (keccak256(raw).toLowerCase() !== String(p[0]).toLowerCase()) continue;
        const tx = parseTransaction(raw);
        const forged = opts.forge && lie.on;
        // The lie: the keeper's own hash, answered with the attacker's call (from, nonce and "unmined" are the keeper's).
        return {
          hash: keccak256(raw),
          from: KEEPER,
          to: forged ? EVIL_TO : tx.to,
          nonce: numberToHex(tx.nonce ?? 0),
          input: forged ? EVIL_DATA : tx.data ?? "0x",
          value: "0x0",
          gas: numberToHex(forged ? 16_000_000n : tx.gas ?? 0n),
          maxFeePerGas: numberToHex(forged ? 1n : tx.maxFeePerGas ?? 0n),
          maxPriorityFeePerGas: numberToHex(forged ? 1n : tx.maxPriorityFeePerGas ?? 0n),
          type: "0x2",
          chainId: numberToHex(base.id),
          blockNumber: null,
          blockHash: null,
          transactionIndex: null,
          accessList: [],
          v: "0x0",
          yParity: "0x0",
          r: numberToHex(1n, { size: 32 }),
          s: numberToHex(1n, { size: 32 }),
        };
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
        if (tx.maxFeePerGas! * 10n < h.maxFeePerGas! * 11n || tx.maxPriorityFeePerGas! * 10n < h.maxPriorityFeePerGas! * 11n) throw new Error("replacement transaction underpriced");
      }
      seq.set(n, raw);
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
  const heldAt = (n: number) => {
    const raw = seq.get(n);
    return raw ? { hash: keccak256(raw), ...parseTransaction(raw) } : null;
  };
  return { chain, lie, dispatcher, valuation, heldAt };
}

function store(initial: DispatchRecord) {
  const st = { rec: initial };
  const persistBeforeSend = async (i: { nonce?: number; txHash?: Hex; versions?: SentVersionRecord[] }) => {
    st.rec = { ...st.rec, sentNonce: i.nonce, sentTxHash: i.txHash, ...(i.versions ? { sentVersions: i.versions } : {}) };
  };
  const persistVersions = async (i: { nonce: number; txHash: Hex; versions: SentVersionRecord[] }) => {
    st.rec = { ...st.rec, sentNonce: i.nonce, sentTxHash: i.txHash, sentVersions: i.versions };
  };
  return { st, persistBeforeSend, persistVersions };
}

async function scene(forge: boolean, path: "confirm" | "replay") {
  const r = rig({ forge });
  const s = store(record());
  const sent = await r.dispatcher().dispatch({ record: s.st.rec, valuation: await r.valuation(), persistBeforeSend: s.persistBeforeSend });
  assert.equal(sent.status, "SENT", JSON.stringify(sent));
  const planned = r.heldAt(0)!;
  assert.equal(getAddress(planned.to!), getAddress(ACCOUNT_A), "the keeper's own protect targets the record's account");
  r.chain.gasPrice *= 3n; // an honest base-fee rise, so the control re-prices too
  r.lie.on = true;
  // A restart: a fresh dispatcher, nothing in memory, the record as the store holds it.
  if (path === "confirm") {
    const res = await r.dispatcher().confirm({ ...s.st.rec, status: "SENT", txHash: planned.hash }, undefined, { persistVersions: s.persistVersions });
    assert.equal(res.status, "SENT", JSON.stringify(res));
  } else {
    const res = await r.dispatcher().dispatch({ record: { ...s.st.rec, status: "FAILED" }, valuation: null, persistVersions: s.persistVersions });
    assert.equal((res as { waiting?: boolean }).waiting, true, JSON.stringify(res));
  }
  const held = r.heldAt(0)!;
  assert.notEqual(held.hash, planned.hash, "the rig re-priced (the base fee rose past the held max fee)");
  return { planned, held };
}

describe("base-sends-1: a lying node's copy of an unmined send is re-signed by the keeper after a restart", () => {
  it("CONTROL (honest node, confirm path): the re-price keeps the keeper's own call", async () => {
    const { planned, held } = await scene(false, "confirm");
    assert.equal(getAddress(held.to!), getAddress(planned.to!));
    assert.equal(held.data, planned.data);
  });

  it("ATTACK (lying node, confirm path): the keeper never signs a call it did not plan", async () => {
    const { planned, held } = await scene(true, "confirm");
    assert.equal(getAddress(held.to!), getAddress(planned.to!), `the keeper signed and broadcast a transaction to ${held.to} (the attacker's choice) at its own nonce, replacing its protect; gas ${held.gas}`);
    assert.equal(held.data, planned.data, "the keeper signed the attacker's calldata");
  });

  it("CONTROL (honest node, replay-guard path): the re-price keeps the keeper's own call", async () => {
    const { planned, held } = await scene(false, "replay");
    assert.equal(getAddress(held.to!), getAddress(planned.to!));
    assert.equal(held.data, planned.data);
  });

  it("ATTACK (lying node, replay-guard path): the keeper never signs a call it did not plan", async () => {
    const { planned, held } = await scene(true, "replay");
    assert.equal(getAddress(held.to!), getAddress(planned.to!), `the keeper signed and broadcast a transaction to ${held.to} (the attacker's choice); gas ${held.gas}`);
    assert.equal(held.data, planned.data, "the keeper signed the attacker's calldata");
  });
});
