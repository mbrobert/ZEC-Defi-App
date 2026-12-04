/**
 * RT-20261126-34, third triage bypass (independent verifier, 2026-12-03). Passing = the attack fails.
 *
 * Review W9-R2 says two re-prices of one nonce never race, and `heldSendsFromStore` MERGES versions. But a record's OWN
 * re-price (`confirm` / the replay guard → `reprice(..., persist, queued = false)`) reads the fees, signs and computes
 * the versions to write OUTSIDE the send queue, and its write is HealthMonitor.preVersion — `store.updateDispatch`
 * with `sentVersions: info.versions`, an OVERWRITE. Meanwhile another record's confirm runs `repriceHeldBelow` inside
 * the queue and re-prices the same nonce through the merge. When the merge's write is in flight (its fsync) as the
 * owner's overwrite is queued behind it, and the two read fees one block apart:
 *   - the other record's version V2b is merged onto the record and broadcast — the node holds it;
 *   - the owner's write then lands as [V0, V2a] — V2b is gone from disk;
 *   - V2a goes out after V2b and is refused ("replacement transaction underpriced": < 110 % of V2b).
 * After a restart the record names V0 and V2a, the node holds only V2b, and `reprice` finds neither — so when the base
 * fee climbs past V2b, nonce 0 is never re-priced again and every later keeper nonce queues behind it: the row's own
 * failure. The rig is reprice-held-below.test.ts's, with go-ethereum's replacement rule (PriceBump 10) on the pool and
 * a store whose write can be held in flight (an fsync).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS, accountCreatedEvent } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import { heldSendsFromStore } from "../src/dispatch/heldSends.js";
import type { PersistSentVersions } from "../src/dispatch/types.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const DCFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };
const MCFG: MonitorConfig = {
  concurrency: 1,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: 0n,
  unknownEscalationStreak: 2,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 5_000,
  maxRecordStalls: 3,
  maxRungRefires: 2,
  clockDriftMaxS: 120,
};
const bump = (x: bigint) => x + (x + 9n) / 10n;

function rig() {
  const chain = newMockChain();
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15)); // the repay rung (1.16) on ladderFor(1.25)
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);

  // The store, in memory; its write (the fsync) can be held in flight once.
  const store = new KeeperStore("/oilskin-redteam-memory-store.json");
  const hold: { armed: boolean; entered?: () => void; release?: Promise<void> } = { armed: false };
  {
    const x = store as unknown as Record<string, unknown>;
    x.state = emptyState();
    x.locked = true;
    x.persist = async () => {
      if (!hold.armed) return;
      hold.armed = false;
      hold.entered?.();
      await hold.release;
    };
    x.assertLockOurs = async () => undefined;
    x.assertUntampered = async () => undefined;
  }

  // The M-2 mempool with the base-fee inclusion rule and go-ethereum's replacement rule (PriceBump 10, both fees).
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const broadcasts: { nonce: number; maxFeePerGas: bigint; hash: Hex; refused?: string }[] = [];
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
    if (args.method === "eth_getTransactionByHash") {
      const h = String(p[0]).toLowerCase();
      for (const [n, raw] of pool) {
        if (keccak256(raw).toLowerCase() !== h) continue;
        const tx = parseTransaction(raw);
        return { hash: h, from: KEEPER, to: tx.to ?? null, nonce: `0x${n.toString(16)}`, input: tx.data ?? "0x", value: "0x0", gas: `0x${(tx.gas ?? 0n).toString(16)}`, maxFeePerGas: `0x${(tx.maxFeePerGas ?? 0n).toString(16)}`, maxPriorityFeePerGas: `0x${(tx.maxPriorityFeePerGas ?? 0n).toString(16)}`, type: "0x2", chainId: "0x2105", blockNumber: null, blockHash: null, transactionIndex: null, accessList: [], v: "0x0", yParity: "0x0", r: "0x1", s: "0x1" };
      }
    }
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const tx = parseTransaction(raw);
      const nonce = tx.nonce ?? 0;
      const hash = keccak256(raw);
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      const held = pool.get(nonce);
      if (held) {
        const h = parseTransaction(held);
        if (keccak256(held) === hash) throw new Error("already known");
        if ((tx.maxFeePerGas ?? 0n) < bump(h.maxFeePerGas ?? 0n) || (tx.maxPriorityFeePerGas ?? 0n) < bump(h.maxPriorityFeePerGas ?? 0n)) {
          broadcasts.push({ nonce, maxFeePerGas: tx.maxFeePerGas ?? 0n, hash, refused: "underpriced" });
          throw new Error("replacement transaction underpriced");
        }
      }
      broadcasts.push({ nonce, maxFeePerGas: tx.maxFeePerGas ?? 0n, hash });
      pool.set(nonce, raw);
      return hash;
    }
    return orig(args as never);
  };
  /** One block: nonce 0 mines when its max fee covers the base fee (only nonce 0: the scene's question). */
  const mine0 = async () => {
    const raw = pool.get(0);
    if (!raw || latest() !== 0) return;
    if ((parseTransaction(raw).maxFeePerGas ?? 0n) < chain.gasPrice) return;
    pool.delete(0);
    await execute(raw);
  };

  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const now = () => new Date(Number(chain.nowS) * 1000);
  // As keeper.ts wires it.
  const makeDispatcher = () => new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: ladderFor(1.25), log: new Logger(memorySink().sink, "debug"), config: DCFG, now, heldSends: heldSendsFromStore(store, now) });
  let dispatcher = makeDispatcher();
  const monitor = new HealthMonitor({
    reader,
    discovery: new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
    store,
    ladder: ladderFor(1.25),
    entryHf: null,
    dispatcher,
    log: new Logger(memorySink().sink, "debug"),
    config: MCFG,
    now,
    onEscalate: () => undefined,
    onFatal: (e) => {
      throw e;
    },
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  /** HealthMonitor.preVersion, verbatim: the record's own re-price is written by an overwrite. */
  const preVersion = (key: string): PersistSentVersions => async (info) => {
    await store.updateDispatch(key, { sentNonce: info.nonce, sentTxHash: info.txHash, sentVersions: info.versions }, now());
  };
  return { chain, store, hold, pool, broadcasts, latest, mine0, monitor, preVersion, wallet, restart: () => (dispatcher = makeDispatcher()), dispatcher: () => dispatcher };
}

/** The repay at nonce 0, priced out by a tripled base fee; a later keeper send (another record) held at nonce 1. */
async function scene(r: ReturnType<typeof rig>) {
  await r.monitor.tick(new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } }).beginTick());
  r.chain.gasPrice *= 3n; // full blocks
  await r.mine0();
  r.chain.blockNumber += 1n;
  r.chain.nowS += 30n;
  const repay = r.store.listDispatches({ account: ACCOUNT_A }).find((d) => d.rung === "repay")!;
  assert.equal(repay.status, "SENT", "premise: the repay is out");
  assert.equal(repay.sentNonce, 0, "premise: at nonce 0");
  assert.equal(r.pool.has(0), true, "premise: nonce 0 is held, priced out");
  // A later keeper send — another record's — held at nonce 1, behind nonce 0.
  const raw1 = (await r.wallet.signTransaction({ to: ROUTER, data: "0x", value: 0n, nonce: 1, gas: 21_000n, type: "eip1559", maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 10n ** 9n, account: r.wallet.account!, chain: base } as never)) as Hex;
  r.pool.set(1, raw1);
  const other: DispatchRecord = { ...repay, key: `${repay.key}:other`, sentNonce: 1, sentTxHash: keccak256(raw1), txHash: keccak256(raw1), sentVersions: [{ hash: keccak256(raw1), maxFeePerGas: (10n ** 12n).toString(), maxPriorityFeePerGas: (10n ** 9n).toString() }] };
  await r.store.mutate((s) => void s.dispatches.push(other));
  return { repay, other };
}

