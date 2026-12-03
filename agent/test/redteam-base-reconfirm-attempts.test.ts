import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ladderFor } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";

/**
 * RED TEAM — RT-20261126-33 (Medium). Base twin of perps RV-state-3.
 *
 * Attacker: none needed — an ordinary slow inclusion (congestion in a crash) or a lagging
 * load-balanced RPC that answers "no receipt yet" for a few ticks, then one revert or one failed
 * receipt read. HealthMonitor.recordResult adds one to `attempts` on every result except a
 * REFUSED-waiting, so (1) every re-confirm of a still-unmined SENT and (2) every M-2 replay-guard
 * "still unmined, waiting" (returned as plain FAILED) spends an attempt. The first genuine failure
 * then finds the cap reached and the repay rung is ABANDONED with zero re-dispatches — in case 2
 * while its own transaction is still in the pool.
 *
 * Passing = the attack fails: waits are not attempts, the rung is re-dispatched, not abandoned.
 *
 * The store is a real KeeperStore whose disk persistence is stubbed (no fs writes in this file).
 */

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

/** A real KeeperStore (its mutate/validate logic intact) that never touches the disk. */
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

type Fn<T, R> = (a: T) => Promise<R> | R;
class ScriptedDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  confirms: DispatchRecord[] = [];
  dispatchScript: Fn<DispatchIntent, DispatchResult>[] = [];
  confirmScript: Fn<DispatchRecord, DispatchResult>[] = [];
  dispatchDefault: Fn<DispatchIntent, DispatchResult> = () => ({ status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as `0x${string}` });
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    return (this.dispatchScript.shift() ?? this.dispatchDefault)(intent);
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    this.confirms.push(record);
    const fn = this.confirmScript.shift();
    return fn ? fn(record) : { status: "CONFIRMED", txHash: record.txHash! };
  }
}

function rig() {
  const chain = newMockChain();
  const store = memoryStore();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug");
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 300 });
  const discovery = new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 });
  const dispatcher = new ScriptedDispatcher();
  const escalations: { account: Address; reasons: string[] }[] = [];
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new HealthMonitor({
    reader,
    discovery,
    store,
    ladder: ladderFor(1.25),
    entryHf: null,
    dispatcher,
    log,
    config: CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: (e) => escalations.push(e),
    onFatal: () => undefined,
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const tick = async () => {
    await monitor.tick(watchdog.beginTick());
    chain.nowS += 30n; // the 30 s poll
  };
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15)); // the repay rung, not the last resort
  return { chain, store, dispatcher, tick, escalations, sink };
}

const TX = ("0x" + "77".repeat(32)) as `0x${string}`;

