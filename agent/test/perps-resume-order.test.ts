/**
 * Next up 41 (RT-20261126-10): the perps resume pass takes item 34's `resumeSlice` — half the budget by priority, half
 * least-recently-tried of any tier. The red team's proof (`redteam-perps-resume-rotation.test.ts`) is the budget-sized
 * fleet; these pin the reach bound with a fleet three times the budget, and the last resort's alert cadence.
 * The rig is the proof's, copied: the real KeeperStore with its disk I/O stubbed, a scripted dispatcher.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, keccak256, toHex, type Hex } from "viem";
import { type HfRungId } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { PerpsObserveOnlyDispatcher, type PerpsGrantSnapshot, type PerpsDispatchIntent, type PerpsDispatchRecord, type PerpsDispatchResult, type PerpsDispatcher } from "../src/perps/dispatcher.js";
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
    super("/perps-resume-order-in-memory/store.json");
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
  /** When set, dispatches go to it instead of `default` (the real observe-only dispatcher, Next up 146). */
  delegate?: PerpsDispatcher;
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    return this.delegate ? this.delegate.dispatch(intent) : this.default(intent);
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
  const notifier = new RecordingNotifier();
  const monitor = new PerpsMonitor({ reader, discovery, store, floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps), dispatcher: fake, log, config, valuationParams: params, notifier, onEscalate: () => {} });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    return monitor.tick(watchdog.beginTick());
  };
  const records = (rung?: HfRungId) => store.listDispatches({ account: A }).filter((d) => rung === undefined || d.rung === rung);
  return { evm, store, fake, tick, records, notifier, close: () => store.close() };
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

