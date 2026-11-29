/**
 * Next up 0 (2026-11-27, fresh-eyes review of 31d5473): two perps send-tracking races left after the cap fixes.
 *
 * Race 1 — a broadcast still on its way read as "never reached the node". The replay guard reads `pending == sent`
 * as "never reached the node". That is safe for a REPLAY (pinned to the same nonce, the two can only collide) but
 * not for ABANDONING a record at the attempt cap: an earlier attempt's `writeContract` can pass its deadline with
 * the request still in flight (the deadline rejects; the viem request runs on to the transport's own timeout). A
 * later attempt that fails before sending then reached the cap, `sendSettled` said "settled", the record was
 * ABANDONED — out of the in-flight view — and the late send could land beside a deeper rung's.
 *
 * Race 2 — a retired dispatch still sends. The monitor's deadline gives up on a dispatch, but the dispatch keeps
 * running on the tick's signal (`handle.end()` does not abort it). Its `persistBeforeSend` checked neither the
 * record's status nor whether a newer attempt had begun, so it could write a nonce onto a record a later attempt
 * had ABANDONED and broadcast.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import type { HfRungId } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { KeeperPerpsDispatcher, type PerpsDispatchIntent, type PerpsDispatchRecord, type PerpsDispatchResult, type PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE, rung0 } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
const A = PERP_ACCOUNT_A.toLowerCase() as Address;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "perps-send-races.never-written.json");

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** A keeper wallet whose broadcasts wait on `gate` while `held`, then go to the fake chain (or fail, if `lost`). */
function gatedWallet(evm: FakeHyperEvm) {
  const real = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
  const ctl = { held: true, lost: false, gate: deferred(), done: 0 };
  const wallet = {
    ...real,
    // the broadcast (since RT-20261128-1's fifth design the keeper signs, journals, then sends the raw bytes)
    sendRawTransaction: (async (args: Parameters<typeof real.sendRawTransaction>[0]) => {
      try {
        if (ctl.held) await ctl.gate.promise;
        if (ctl.lost) throw new Error("mock: the request never reached the node");
        return await real.sendRawTransaction(args);
      } finally {
        ctl.done++;
      }
    }) as typeof real.sendRawTransaction,
  } as typeof real;
  return { wallet, ctl };
}

function keeperDispatcher(evm: FakeHyperEvm, wallet: ReturnType<typeof gatedWallet>["wallet"], deadlineMs: number, wrap?: (c: ReturnType<FakeHyperEvm["chain"]["publicClient"]>) => ReturnType<FakeHyperEvm["chain"]["publicClient"]>) {
  const base = evm.chain.publicClient();
  const client = wrap ? wrap(base) : base;
  return new KeeperPerpsDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    venue: VENUE,
    reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    deriskFractionBps: 3_333,
    planMarginBps: 50,
    actionDelayBlocks: 0,
    deadlineMs,
    log: new Logger(memorySink().sink, "debug", { svc: "test" }),
  });
}