describe("RT-20261126-33 · Base: re-confirms of an unmined SENT and M-2 replay-guard waits are not attempts", () => {
  it("case 1: SENT sits unmined two ticks, then reverts once — the repay rung is re-dispatched, not ABANDONED", async () => {
    const r = rig();
    r.dispatcher.dispatchScript.push(() => ({ status: "SENT", txHash: TX }));
    await r.tick(); // fresh dispatch: SENT, attempt 1
    assert.equal(r.dispatcher.calls.length, 1, "harness: the repay rung fired");
    const key = r.dispatcher.calls[0].record.key;
    assert.match(key, /:repay$/, "harness: the repay rung, not the last resort");
    assert.equal(r.store.getDispatch(key)?.attempts, 1, "harness: the dispatch is attempt 1");

    r.dispatcher.confirmScript.push(() => ({ status: "SENT", txHash: TX }), () => ({ status: "SENT", txHash: TX }));
    await r.tick(); // no receipt yet
    await r.tick(); // still no receipt
    assert.equal(r.dispatcher.confirms.length, 2, "harness: both waits were re-confirms of the same tx");
    const attemptsAfterWaits = r.store.getDispatch(key)?.attempts;

    r.dispatcher.confirmScript.push(() => ({ status: "FAILED", error: "transaction reverted on-chain" }));
    await r.tick(); // the one real failure
    assert.equal(r.store.getDispatch(key)?.status, "FAILED", "harness: the revert was recorded");
    await r.tick(); // resume: retry under the same key
    const rec = r.store.getDispatch(key);
    assert.notEqual(rec?.status, "ABANDONED", `attacker got the repay rung ABANDONED after one real failure: ${rec?.error}`);
    assert.equal(r.dispatcher.calls.length, 2, `attacker got zero re-dispatches of the repay rung (dispatch calls=${r.dispatcher.calls.length})`);
    assert.equal(attemptsAfterWaits, 1, `attacker inflated attempts with two re-confirms of an unmined tx: attempts=${attemptsAfterWaits} (a re-confirm is not an attempt, RV-state-3)`);
  });

  it("control: a rung whose dispatch genuinely FAILS max times is still ABANDONED", async () => {
    const r = rig();
    r.dispatcher.dispatchDefault = () => ({ status: "FAILED", error: "rpc down" });
    for (let i = 0; i < 4; i++) await r.tick();
    const key = r.dispatcher.calls[0].record.key;
    assert.equal(r.dispatcher.calls.length, 3);
    assert.equal(r.store.getDispatch(key)?.status, "ABANDONED");
  });

  it("case 2: the first send is still in the pool — the real replay guard's waits do not spend attempts, the record is not ABANDONED", async () => {
    const r = rig();
    // The real KeeperDispatcher, at the M-2 replay guard: nonce 0 is in the pool (pending 1 > sent 0 = latest).
    const nonceReads: string[] = [];
    const fakeClient = {
      getTransactionCount: async ({ blockTag }: { blockTag?: string }) => (nonceReads.push(blockTag ?? "latest"), blockTag === "pending" ? 1 : 0),
    };
    const real = new KeeperDispatcher({
      client: fakeClient as never,
      wallet: {} as never,
      keeper: OWNER_A,
      router: FACTORY,
      lpVenue: FACTORY,
      usdc: USDC,
      reader: {} as never,
      ladder: ladderFor(1.25),
      log: new Logger(memorySink().sink, "debug"),
      config: { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 },
      now: () => new Date(Number(r.chain.nowS) * 1000),
    } as never);
    const replays: DispatchResult[] = [];
    // Tick 1: the send went out under nonce 0 (persisted pre-send), then the call itself failed.
    r.dispatcher.dispatchScript.push(async (intent) => {
      await intent.persistBeforeSend?.({ nonce: 0, closeIds: [] });
      return { status: "FAILED", error: "eth_sendRawTransaction: response lost after broadcast" };
    });
    // Every later resume goes through the real dispatcher's replay guard.
    r.dispatcher.dispatchDefault = async (intent) => {
      const res = await real.dispatch(intent);
      replays.push(res);
      return res;
    };
    await r.tick();
    const key = r.dispatcher.calls[0].record.key;
    assert.equal(r.store.getDispatch(key)?.sentNonce, 0, "harness: the pre-send nonce was persisted");
    assert.equal(r.store.getDispatch(key)?.attempts, 1, "harness: the lost send is attempt 1");

    await r.tick();
    await r.tick();
    assert.equal(replays.length, 2, "harness: both resumes reached the real replay guard");
    assert.ok(replays.every((x) => x.status !== "SENT"), "harness: the guard sent nothing while nonce 0 is unmined");
    assert.match(JSON.stringify(replays[0]), /still unmined/, "harness: the guard's wait verdict");
    const attemptsAfterWaits = r.store.getDispatch(key)?.attempts;

    await r.tick();
    const rec = r.store.getDispatch(key);
    assert.notEqual(
      rec?.status,
      "ABANDONED",
      `attacker got the repay rung ABANDONED while its own tx is still in the pool and nobody confirms it: ${rec?.error}`
    );
    assert.equal(attemptsAfterWaits, 1, `attacker turned two replay-guard waits into attempts: attempts=${attemptsAfterWaits} (the guard's FAILED carries no waiting flag)`);
  });
});
