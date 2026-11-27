/**
 * RT-20261127-10 (Low) — RT-20261126-32's crash class on the perps keeper.
 *
 * Flaw: agent/src/perps/monitor.ts:303 — resumePending calls `this.recordResult(rec, result, l)` OUTSIDE the
 * per-record try (:289-302). recordResult writes `result.txHash` through store.mutate (:646-647, :703-707);
 * mutate validates the whole state and the EVM codec refuses any txHash that is not /^0x[0-9a-fA-F]{64}$/
 * (agent/src/store/keeperStore.ts:25, :528-530) with a plain, non-fatal StoreError. On the fire path the
 * per-account catch (monitor.ts:230-235) absorbs it and the record stays PENDING; on the next tick the resume
 * path re-dispatches it, the same refusal escapes tick() (the outer catch :250-255 rethrows non-abort errors),
 * runPerpsKeeper has no catch (perps/keeper.ts:219-233) and perps/index.ts exits 1. The record is first in the
 * resume list after every restart, so every short goes unwatched while the RPC answers that way. The hash is
 * whatever writeContract returned (perps/dispatcher.ts:296-305), unchecked.
 *
 * A fix must make true: a recordResult failure on the resume path is contained to that record — tick()
 * resolves, every other account is still evaluated, and the bad record leaves PENDING (FAILED / ABANDONED) or a
 * person is told (escalation / critical event). Checking the hash shape in the dispatcher, so a malformed hash
 * becomes a FAILED result, would also satisfy this test.
 *
 * In-memory KeeperStore: no file is ever written (open/persist/lock checks are stubbed on the instance; the
 * path is a repo-local name that is never created).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toHex, type Hex } from "viem";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import type { PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, VENUE } from "./perpsFixtures.js";

const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
const hashOf = (s: string): Hex => keccak256(toHex(s));
const A = PERP_ACCOUNT_A.toLowerCase() as Address;
const B = PERP_ACCOUNT_B.toLowerCase() as Address;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "redteam-perps-bad-send-hash-crash.never-written.json");

function memoryStore(): KeeperStore<Address, Hex> {
  const store = new KeeperStore<Address, Hex>(NEVER_WRITTEN);
  const s = store as unknown as Record<string, unknown>;
  s.open = async () => {
    s.state = emptyState();
    s.locked = true;
  };
  s.close = async () => {
    s.locked = false;
  };
  s.persist = async () => undefined;
  s.assertLockOurs = async () => undefined;
  s.assertUntampered = async () => undefined;
  return store;
}

/** Scripted per account: account A's sends come back SENT with `hashForA`; B's CONFIRMED with a good hash. */
class ScriptedDispatcher implements PerpsDispatcher {
  calls: PerpsDispatchIntent[] = [];
  constructor(private readonly hashForA: string) {}
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    if (intent.record.action === "notify") return { status: "NOTIFIED" };
    if (intent.record.account === A) return { status: "SENT", txHash: this.hashForA as Hex, note: "mined, waiting for HyperCore" };
    return { status: "CONFIRMED", txHash: hashOf(intent.record.key) };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

class RecordingNotifier implements Notifier {
  failures = 0;
  events: KeeperEvent[] = [];
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return true;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}

const PARAMS_V: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };

async function rig(hashForA: string) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = memoryStore();
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "test" });
  const notifier = new RecordingNotifier();
  const fake = new ScriptedDispatcher(hashForA);
  const escalations: { account: string; reasons: string[]; streak: number }[] = [];
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
  const config: PerpsMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber };
  const monitor = new PerpsMonitor({ reader, discovery, store, floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps), dispatcher: fake, log, config, valuationParams: PARAMS_V, notifier, onEscalate: (e) => escalations.push(e) });
  const { ProgressWatchdog } = await import("../src/watchdog.js");
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    return monitor.tick(watchdog.beginTick());
  };
  // Two shorts in distress: both +10 %, so a rung fires on each.
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
  evm.scene(PERP_ACCOUNT_A, 10);
  evm.scene(PERP_ACCOUNT_B, 10);
  return { evm, store, fake, sink, notifier, escalations, monitor, tick, close: () => store.close() };
}

const recordsOf = (store: KeeperStore<Address, Hex>, account: Address) => store.listDispatches().filter((d) => d.account === account && d.action !== "notify");

describe("RT-20261127-10: a SENT result whose txHash the store refuses, on the perps resume path", () => {
  it("control: a well-formed 32-byte hash — tick 1 records SENT, tick 2 resumes it (confirm) and evaluates both accounts", async () => {
    const r = await rig(hashOf("good-send"));
    try {
      const t1 = await r.tick();
      assert.equal(t1.evaluated, 2);
      const [recA] = recordsOf(r.store, A);
      assert.ok(recA, "a rung fired on A");
      assert.equal(recA.status, "SENT");
      const t2 = await r.tick();
      assert.equal(t2.resumed >= 1, true, "the SENT record was resumed");
      assert.equal(t2.evaluated, 2);
      assert.ok(t2.outcomes.some((o) => o.account === B));
      assert.equal(recordsOf(r.store, A)[0]!.status, "CONFIRMED");
    } finally {
      await r.close();
    }
  });

  it("a malformed hash ('0xdeadbeef'): tick 2 must still resolve, evaluate B, and take the bad record out of PENDING or tell a person", async () => {
    const r = await rig("0xdeadbeef");
    try {
      // Tick 1 (fire path): the refusal is caught per account — this part passes today.
      const t1 = await r.tick();
      assert.equal(t1.evaluated, 2);
      const oA = t1.outcomes.find((o) => o.account === A)!;
      assert.equal(oA.valuation, "READ_FAILED");
      assert.match(oA.error ?? "", /txHash malformed/);
      const [recA] = recordsOf(r.store, A);
      assert.ok(recA, "the rung on A left a record");
      assert.equal(recA.status, "PENDING", "the refused SENT write rolled back: the record waits for the resume path");
      const sendsBefore = r.fake.calls.filter((c) => c.record.account === A).length;

      // Tick 2 (resume path): the SAFE outcome.
      let t2: Awaited<ReturnType<typeof r.tick>> | null = null;
      let thrown: unknown = null;
      try {
        t2 = await r.tick();
      } catch (e) {
        thrown = e;
      }
      assert.ok(r.fake.calls.filter((c) => c.record.account === A).length > sendsBefore, "the resume path re-dispatched A's PENDING record");
      assert.equal(thrown, null, `tick() must resolve, but it rejected: ${thrown instanceof Error ? thrown.message : String(thrown)} — the keeper process would exit and every short go unwatched`);
      assert.ok(t2!.outcomes.some((o) => o.account === B), "the other account is still evaluated");
      const after = recordsOf(r.store, A)[0]!;
      const told = r.escalations.some((e) => e.account === A) || r.notifier.events.some((e) => e.account === A && e.severity === "critical");
      assert.ok(after.status !== "PENDING" || told, `the bad record is marked FAILED/ABANDONED or a person is told (status ${after.status})`);
    } finally {
      await r.close();
    }
  });
});