const record = (rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord => ({
  key: `${PERP_ACCOUNT_A}:1:1:repay`,
  account: PERP_ACCOUNT_A,
  episode: 1,
  seq: 1,
  action: "repay",
  rung,
  hf: 1.5,
  status: "PENDING",
  attempts: 0,
  createdAt: "2026-11-27T00:00:00.000Z",
  updatedAt: "2026-11-27T00:00:00.000Z",
  disarmHf: rung0(rung).disarmHfBps / 10_000,
  ...over,
});

function monitorOver(evm: FakeHyperEvm, dispatcher: PerpsDispatcher, dispatchDeadlineMs: number) {
  const client = evm.chain.publicClient();
  const store = memoryStore();
  const escalations: { account: string; reasons: string[] }[] = [];
  const config: PerpsMonitorConfig = { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber };
  const monitor = new PerpsMonitor({
    reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
    discovery: new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 }),
    store,
    floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
    dispatcher,
    log: new Logger(memorySink().sink, "debug"),
    config,
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    notifier: new RecordingNotifier(),
    onEscalate: (e) => escalations.push(e),
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { store, monitor, escalations, tick: () => monitor.tick(watchdog.beginTick()) };
}

describe("race 1: a broadcast still on its way is not a settled send", () => {
  it("sendSettled is false while this process's request under that nonce is in flight, though the node shows nothing under it yet", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { wallet, ctl } = gatedWallet(evm);
    const d = keeperDispatcher(evm, wallet, 100);
    let nonce: number | undefined;
    const r = await d.dispatch({ record: record("repay"), persistBeforeSend: async (i) => void (nonce = i.nonce) });
    assert.equal(r.status, "FAILED");
    assert.match((r as { error: string }).error, /send failed: DeadlineError/);
    assert.equal(nonce, 0, "the nonce was persisted before the broadcast");
    assert.equal(evm.sent.length, 0, "the node holds nothing under nonce 0 yet (pending == sent)");
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), false, "the request is still on its way: not settled");

    ctl.lost = true;
    ctl.gate.release();
    while (ctl.done === 0) await sleep(1);
    assert.equal(evm.sent.length, 0);
    // RT-20261128-1, fifth design: a request that failed may still have reached the node — it is never assumed lost.
    // The journaled bytes are re-broadcast until a receipt tells which version under nonce 0 mined.
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), false, "the request is over, but its bytes may be in the pool: not settled");
  });

  it("a replay while the first broadcast is still on its way waits and sends nothing; once it lands, nothing is sent beside it", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { wallet, ctl } = gatedWallet(evm);
    const d = keeperDispatcher(evm, wallet, 100);
    const first = await d.dispatch({ record: record("repay"), persistBeforeSend: async () => undefined });
    assert.equal(first.status, "FAILED");
    const replay = await d.dispatch({ record: record("repay", { sentNonce: 0 }), persistBeforeSend: async () => undefined });
    assert.equal(replay.status, "FAILED");
    assert.equal((replay as { waiting?: boolean }).waiting, true);
    assert.match((replay as { error: string }).error, /still on its way from this keeper/);
    ctl.held = false;
    ctl.gate.release();
    while (ctl.done < 1) await sleep(1);
    assert.equal(evm.sent.length, 1, "only the first send landed");
  });

  it("a replay of a send whose request failed re-broadcasts the same bytes — never a new protect under another nonce (RT-20261128-1, fifth design)", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { wallet, ctl } = gatedWallet(evm);
    ctl.held = false;
    ctl.lost = true; // the first broadcast fails at the transport
    const d = keeperDispatcher(evm, wallet, 1_000);
    const rec = record("repay");
    let persisted: number | undefined;
    const first = await d.dispatch({ record: rec, persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(first.status, "FAILED");
    assert.equal(persisted, 0);
    ctl.lost = false; // the node answers again
    persisted = undefined;
    const r = await d.dispatch({ record: { ...rec, status: "FAILED", attempts: 1, sentNonce: 0 }, persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(r.status, "FAILED");
    assert.equal((r as { waiting?: boolean }).waiting, true);
    assert.equal(persisted, undefined, "no new nonce persisted");
    assert.equal(evm.sent.length, 1, "the first send's own bytes, re-broadcast — and nothing beside them");
    assert.equal(evm.sent[0]!.nonce, 0);
  });

  it("a record whose broadcast is in flight waits (no attempt charged) and is never abandoned; once the late send lands and settles, the cap lets it go with that one send", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { wallet, ctl } = gatedWallet(evm);
    const r = monitorOver(evm, keeperDispatcher(evm, wallet, 100), 5_000);
    await r.store.open();
    const protect = () => r.store.listDispatches({ account: A }).find((d) => d.action !== "notify");
    try {
      evm.advance();
      await r.tick(); // fires: nonce 0 persisted, the broadcast times out with the request still on its way
      const first = protect();
      assert.ok(first, "a protect record was made");
      assert.equal(first!.sentNonce, 0);
      assert.equal(first!.status, "FAILED");
      // every later attempt would fail before it sends (the position read reverts)
      evm.failing.add("position");
      for (let i = 0; i < 4; i++) {
        evm.advance();
        await r.tick();
        assert.notEqual(protect()!.status, "ABANDONED", `tick ${i + 2}: abandoned with its broadcast still on its way`);
        assert.equal(protect()!.attempts, 1, `tick ${i + 2}: a wait on its own broadcast is not an attempt`);
        assert.match(protect()!.error ?? "", /still on its way from this keeper/);
      }
      assert.equal(evm.sent.length, 0);

      // the late broadcast lands; the record is judged by what landed and, failing before it sends again, reaches
      // the cap and is let go — with that one send and no second
      ctl.gate.release();
      while (ctl.done === 0) await sleep(1);
      assert.equal(evm.sent.length, 1, "the late send landed under nonce 0");
      assert.equal(evm.sent[0]!.nonce, 0);
      for (let i = 0; i < 5 && protect()!.status !== "ABANDONED"; i++) {
        evm.advance();
        await r.tick();
      }
      assert.equal(protect()!.status, "ABANDONED", "once the send is over and settled, the cap abandons it");
      assert.equal(evm.sent.length, 1, "no second protect");
    } finally {
      await r.store.close();
    }
  });
});

