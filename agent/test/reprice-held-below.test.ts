/**
 * Review of the RT-20261126-34 triage fix (W9-R1, R2, R3): a send held under a lower keeper nonce is re-priced from
 * another record's path only as a version first written on ITS OWN record (129002f), the node's held version is the one
 * re-priced after a restart, and two re-prices of one nonce never race. The rig is the RT-34 proof's (M-2 mempool with
 * the base-fee inclusion rule), whose node also answers a held send by its hash.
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
import { heldSendsFromStore, mergeVersions } from "../src/dispatch/heldSends.js";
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

function memoryStore(): KeeperStore {
  const s = new KeeperStore("/oilskin-redteam-memory-store.json");
  const x = s as unknown as Record<string, unknown>;
  x.state = emptyState();
  x.locked = true;
  x.persist = async () => undefined;
  x.assertLockOurs = async () => undefined;
  x.assertUntampered = async () => undefined;
  return s;
}

function rig(opts: { held?: boolean } = {}) {
  const chain = newMockChain();
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15)); // the repay rung (1.16) on ladderFor(1.25)
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);

  // The M-2 mempool, with the base-fee inclusion rule and a lost send answer (as redteam-base-stuck-fee-lost-answer).
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const broadcasts: { nonce: number; maxFeePerGas: bigint; hash: Hex }[] = [];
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
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      broadcasts.push({ nonce, maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice ?? 0n, hash: keccak256(raw) });
      pool.set(nonce, raw);
      if (lose.next) {
        lose.next = false;
        throw new Error("request timed out after relay");
      }
      return keccak256(raw);
    }
    return orig(args as never);
  };
  const mine = async () => {
    for (let n = latest(); pool.has(n); n = latest()) {
      const raw = pool.get(n)!;
      const tx = parseTransaction(raw);
      if ((tx.maxFeePerGas ?? tx.gasPrice ?? 0n) < chain.gasPrice) return;
      pool.delete(n);
      await execute(raw);
    }
  };

  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const store = memoryStore();
  const makeDispatcher = () => new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: ladderFor(1.25), log: new Logger(memorySink().sink, "debug"), config: DCFG, now: () => new Date(Number(chain.nowS) * 1000), ...(opts.held ? { heldSends: heldSendsFromStore(store, () => new Date(Number(chain.nowS) * 1000)) } : {}) });
  let dispatcher = makeDispatcher();
  const makeMonitor = () => new HealthMonitor({
    reader,
    discovery: new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
    store,
    ladder: ladderFor(1.25),
    entryHf: null,
    dispatcher,
    log: new Logger(memorySink().sink, "debug"),
    config: MCFG,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: () => undefined,
    onFatal: (e) => {
      throw e;
    },
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  let monitor = makeMonitor();
  /** A restart: a new dispatcher (nothing in memory) and monitor over the same store and chain. */
  const restart = () => {
    dispatcher = makeDispatcher();
    monitor = makeMonitor();
  };
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  /** One keeper tick; then the base fee moves by `rise` (sustained full blocks); then a block; then 30 s pass. */
  const tick = async (rise = 1n) => {
    await monitor.tick(watchdog.beginTick());
    chain.gasPrice *= rise;
    await mine();
    chain.blockNumber += 1n;
    chain.nowS += 30n;
  };
  const records = () => store.listDispatches({ account: ACCOUNT_A }).map((d) => `${d.rung}:${d.status}:nonce ${d.sentNonce ?? "-"}`).join(", ");
  return { chain, store, pool, broadcasts, lose, latest, tick, records, oil, restart, mine, dispatcher: () => dispatcher };
}

/** The proof's scene up to the supersede: repay at nonce 0 (answer lost, priced out, re-priced once), emergency at 1. */
async function toSupersede(r: ReturnType<typeof rig>, secondRise = 3n) {
  r.lose.next = true;
  await r.tick(3n);
  assert.equal(r.pool.has(0), true, "premise: nonce 0 is held, priced out");
  cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.04));
  await r.tick(secondRise);
  assert.match(r.records(), /repay:SUPERSEDED:nonce 0/, `premise: the repay record is superseded (${r.records()})`);
  return r.store.listDispatches({ account: ACCOUNT_A }).find((d) => d.rung === "repay")!;
}

