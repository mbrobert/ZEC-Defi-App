import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { getAddress } from "viem";
import { HF_LADDER } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import type { KeeperEvent } from "../src/notify/notifier.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FACTORY, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

/**
 * RED TEAM RT-20261127-8 (Medium) — a flooded discovery window wedges the factory-log cursor for good.
 *
 * Flaw: agent/src/services/discovery.ts:51-79 — `scan` asks one `eth_getLogs` per fixed `chunkBlocks`
 * window; any error (a provider's "query returned more than N results", a range cap, the deadline) throws
 * out of the loop before `onWindow`, so `setCursor` (agent/src/monitors/healthMonitor.ts:614) never runs.
 * `discover` (healthMonitor.ts:591-617) restarts from the same `cursor + 1` every tick, and the failure is
 * only `log.error` (healthMonitor.ts:352-358) — no counter, no escalation, unlike the head read at :338-345.
 * `registerAccount` runs only inside `onWindow`, so every account created after the flooded window is
 * never registered, never valued, never protected. Anyone can flood: OilskinAccountFactory.createAccount
 * is permissionless, one AccountCreated per fresh owner. The perps monitor repeats the pattern
 * (agent/src/perps/monitor.ts:215-220, :312-335); this test proves the Base path.
 *
 * A fix must make true: a window whose getLogs keeps failing does not stop accounts created in LATER
 * windows from being registered and watched (bisect / shrink the range, or skip with a recorded gap), OR
 * repeated discovery failure delivers a CRITICAL escalation to the operator within a few ticks.
 *
 * The provider cap is MODELLED (K results per getLogs, -32005), not measured against a real RPC.
 */

const K = 10; // the modelled provider's per-response log cap
const FLOOD = 50; // attacker's AccountCreated logs, all in block 100
const FROM = 100n;
const HEAD = 3_000n;
const CHUNK = 2_000; // the production default (agent/src/config.ts discoveryChunkBlocks)
const VICTIM_BLOCK = 2_500n;
const TICKS = 5;

const addr = (prefix: string, i: number) => getAddress(`0x${prefix}${i.toString(16).padStart(40 - prefix.length, "0")}`) as Address;
const VICTIM = addr("dead", 1);
const VICTIM_OWNER = addr("beef", 1);

const CONFIG: MonitorConfig = {
  concurrency: 4,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: FROM,
  unknownEscalationStreak: 3,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 60,
  maxRecordStalls: 2,
  maxRungRefires: 0,
  clockDriftMaxS: 120,
};

/** A KeeperStore that never touches disk: state in memory, persist and lock checks are no-ops. */
function memoryStore(): KeeperStore {
  const never = fileURLToPath(new URL("./fixtures/redteam-discovery-wedge.never-written.json", import.meta.url));
  const s = new KeeperStore(never);
  const x = s as unknown as Record<string, unknown>;
  x.open = async () => {
    x.state = emptyState();
    x.locked = true;
  };
  x.close = async () => {
    x.locked = false;
  };
  x.persist = async () => undefined;
  x.assertLockOurs = async () => undefined;
  x.assertUntampered = async () => undefined;
  return s;
}

/** Model a provider that refuses any getLogs whose result exceeds K logs (Infura/QuickNode-style cap). */
function capGetLogs(chain: MockChain, cap: number): { refused: string[] } {
  const refused: string[] = [];
  const inner = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      const q = (args.params as { fromBlock: `0x${string}`; toBlock: `0x${string}` }[])[0]!;
      const from = BigInt(q.fromBlock);
      const to = BigInt(q.toBlock);
      const n = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to).length;
      if (n > cap) {
        refused.push(`${from}-${to}`);
        throw Object.assign(new Error(`query returned more than ${cap} results`), { code: -32005 });
      }
    }
    return inner(args);
  };
  return { refused };
}

