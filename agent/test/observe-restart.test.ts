/**
 * Next up 49 (RT-20261124-13): the observe-only window on Base, beyond the red team's three scenes — keyless ticks do not
 * use up a SENT record's attempts, an observe-only process never re-arms its own refusal, and the keeper's re-arm of
 * such a rung is not counted against its refires. The rig is the red team's (redteam-base-observe-restart.test.ts).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HF_LADDER } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { OBSERVE_ONLY_LEFT_FOR_KEEPER, ObserveOnlyDispatcher } from "../src/dispatch/observeOnly.js";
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

const TX = ("0x" + "77".repeat(32)) as `0x${string}`;

describe("Next up 49 — the observe-only window on Base", () => {
  it("keyless ticks over a keeper's SENT emergency leave its attempts as they were", async () => {
    const { chain, store } = scene();
    const k = new KeeperDispatcher();
    k.onDispatch = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "SENT", txHash: TX });
    await proc(chain, store, k).tick();
    const before = emergencyRecords(store)[0]!;
    assert.equal(before.status, "SENT");
    const p = proc(chain, store, observeOnly());
    for (let i = 0; i < 5; i++) await p.tick();
    const after = emergencyRecords(store)[0]!;
    assert.equal(after.status, "SENT");
    assert.equal(after.attempts, before.attempts, "re-confirms by an observe-only process are not attempts");
    assert.ok(!p.eventKinds.includes("grant-misconfigured"));
  });

  it("an observe-only process never re-arms its own refusal: one emergency record over four keyless ticks", async () => {
    const { chain, store } = scene();
    const p = proc(chain, store, observeOnly());
    for (let i = 0; i < 4; i++) await p.tick();
    assert.equal(emergencyRecords(store).length, 1);
  });

  it("the keeper's re-arm of a rung an observe-only process refused is sent on the keeper's first tick and spends no refire", async () => {
    const { chain, store } = scene();
    const p = proc(chain, store, observeOnly());
    for (let i = 0; i < 2; i++) await p.tick();
    const k = new KeeperDispatcher();
    const q = proc(chain, store, k);
    await q.tick();
    assert.equal(emergencySends(k), 1, "the first keeper tick re-arms the refused rung and sends it");
    assert.equal(store.getAccount(ACCOUNT_A)?.rungRefires?.emergency ?? 0, 0);
  });

  it("Next up 148: a rung first crossed in a keyless window pages the keeper's own configuration, never the owner's grant", async () => {
    const { chain, store } = scene();
    const p = proc(chain, store, observeOnly());
    for (let i = 0; i < 3; i++) await p.tick();
    assert.equal(emergencyRecords(store).length, 1, "setup: the emergency rung fired once and was refused in observe-only");
    assert.ok(!p.eventKinds.includes("grant-misconfigured"), `an observe-only refusal was paged as the owner's grant problem: ${p.eventKinds.join(",")}`);
    const told = p.escalations.join("\n");
    assert.match(told, /observe-only/);
    assert.match(told, /KEEPER_PRIVATE_KEY/);
    assert.doesNotMatch(told, /needs the owner/);
  });

  it("a record left for a keeper (its send may be out) is not superseded when a more severe rung fires in the observe-only window", async () => {
    const chain = newMockChain();
    chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.06)); // under derisk (1.07), above emergency (1.05)
    const store = memoryStore();
    const k = new KeeperDispatcher();
    k.onDispatch = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "FAILED", error: "the node dropped the answer" });
    await proc(chain, store, k).tick();
    const derisk = store.listDispatches({ account: ACCOUNT_A }).find((d) => d.rung === "derisk")!;
    assert.ok(derisk, "setup: derisk fired");
    await store.updateDispatch(derisk.key, { sentNonce: 5 }, new Date(Number(chain.nowS) * 1000)); // a nonce went out before the failure
    const p = proc(chain, store, observeOnly());
    await p.tick();
    assert.equal(store.listDispatches({ account: ACCOUNT_A }).find((d) => d.key === derisk.key)!.error, OBSERVE_ONLY_LEFT_FOR_KEEPER);
    cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.0));
    await p.tick();
    assert.ok(emergencyRecords(store).length >= 1, "setup: emergency fired");
    const after = store.listDispatches({ account: ACCOUNT_A }).find((d) => d.key === derisk.key)!;
    assert.notEqual(after.status, "SUPERSEDED", "a send that may be out is left for the keeper's replay guard, not superseded");
  });

  it("review: a record left for a keeper is told ONCE, naming the missing key — never an LP-guard page on every tick", async () => {
    const chain = newMockChain();
    chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.06));
    const store = memoryStore();
    const k = new KeeperDispatcher();
    k.onDispatch = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "FAILED", error: "the node dropped the answer" });
    await proc(chain, store, k).tick();
    const derisk = store.listDispatches({ account: ACCOUNT_A }).find((d) => d.rung === "derisk")!;
    await store.updateDispatch(derisk.key, { sentNonce: 5 }, new Date(Number(chain.nowS) * 1000));
    const p = proc(chain, store, observeOnly());
    for (let i = 0; i < 4; i++) {
      chain.nowS += 300n;
      await p.tick();
    }
    const told = p.escalations.filter((e) => e.includes(derisk.key));
    assert.equal(told.length, 1, told.join("\n"));
    assert.match(told[0]!, /KEEPER_PRIVATE_KEY/);
    assert.doesNotMatch(told[0]!, /LP close/);
  });
});