/** Every version broadcast under nonce 0 is on the repay record (persisted before its broadcast). */
function assertPersisted(r: ReturnType<typeof rig>, why: string) {
  const repay = r.store.listDispatches({ account: ACCOUNT_A }).find((d) => d.rung === "repay" && !d.key.endsWith(":decoy"))!;
  const onRecord = new Set((repay.sentVersions ?? []).map((v) => v.hash.toLowerCase()));
  const sent0 = r.broadcasts.filter((b) => b.nonce === 0).map((b) => b.hash.toLowerCase());
  const missing = sent0.filter((h) => !onRecord.has(h));
  assert.deepEqual(missing, [], `${why}: a version of nonce 0 was broadcast without being written on its record first (on record: ${[...onRecord].join(", ")})`);
}

describe("review W9: re-pricing another record's held send", () => {
  it("W9-R1: with no way to write the held send's record (no heldSends — the Solana side's Base burner), nothing unpersisted is broadcast for it", async () => {
    const r = rig();
    await toSupersede(r);
    for (let i = 0; i < 3; i++) await r.tick();
    assertPersisted(r, "no heldSends");
  });

  it("W9-R1: with heldSends, the superseded send is re-priced, every version written on its own record first, and the emergency unwind lands", async () => {
    const r = rig({ held: true });
    await toSupersede(r);
    for (let i = 0; i < 3; i++) await r.tick();
    assert.ok(r.broadcasts.some((b) => b.nonce === 0 && b.maxFeePerGas >= r.chain.gasPrice), "nonce 0 was re-priced over the base fee");
    assert.ok(r.latest() >= 2, `the emergency unwind landed (latest ${r.latest()})`);
    assertPersisted(r, "heldSends");
  });

  it("W9-R3: after a restart, a stale record listed first at the same nonce is passed over — the record whose version the node holds is re-priced and carries it", async () => {
    const r = rig({ held: true });
    const repay = await toSupersede(r);
    const decoy: DispatchRecord = { ...repay, key: `${repay.key}:decoy`, sentTxHash: ("0x" + "de".repeat(32)) as Hex, sentVersions: [{ hash: ("0x" + "de".repeat(32)) as Hex, maxFeePerGas: "1", maxPriorityFeePerGas: "1" }] };
    await r.store.mutate((s) => void s.dispatches.unshift(decoy));
    r.restart();
    for (let i = 0; i < 3; i++) await r.tick();
    assert.ok(r.latest() >= 2, `the emergency unwind landed after the restart (latest ${r.latest()}; ${r.records()})`);
    assertPersisted(r, "after a restart");
    const d = r.store.listDispatches({ account: ACCOUNT_A }).find((x) => x.key === decoy.key)!;
    assert.deepEqual(d.sentVersions?.map((v) => v.hash), decoy.sentVersions!.map((v) => v.hash), "nothing was attached to the stale record");
  });

  it("W9-R2: two confirms at once re-price the held nonce once, inside the send queue", async () => {
    const r = rig({ held: true });
    await toSupersede(r); // the emergency unwind is out at nonce 1; the base fee has tripled since
    const emergency = r.store.listDispatches({ account: ACCOUNT_A }).find((x) => x.rung === "emergency")!;
    assert.equal(emergency.status, "SENT", r.records());
    const before = r.broadcasts.filter((b) => b.nonce === 0).length;
    await Promise.all([r.dispatcher().confirm(emergency), r.dispatcher().confirm(emergency)]);
    assert.equal(r.broadcasts.filter((b) => b.nonce === 0).length - before, 1, "nonce 0 was re-priced exactly once");
    assertPersisted(r, "two confirms at once");
  });

  it("W9-R2: the stored write merges versions — a second write under the same nonce never drops one the first wrote", () => {
    const v = (h: string) => ({ hash: ("0x" + h.repeat(32)) as Hex, maxFeePerGas: "1", maxPriorityFeePerGas: "1" });
    assert.deepEqual(mergeVersions([v("a0"), v("a1")], [v("a0"), v("a2")]).map((x) => x.hash), [v("a0"), v("a1"), v("a2")].map((x) => x.hash));
  });
});