/** After a restart the base fee climbs past whatever nonce 0 now offers: does the keeper still re-price it? */
async function afterRestart(r: ReturnType<typeof rig>, repayKey: string, otherKey: string) {
  r.restart();
  r.chain.gasPrice *= 3n;
  for (let i = 0; i < 5 && r.latest() === 0; i++) {
    const rec = (k: string) => r.store.listDispatches({ account: ACCOUNT_A }).find((d) => d.key === k)!;
    await r.dispatcher().confirm(rec(repayKey), undefined, { persistVersions: r.preVersion(repayKey) });
    await r.dispatcher().confirm(rec(otherKey));
    await r.mine0();
    r.chain.blockNumber += 1n;
    r.chain.nowS += 30n;
  }
}

describe("RT-20261126-34 bypass (triage verifier 3): an owner's re-price overwrites the version another record's re-price wrote", () => {
  it("control: the two re-prices one after the other — after a restart nonce 0 is re-priced again and mines", async () => {
    const r = rig();
    const { repay, other } = await scene(r);
    await r.dispatcher().confirm(repay, undefined, { persistVersions: r.preVersion(repay.key) });
    r.chain.gasPrice = (r.chain.gasPrice * 102n) / 100n; // the next block
    await r.dispatcher().confirm(other);
    await afterRestart(r, repay.key, other.key);
    assert.ok(r.latest() >= 1, `nonce 0 mined after the restart (latest ${r.latest()})`);
  });

  it("the two re-prices at once (the merge's write in flight as the owner's overwrite queues) — after a restart nonce 0 is still re-priced and mines", async () => {
    const r = rig();
    const { repay, other } = await scene(r);
    let otherConfirm: Promise<unknown> = Promise.resolve();
    // The owner's own re-price: fees read, V2a signed, its versions computed — then its write is queued while the
    // other record's merge write is in flight. That other path read the fees a block later (base fee +2 %).
    const ownWrite: PersistSentVersions = async (info) => {
      r.chain.gasPrice = (r.chain.gasPrice * 102n) / 100n;
      let release!: () => void;
      r.hold.release = new Promise<void>((res) => (release = res));
      const entered = new Promise<void>((res) => (r.hold.entered = res));
      r.hold.armed = true;
      otherConfirm = r.dispatcher().confirm(other);
      await entered; // the merge's write is in flight
      const w = r.preVersion(repay.key)(info); // HealthMonitor.preVersion, queued behind it
      release();
      await w;
    };
    await r.dispatcher().confirm(repay, undefined, { persistVersions: ownWrite });
    await otherConfirm;

    const held = r.pool.get(0)!;
    const onRecord = (r.store.listDispatches({ account: ACCOUNT_A }).find((d) => d.key === repay.key)!.sentVersions ?? []).map((v) => v.hash.toLowerCase());
    const heldOnRecord = onRecord.includes(keccak256(held).toLowerCase());
    await afterRestart(r, repay.key, other.key);
    assert.ok(
      r.latest() >= 1,
      `nonce 0 is never re-priced after the restart: the node holds ${keccak256(held)} (on the record: ${heldOnRecord}; record has ${onRecord.join(", ")}); broadcasts under 0: ${JSON.stringify(r.broadcasts.filter((b) => b.nonce === 0).map((b) => ({ fee: b.maxFeePerGas.toString(), refused: b.refused ?? null })))}; base fee ${r.chain.gasPrice}`
    );
  });
});