describe("race 2: a dispatch the monitor gave up on never persists a nonce or sends", () => {
  /** The first protect dispatch waits on a gate past the monitor's deadline; every later one fails before sending. */
  class Zombie implements PerpsDispatcher {
    gate = deferred();
    calls = 0;
    zombieDone = false;
    persistRefused: string[] = [];
    sends = 0;
    async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
      if (intent.record.action === "notify") return { status: "NOTIFIED" };
      this.calls++;
      if (this.calls > 1) return { status: "FAILED", error: "simulation failed: rpc" };
      await this.gate.promise;
      try {
        await intent.persistBeforeSend!({ nonce: 7, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
        this.sends++; // the real dispatcher broadcasts only after a successful persist
      } catch (e) {
        this.persistRefused.push(e instanceof Error ? e.message : String(e));
      } finally {
        this.zombieDone = true;
      }
      return { status: "SENT", txHash: keccak256(toHex("zombie")) };
    }
    async confirm(rec: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
      return { status: "CONFIRMED", txHash: rec.txHash! };
    }
    async sendSettled(rec: PerpsDispatchRecord): Promise<boolean> {
      return rec.sentNonce === undefined;
    }
  }

  async function run(ticksAfter: number) {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const z = new Zombie();
    const r = monitorOver(evm, z, 50);
    await r.store.open();
    evm.advance();
    await r.tick(); // fires; the dispatch passes the monitor's 50 ms deadline and keeps running
    for (let i = 0; i < ticksAfter; i++) {
      evm.advance();
      await r.tick();
    }
    const before = r.store.listDispatches({ account: A }).find((d) => d.action !== "notify")!;
    z.gate.release();
    while (!z.zombieDone) await sleep(1);
    const after = r.store.listDispatches({ account: A }).find((d) => d.key === before.key)!;
    await r.store.close();
    return { z, before, after };
  }

  it("after a newer attempt of the same record began: its persist is refused and nothing is sent", async () => {
    const { z, before, after } = await run(1);
    assert.ok(z.calls >= 2, "a newer attempt ran");
    assert.notEqual(before.status, "ABANDONED");
    assert.equal(z.sends, 0, "the retired dispatch broadcast");
    assert.equal(z.persistRefused.length, 1);
    assert.equal(after.sentNonce, undefined, "the retired dispatch wrote its nonce onto the record");
  });

  it("while a newer attempt of the same record is still running: its persist is refused, the newer one's is not", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const second = deferred();
    let secondPersisted = false;
    class TwoLive extends Zombie {
      override async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
        if (intent.record.action !== "notify" && this.calls === 1) {
          this.calls++;
          await second.promise; // the newer attempt is live while the zombie wakes
          await intent.persistBeforeSend!({ nonce: 8, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
          secondPersisted = true;
          return { status: "FAILED", error: "send failed: rpc" };
        }
        return super.dispatch(intent);
      }
    }
    const z = new TwoLive();
    const r = monitorOver(evm, z, 5_000);
    // the first attempt's deadline is short: give the monitor 50 ms for tick 1 only
    (r.monitor as unknown as { d: { config: PerpsMonitorConfig } }).d.config.dispatchDeadlineMs = 50;
    await r.store.open();
    try {
      evm.advance();
      await r.tick(); // the first attempt is given up on and keeps running
      (r.monitor as unknown as { d: { config: PerpsMonitorConfig } }).d.config.dispatchDeadlineMs = 5_000;
      evm.advance();
      const tick2 = r.tick(); // the newer attempt starts and waits
      while (z.calls < 2) await sleep(1);
      z.gate.release();
      while (!z.zombieDone) await sleep(1);
      assert.equal(z.sends, 0, "the retired dispatch broadcast while a newer attempt was live");
      assert.match(z.persistRefused[0] ?? "", /attempt retired/);
      second.release();
      await tick2;
      assert.equal(secondPersisted, true, "the live attempt still persists");
      const rec = r.store.listDispatches({ account: A }).find((d) => d.action !== "notify")!;
      assert.equal(rec.sentNonce, 8, "the record carries the live attempt's nonce, not the retired one's");
    } finally {
      await r.store.close();
    }
  });

  it("after a later attempt ABANDONED the record: its persist is refused, the record stays ABANDONED with no nonce", async () => {
    const { z, before, after } = await run(4);
    assert.equal(before.status, "ABANDONED", "the record reached the cap and was abandoned while the dispatch ran on");
    assert.equal(z.sends, 0, "the retired dispatch broadcast onto an ABANDONED record");
    assert.equal(z.persistRefused.length, 1);
    assert.equal(after.status, "ABANDONED");
    assert.equal(after.sentNonce, undefined);
  });
});
