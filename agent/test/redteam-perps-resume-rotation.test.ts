/**
 * Red team RT-20261126-10 — the perps resume pass is never rotated (agent/src/perps/monitor.ts resumePending:
 * `candidates.slice(0, maxResumePerTick)` in store insertion order). A last-resort record refused with
 * `permanent:false` (top-up-only grant, empty reserve: policy.ts) is never abandoned, so `maxResumePerTick`
 * such records created first occupy the whole resume budget on every tick. Every later account's retry and
 * every later SENT confirm live only on that pass, so they never run; the victim's emergency protect is
 * never sent again and the short is left to liquidation.
 *
 * Attacker: 10 Sybil perps accounts (the shipped PERPS_KEEPER_DEFAULTS.maxResumePerTick is 10), each a small
 * short held inside the emergency band with a top-up-only grant and an empty reserve. No attacker is needed:
 * honest top-up-only users at the emergency rung during a pump produce the same state.
 *
 * The real KeeperStore is used with its disk I/O stubbed (MemoryStore); the dispatcher is scripted.
 * Every assertion states the SAFE outcome. Passing = the attack fails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, keccak256, toHex, type Hex } from "viem";
import { type HfRungId } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { PerpsGrantSnapshot, PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import type { PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, VENUE } from "./perpsFixtures.js";

/** The real KeeperStore with its disk I/O stubbed out (the test writes no files). */
type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore<Address, Hex> {
  constructor() {
    super("/redteam-rt-20261126-10-in-memory/store.json");
    const self = this as unknown as StoreInternals;
    self.assertLockOurs = async () => {};
    self.persist = async () => {};
  }
  override async open(): Promise<void> {
    const self = this as unknown as StoreInternals;
    self.state = emptyState();
    self.locked = true;
  }
  override async close(): Promise<void> {
    (this as unknown as StoreInternals).locked = false;
  }
}

const hashOf = (s: string): Hex => keccak256(toHex(s));
const A = PERP_ACCOUNT_A.toLowerCase() as Address;
const RESUME_BUDGET = 10; // PERPS_KEEPER_DEFAULTS.maxResumePerTick (agent/src/perps/keeper.ts)

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  failures = 0;
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return true;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}

class ScriptedDispatcher implements PerpsDispatcher {
  mode?: "keeper" | "observe-only";
  calls: PerpsDispatchIntent[] = [];
  confirms: PerpsDispatchRecord[] = [];
  default: (i: PerpsDispatchIntent) => PerpsDispatchResult = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: hashOf(i.record.key) });
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    return this.default(intent);
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    this.confirms.push(record);
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
  async grantFor(): Promise<PerpsGrantSnapshot> {
    throw new Error("no grant scripted");
  }
  callsFor(account: Address, rung: HfRungId): number {
    return this.calls.filter((c) => c.record.account.toLowerCase() === account && c.record.rung === rung).length;
  }
}

async function monitorRig() {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = new MemoryStore();
  await store.open();
  const log = new Logger(memorySink().sink, "debug", { svc: "test" });
  const fake = new ScriptedDispatcher();
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
  const config: PerpsMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: RESUME_BUDGET, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber };
  const params: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };
  const monitor = new PerpsMonitor({ reader, discovery, store, floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps), dispatcher: fake, log, config, valuationParams: params, notifier: new RecordingNotifier(), onEscalate: () => {} });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    return monitor.tick(watchdog.beginTick());
  };
  const records = (rung?: HfRungId) => store.listDispatches({ account: A }).filter((d) => rung === undefined || d.rung === rung);
  return { evm, store, fake, tick, records, close: () => store.close() };
}

/** What policy.ts returns at the emergency rung for a top-up-only grant with an empty reserve. */
const OWNER_ONLY: PerpsDispatchResult = { status: "REFUSED", permanent: false, reason: "reduce budget for this period is exhausted and the reserve cannot act" };

/** `count` Sybil accounts at the +40 % scene, each with an empty reserve; their emergency is always refused. */
async function plantSybils(r: Awaited<ReturnType<typeof monitorRig>>, count: number): Promise<Set<string>> {
  const sybils = new Set<string>();
  for (let i = 0; i < count; i++) {
    const addr = getAddress(`0x5eac${(0x100 + i).toString(16).padStart(36, "0")}`) as Address;
    r.evm.addAccount(addr, PERP_OWNER_B, PERP_OWNER_B, { spotE6: 0n }, { emit: true });
    r.evm.scene(addr, 40);
    sybils.add(addr.toLowerCase());
  }
  return sybils;
}

