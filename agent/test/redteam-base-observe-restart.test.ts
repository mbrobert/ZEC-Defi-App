/**
 * Red-team proof, finding RT-20261124-13 — an observe-only restart abandons in-flight Base records as "permanent" and leaves
 * their rungs latched after the keeper key returns (the perps K-8 / RK-wait-1 fix was never ported to Base).
 *
 * Attacker: an operator error (a restart during key rotation, a deploy that drops KEEPER_PRIVATE_KEY), or anyone
 * who can unset that variable for two ticks. keeper.ts then runs the Base HealthMonitor with ObserveOnlyDispatcher,
 * which answers every non-notify dispatch AND every confirm with REFUSED permanent. The monitor stores that as
 * "permanent: …", escalates "grant-misconfigured" (the wrong fix), marks the record ABANDONED next tick, and
 * reArmIneffective re-arms only CONFIRMED rungs — so once the key is back the emergency rung stays latched.
 *
 * Each case asserts the SAFE outcome. Passing = the attack fails.
 *
 * The store is a KeeperStore with its disk I/O stubbed out (state held in memory), so the test writes nothing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HF_LADDER } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { ObserveOnlyDispatcher } from "../src/dispatch/observeOnly.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

const A = ACCOUNT_A.toLowerCase() as `0x${string}`;

/** A KeeperStore whose persistence is a no-op: every rule of the real store, nothing on disk. */
function memoryStore(): KeeperStore {
  const store = new KeeperStore("/redteam-t09-in-memory/store.json");
  const s = store as unknown as Record<string, unknown>;
  s.persist = async () => undefined;
  s.assertLockOurs = async () => undefined;
  s.assertUntampered = async () => undefined;
  s.releaseLock = async () => undefined;
  s.open = async () => undefined;
  s.state = emptyState();
  s.locked = true;
  return store;
}

/** Keeper-mode dispatcher, scripted: what a real keeper with its key would answer. */
class KeeperDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  confirms: DispatchRecord[] = [];
  onDispatch: (i: DispatchIntent) => DispatchResult = (i) =>
    i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as `0x${string}` };
  onConfirm: (r: DispatchRecord) => DispatchResult = (r) => ({ status: "CONFIRMED", txHash: r.txHash! });
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    return this.onDispatch(intent);
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    this.confirms.push(record);
    return this.onConfirm(record);
  }
}

const CONFIG: MonitorConfig = {
  concurrency: 2,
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

interface Proc {
  tick: () => Promise<unknown>;
  eventKinds: string[];
  escalations: string[];
}

/** One keeper process (a restart = a new Proc) over the shared chain and store. */
function proc(chain: MockChain, store: KeeperStore, dispatcher: Dispatcher): Proc {
  const log = new Logger(memorySink().sink, "debug");
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 300 });
  const discovery = new AccountDiscovery(client, {
    factory: FACTORY,
    event: accountCreatedEvent,
    argNames: { owner: "owner", account: "account" },
    chunkBlocks: 1000,
    deadlineMs: 300,
  });
  const eventKinds: string[] = [];
  const escalations: string[] = [];
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new HealthMonitor({
    reader,
    discovery,
    store,
    ladder: HF_LADDER,
    entryHf: null,
    dispatcher,
    log,
    config: CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: (e) => escalations.push(e.reasons.join("; ")),
    onFatal: (e) => {
      throw e;
    },
    notifier: {
      failures: 0,
      channels: ["test"],
      hasPersonChannel: true,
      deliver: async (e) => (eventKinds.push(e.kind), { personReached: true }),
    },
  });
  return { tick: () => monitor.tick(watchdog.beginTick()), eventKinds, escalations };
}

const observeOnly = () => new ObserveOnlyDispatcher(new Logger(memorySink().sink, "debug"));
const emergencyRecords = (store: KeeperStore) => store.listDispatches({ account: ACCOUNT_A }).filter((d) => d.rung === "emergency");
const emergencySends = (d: KeeperDispatcher) => d.calls.filter((c) => c.record.rung === "emergency" && c.record.action !== "notify").length;