class RecordingDispatcher implements Dispatcher {
  seen: string[] = [];
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.seen.push(intent.record.account.toLowerCase());
    return { status: "CONFIRMED", txHash: ("0x" + "22".repeat(32)) as `0x${string}` };
  }
  async confirm(): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as `0x${string}` };
  }
}

async function scene(opts: { flood: boolean }) {
  const chain = newMockChain();
  chain.blockNumber = HEAD;
  if (opts.flood) {
    for (let i = 0; i < FLOOD; i++) {
      const a = addr("f100d", i);
      chain.emitAccountCreated(addr("0e0e", i), a, FROM); // the attacker's throwaway accounts
    }
  }
  chain.emitAccountCreated(VICTIM_OWNER, VICTIM, VICTIM_BLOCK);
  cbBtcPosition(chain, VICTIM, debtForHf(1.02)); // well inside the ladder: the keeper must act
  const cap = capGetLogs(chain, K);

  const store = memoryStore();
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug");
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const discovery = new AccountDiscovery(client, {
    factory: FACTORY,
    event: accountCreatedEvent,
    argNames: { owner: "owner", account: "account" },
    chunkBlocks: CHUNK,
    deadlineMs: 500,
  });
  const escalations: { account: Address; reasons: string[] }[] = [];
  const events: KeeperEvent[] = [];
  const dispatcher = new RecordingDispatcher();
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new HealthMonitor({
    reader,
    discovery,
    store,
    ladder: HF_LADDER,
    dispatcher,
    log,
    config: CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: (e) => escalations.push(e),
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async (e) => (events.push(e), { personReached: true }) },
  });
  for (let t = 0; t < TICKS; t++) await monitor.tick(watchdog.beginTick());

  const victimRegistered = store.listAccounts().some((a) => a.account.toLowerCase() === VICTIM.toLowerCase());
  const victimActedOn = dispatcher.seen.includes(VICTIM.toLowerCase());
  const discoveryEscalated = events.some(
    (e) =>
      e.kind === "escalation" &&
      (e as { severity?: string }).severity === "critical" &&
      (e.reasons ?? []).some((r) => /discover|getLogs|cursor|factory log/i.test(r))
  );
  const cursor = store.cursor;
  await store.close();
  return { cap, sink, victimRegistered, victimActedOn, discoveryEscalated, cursor, events };
}

describe("RT-20261127-8: a flooded discovery window must not silently unprotect every later account", () => {
  it("CONTROL: without the flood, the victim created at block 2,500 is registered and acted on", async () => {
    const r = await scene({ flood: false });
    assert.equal(r.cap.refused.length, 0, "the cap never trips without the flood");
    assert.equal(r.victimRegistered, true, "the victim must be registered");
    assert.equal(r.victimActedOn, true, "the victim at HF 1.02 must be acted on");
    assert.equal(r.cursor, HEAD, "the cursor reaches the head");
  });

  it("SAFE OUTCOME: with 50 attacker logs in block 100 and a 10-result provider cap, the victim is still watched or the operator is told (critical)", async () => {
    const r = await scene({ flood: true });
    // The trigger really fired: every tick retried the same flooded first window.
    assert.ok(r.cap.refused.length >= TICKS, `the flooded window was refused each tick: ${JSON.stringify(r.cap.refused)}`);
    assert.ok(r.sink.lines.some((l) => l.includes("discovery failed")), "the failure is at least logged");

    const safe = (r.victimRegistered && r.victimActedOn) || r.discoveryEscalated;
    assert.ok(
      safe,
      `after ${TICKS} ticks the victim (created at block ${VICTIM_BLOCK}, HF 1.02) is unwatched and no one was told: ` +
        `registered=${r.victimRegistered}, actedOn=${r.victimActedOn}, cursor=${r.cursor}, ` +
        `refused windows=${JSON.stringify([...new Set(r.cap.refused)])}, ` +
        `critical discovery escalations=${r.discoveryEscalated}, events=${JSON.stringify(r.events.map((e) => e.kind))}`
    );
  });
});