describe("RT-20261126-10 · the perps resume pass must give every record a turn", () => {
  it("a victim whose emergency fails once is retried and confirmed, though 10 older refused last resorts are pending", async () => {
    const r = await monitorRig();
    try {
      const sybils = await plantSybils(r, RESUME_BUDGET);
      let victimCalls = 0;
      r.fake.default = (i) => {
        if (sybils.has(i.record.account.toLowerCase())) return OWNER_ONLY;
        return victimCalls++ === 0 ? { status: "FAILED", error: "simulation failed: rpc timeout" } : { status: "CONFIRMED", txHash: hashOf(i.record.key) };
      };
      await r.tick();
      const sybilEm = r.store.listDispatches().filter((d) => sybils.has(d.account.toLowerCase()) && d.rung === "emergency");
      assert.equal(sybilEm.length, RESUME_BUDGET, "setup: one emergency record per Sybil");
      assert.ok(sybilEm.every((d) => d.status === "REFUSED"), `setup: Sybil records are refused and resumable: ${sybilEm.map((d) => d.status).join(",")}`);

      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true, block: r.evm.chain.blockNumber + 1n });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      await r.tick();
      assert.equal(r.fake.callsFor(A, "emergency"), 1, "setup: the victim's emergency fired fresh and failed once");
      assert.equal(r.records("emergency")[0]?.status, "FAILED", "setup: the victim's record is FAILED (resumable)");

      let lastTickCalls: PerpsDispatchIntent[] = [];
      for (let k = 0; k < 10; k++) {
        const before = r.fake.calls.length;
        await r.tick();
        lastTickCalls = r.fake.calls.slice(before);
      }
      // Sybil records stay resumable the whole time (they are the last resort, never abandoned)
      assert.ok(
        r.store.listDispatches().filter((d) => sybils.has(d.account.toLowerCase())).every((d) => d.status === "REFUSED"),
        "setup: the Sybil last resorts are still pending"
      );
      assert.ok(
        lastTickCalls.some((c) => !sybils.has(c.record.account.toLowerCase())),
        `the resume budget was monopolised: every resume in the last tick was a Sybil record (${lastTickCalls.length} calls, 0 for the victim)`
      );
      assert.ok(r.fake.callsFor(A, "emergency") >= 2, `the victim's failed emergency protect was never retried in 10 ticks (calls: ${r.fake.callsFor(A, "emergency")})`);
      assert.ok(r.records("emergency").some((d) => d.status === "CONFIRMED"), `the victim's emergency was never confirmed: ${r.records("emergency").map((d) => `${d.status}/${d.attempts}`).join(", ")}`);
    } finally {
      await r.close();
    }
  });

  it("a victim's SENT emergency is confirmed though 10 older refused last resorts are pending", async () => {
    const r = await monitorRig();
    try {
      const sybils = await plantSybils(r, RESUME_BUDGET);
      r.fake.default = (i) => (sybils.has(i.record.account.toLowerCase()) ? OWNER_ONLY : { status: "SENT", txHash: hashOf(i.record.key) });
      await r.tick();
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true, block: r.evm.chain.blockNumber + 1n });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      await r.tick();
      assert.equal(r.records("emergency")[0]?.status, "SENT", "setup: the victim's emergency was sent (the real dispatcher always answers SENT)");
      for (let k = 0; k < 10; k++) await r.tick();
      const victimConfirms = r.fake.confirms.filter((c) => c.account.toLowerCase() === A).length;
      assert.ok(victimConfirms >= 1, "the victim's SENT protect was never confirmed in 10 ticks: the confirm lives only on the starved resume pass");
      assert.ok(r.records("emergency").some((d) => d.status === "CONFIRMED"), `the victim's emergency stays unjudged: ${r.records("emergency").map((d) => d.status).join(", ")}`);
    } finally {
      await r.close();
    }
  });

  it("control: with one Sybil fewer than the budget, the victim's failed emergency is retried and confirmed", async () => {
    const r = await monitorRig();
    try {
      const sybils = await plantSybils(r, RESUME_BUDGET - 1);
      let victimCalls = 0;
      r.fake.default = (i) => {
        if (sybils.has(i.record.account.toLowerCase())) return OWNER_ONLY;
        return victimCalls++ === 0 ? { status: "FAILED", error: "simulation failed: rpc timeout" } : { status: "CONFIRMED", txHash: hashOf(i.record.key) };
      };
      await r.tick();
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true, block: r.evm.chain.blockNumber + 1n });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      await r.tick();
      for (let k = 0; k < 3; k++) await r.tick();
      assert.ok(r.fake.callsFor(A, "emergency") >= 2, "control: retried when the budget has room");
      assert.ok(r.records("emergency").some((d) => d.status === "CONFIRMED"), "control: confirmed when the budget has room");
    } finally {
      await r.close();
    }
  });
});