describe("Next up 41 · the perps resume pass under a fleet of stuck last resorts", () => {
  it("with three times the budget in refused last resorts, a victim's failed emergency is retried within ⌈30 / 5⌉ + 1 ticks", async () => {
    const r = await monitorRig();
    try {
      const sybils = await plantSybils(r, 3 * RESUME_BUDGET);
      let victimCalls = 0;
      r.fake.default = (i) => {
        if (sybils.has(i.record.account.toLowerCase())) return OWNER_ONLY;
        return victimCalls++ === 0 ? { status: "FAILED", error: "simulation failed: rpc timeout" } : { status: "CONFIRMED", txHash: hashOf(i.record.key) };
      };
      await r.tick();
      for (let k = 0; k < 3; k++) await r.tick(); // the fleet ages: every Sybil record has been resumed at least once
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true, block: r.evm.chain.blockNumber + 1n });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      await r.tick();
      assert.equal(r.records("emergency")[0]?.status, "FAILED", "setup: the victim's emergency failed once");
      let reached = -1;
      for (let k = 1; k <= Math.ceil((3 * RESUME_BUDGET) / (RESUME_BUDGET / 2)) + 1; k++) {
        await r.tick();
        if (r.records("emergency").some((d) => d.status === "CONFIRMED")) {
          reached = k;
          break;
        }
      }
      assert.ok(reached > 0, `the victim's emergency was not retried and confirmed within 7 ticks: ${r.records("emergency").map((d) => `${d.status}/${d.attempts}`).join(", ")}`);
    } finally {
      await r.close();
    }
  });

  it("a refused last resort raises a critical alert at most once per maxDispatchAttempts counted attempts, not once per resume", async () => {
    const r = await monitorRig();
    try {
      const sybils = await plantSybils(r, RESUME_BUDGET);
      r.fake.default = (i) => (sybils.has(i.record.account.toLowerCase()) ? OWNER_ONLY : { status: "CONFIRMED", txHash: hashOf(i.record.key) });
      for (let k = 0; k < 12; k++) await r.tick();
      const maxAttempts = 3; // the rig's maxDispatchAttempts
      for (const s of sybils) {
        const recs = r.store.listDispatches().filter((d) => d.account.toLowerCase() === s && d.rung === "emergency");
        assert.equal(recs.length, 1, "setup: one emergency record per Sybil");
        const attempts = recs[0]!.attempts;
        assert.ok(attempts >= 4, `setup: each Sybil's last resort was resumed past the cap (attempts ${attempts})`);
        // Retry alerts only: the one "rung-fired" alert when the account crossed into the band is the event itself.
        const critical = r.notifier.events.filter((e) => e.account?.toLowerCase() === s && e.severity === "critical" && (e.kind === "escalation" || e.kind === "grant-misconfigured")).length;
        assert.ok(critical <= 1 + Math.floor(attempts / maxAttempts), `Sybil ${s}: ${critical} critical alerts for ${attempts} attempts`);
      }
    } finally {
      await r.close();
    }
  });

  it("a victim's last resort at the attempts cap is retried though more waiting records than the budget fill the tier above it", async () => {
    // Review of Next up 41, M3: strict tiers alone (confirms, then under the cap, then at it) would give every slot to
    // records that wait — a wait is never counted, so they never leave the middle tier — and the victim's last
    // resort, past three real failures, would never run. The fairness half reaches it within ⌈L / 5⌉ + 1 ticks.
    const r = await monitorRig();
    try {
      const L = RESUME_BUDGET + 2;
      const sybils = await plantSybils(r, L);
      let victimFailures = 0;
      let victimHeals = false;
      r.fake.default = (i) => {
        if (sybils.has(i.record.account.toLowerCase())) return { status: "FAILED", error: "the owner acted on this account a block ago", waiting: true };
        if (!victimHeals) {
          victimFailures++;
          return { status: "FAILED", error: "simulation failed: rpc timeout" };
        }
        return { status: "CONFIRMED", txHash: hashOf(i.record.key) };
      };
      await r.tick();
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true, block: r.evm.chain.blockNumber + 1n });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      for (let k = 0; k < 40 && (r.records("emergency")[0]?.attempts ?? 0) < 3; k++) await r.tick();
      const victim = r.records("emergency")[0];
      assert.ok(victim && victim.attempts >= 3 && victim.status === "FAILED", `setup: the victim's last resort reached the cap: ${victim?.status}/${victim?.attempts}`);
      const waiting = r.store.listDispatches().filter((d) => sybils.has(d.account.toLowerCase()) && d.status === "FAILED" && d.attempts < 3);
      assert.ok(waiting.length > RESUME_BUDGET, `setup: more waiting records under the cap than the budget (${waiting.length})`);
      victimHeals = true;
      let reached = -1;
      for (let k = 1; k <= Math.ceil((L + 1) / (RESUME_BUDGET / 2)) + 1; k++) {
        await r.tick();
        if (r.records("emergency").some((d) => d.status === "CONFIRMED")) {
          reached = k;
          break;
        }
      }
      assert.ok(reached > 0, `the victim's capped last resort waited behind the waiting records: ${r.records("emergency").map((d) => `${d.status}/${d.attempts}`).join(", ")}`);
    } finally {
      await r.close();
    }
  });

  it("Next up 146: a keeper's emergency that only waited survives an observe-only restart and is sent when the keeper is back", async () => {
    const r = await monitorRig();
    try {
      r.fake.mode = "keeper";
      r.fake.default = () => ({ status: "FAILED", error: "the owner acted on this account a block ago", waiting: true });
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      await r.tick();
      const waited = r.records("emergency")[0];
      assert.ok(waited && waited.status === "FAILED" && waited.attempts === 0, `setup: the keeper's emergency waited, uncounted: ${waited?.status}/${waited?.attempts}`);

      // The process restarts without its key.
      r.fake.mode = "observe-only";
      r.fake.delegate = new PerpsObserveOnlyDispatcher(new Logger(memorySink().sink, "debug", { svc: "test" }));
      await r.tick();
      await r.tick();
      const held = r.records("emergency");
      assert.equal(held.length, 1, "no second record beside the keeper's");
      assert.ok(held[0]!.status === "FAILED" && held[0]!.attempts === 0, `the keeper's record was refused or abandoned by the keyless process: ${held[0]!.status}/${held[0]!.attempts} ${held[0]!.error ?? ""}`);

      // The key is back.
      r.fake.mode = "keeper";
      r.fake.delegate = undefined;
      r.fake.default = (i) => ({ status: "CONFIRMED", txHash: hashOf(i.record.key) });
      await r.tick();
      assert.equal(r.records("emergency")[0]!.status, "CONFIRMED", "the keeper resumed its own record");
    } finally {
      await r.close();
    }
  });

  it("Next up 148: a rung first crossed in a keyless window pages the keeper's own configuration, never the owner's grant", async () => {
    const r = await monitorRig();
    try {
      r.fake.mode = "observe-only";
      r.fake.delegate = new PerpsObserveOnlyDispatcher(new Logger(memorySink().sink, "debug", { svc: "test" }));
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      for (let i = 0; i < 3; i++) await r.tick();
      assert.equal(r.records("emergency").length, 1, "setup: the emergency rung fired once and was refused in observe-only");
      const kinds = r.notifier.events.map((e) => e.kind);
      assert.ok(!kinds.includes("grant-misconfigured"), `an observe-only refusal was paged as the owner's grant problem: ${kinds.join(",")}`);
      const told = r.notifier.events.filter((e) => e.kind === "escalation").flatMap((e) => e.reasons ?? []).join("\n");
      assert.match(told, /observe-only/);
      assert.match(told, /KEEPER_PERPS_PRIVATE_KEY/);
      assert.doesNotMatch(told, /needs the owner/);
    } finally {
      await r.close();
    }
  });

  it("Next up 148: a keeper's record an observe-only process leaves is told at once — held for a keeper, restart with the key", async () => {
    const r = await monitorRig();
    try {
      r.fake.mode = "keeper";
      r.fake.default = () => ({ status: "FAILED", error: "the owner acted on this account a block ago", waiting: true });
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n }, { emit: true });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      await r.tick();
      const waited = r.records("emergency")[0];
      assert.ok(waited && waited.status === "FAILED" && waited.attempts === 0, `setup: the keeper's emergency waited, uncounted: ${waited?.status}/${waited?.attempts}`);

      r.fake.mode = "observe-only";
      r.fake.delegate = new PerpsObserveOnlyDispatcher(new Logger(memorySink().sink, "debug", { svc: "test" }));
      await r.tick();
      const held = r.notifier.events.filter((e) => e.kind === "escalation" && (e.reasons ?? []).some((x) => /held for a keeper/i.test(x)));
      assert.equal(held.length, 1, `the held record was not told at once: ${r.notifier.events.map((e) => `${e.kind}:${(e.reasons ?? []).join(";")}`).join(" | ")}`);
      assert.match(held[0]!.reasons!.join(";"), /KEEPER_PERPS_PRIVATE_KEY/);
      assert.doesNotMatch(held[0]!.reasons!.join(";"), /has waited \d+ s/, "the generic 600 s wait page is not this page");

      await r.tick();
      assert.equal(
        r.notifier.events.filter((e) => e.kind === "escalation" && (e.reasons ?? []).some((x) => /held for a keeper/i.test(x))).length,
        1,
        "the hold is told once, not every tick"
      );
    } finally {
      await r.close();
    }
  });
});