/** HF 1.0: under the floor ladder's emergency rung (1.05). */
function scene(): { chain: MockChain; store: KeeperStore } {
  const chain = newMockChain();
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.0));
  return { chain, store: memoryStore() };
}

/** Phase 1: a keeper with its key sends the emergency unwind; the tx is out, not yet judged. */
async function keeperSendsEmergency(chain: MockChain, store: KeeperStore): Promise<string> {
  const k1 = new KeeperDispatcher();
  k1.onDispatch = (i) =>
    i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "SENT", txHash: ("0x" + "77".repeat(32)) as `0x${string}` };
  await proc(chain, store, k1).tick();
  const [rec] = emergencyRecords(store);
  assert.ok(rec, "setup: the keeper fired the emergency rung");
  assert.equal(rec.status, "SENT", "setup: the emergency unwind is in flight");
  return rec.key;
}

describe("RT-20261124-13 · an observe-only restart must not abandon a Base keeper's in-flight send", () => {
  it("two observe-only ticks leave the SENT emergency record SENT, and do not page the owner to re-grant", async () => {
    const { chain, store } = scene();
    const key = await keeperSendsEmergency(chain, store);
    const p2 = proc(chain, store, observeOnly()); // restart without KEEPER_PRIVATE_KEY
    await p2.tick();
    await p2.tick();
    const after = store.getDispatch(key)!;
    assert.equal(
      after.status,
      "SENT",
      `attacker turned the keeper's in-flight emergency send into ${after.status} (error: ${after.error}) just by restarting it without its key`
    );
    assert.equal(
      p2.eventKinds.filter((k) => k === "grant-misconfigured").length,
      0,
      `attacker made the keeper tell the owner the grant is misconfigured (wrong fix): ${p2.escalations.join(" | ")}`
    );
  });

  it("once the key is back and the sent tx turns out reverted, the emergency unwind is sent again", async () => {
    const { chain, store } = scene();
    await keeperSendsEmergency(chain, store);
    const p2 = proc(chain, store, observeOnly());
    await p2.tick();
    await p2.tick();
    const k3 = new KeeperDispatcher(); // keeper back; the earlier tx reverted
    k3.onConfirm = () => ({ status: "FAILED", error: "reverted" });
    const p3 = proc(chain, store, k3);
    for (let i = 0; i < 3; i++) await p3.tick(); // HF still 1.0, under the emergency rung
    assert.ok(
      emergencySends(k3) >= 1,
      `attacker left account A unprotected at HF 1.0 after the key returned: ${k3.confirms.length} confirm(s), ` +
        `${emergencySends(k3)} emergency send(s); records ${JSON.stringify(emergencyRecords(store).map((r) => [r.status, r.error]))}; ` +
        `fired ${JSON.stringify(store.getAccount(ACCOUNT_A)?.ladder.fired)}`
    );
  });
});

describe("RT-20261124-13 · a rung crossed during an observe-only window re-arms once a keeper runs", () => {
  it("emergency refused for the mode while keyless is sent by the keeper once its key is back", async () => {
    const { chain, store } = scene();
    const p1 = proc(chain, store, observeOnly()); // keeper started without its key; A crosses the emergency rung
    await p1.tick();
    await p1.tick();
    assert.equal(emergencyRecords(store).length, 1, "setup: the emergency rung fired (and was refused) in observe-only");
    const k2 = new KeeperDispatcher();
    const p2 = proc(chain, store, k2);
    for (let i = 0; i < 3; i++) await p2.tick(); // HF still 1.0
    assert.ok(
      emergencySends(k2) >= 1,
      `attacker latched account A's emergency rung for the episode: no emergency send after the key returned; ` +
        `records ${JSON.stringify(emergencyRecords(store).map((r) => [r.status, r.error]))}; fired ${JSON.stringify(store.getAccount(A)?.ladder.fired)}`
    );
  });
});
