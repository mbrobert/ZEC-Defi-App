/**
 * Next up 68 (RT-20261127-8): a factory-log window the provider refuses is read again in halves, down to a single
 * block. Every half that reads is registered (the cursor advances right up to the block that cannot be read); a single
 * block that still fails is passed over (RT-20261129-11, triage bypass 4): discovery reads on past it, but the cursor
 * holds before it — never skipped, since a real account may sit in it — and it is read again every tick. A discovery
 * that fails three ticks running pages the operator critically, again every third tick, on Base and on perps alike.
 * A read that times out shrinks the next tick's window (review W10-R1), so a slow provider still lets it progress.
 */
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
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AbortedError } from "../src/services/deadline.js";
import { AccountDiscovery, DiscoveryPassedOverError, DiscoveryRefusedError, type DiscoveredAccount } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FACTORY, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, VENUE } from "./perpsFixtures.js";

const addr = (prefix: string, i: number) => getAddress(`0x${prefix}${i.toString(16).padStart(40 - prefix.length, "0")}`) as Address;
const CAP = 10;
const CHUNK = 2_000;

/** A provider that refuses a getLogs whose result exceeds `cap` (or every getLogs while `down`). Counts the reads. */
function provider(chain: MockChain, cap: number) {
  const s = {
    reads: [] as string[],
    refused: [] as string[],
    cap,
    down: false,
    onRead: null as null | (() => void),
    hang: null as null | { block: bigint; ms: number },
    /** A provider with no result cap that answers any range over `blocks` long only after `ms` (review W10-R1). */
    slowAbove: null as null | { blocks: bigint; ms: number },
  };
  const inner = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      const q = (args.params as { fromBlock: `0x${string}`; toBlock: `0x${string}` }[])[0]!;
      const from = BigInt(q.fromBlock);
      const to = BigInt(q.toBlock);
      s.reads.push(`${from}-${to}`);
      s.onRead?.();
      // A provider that answers a heavy range slowly (and then refuses it) instead of refusing at once.
      if (s.hang && from <= s.hang.block && s.hang.block <= to) await new Promise((r) => setTimeout(r, s.hang!.ms));
      if (s.slowAbove && to - from + 1n > s.slowAbove.blocks) await new Promise((r) => setTimeout(r, s.slowAbove!.ms));
      const n = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to).length;
      if (s.down || n > s.cap) {
        s.refused.push(`${from}-${to}`);
        throw Object.assign(new Error(s.down ? "mock: node down" : `query returned more than ${s.cap} results`), { code: -32005 });
      }
    }
    return inner(args);
  };
  return s;
}

function discoveryOn(chain: MockChain, deadlineMs = 500): AccountDiscovery {
  return new AccountDiscovery(chain.publicClient(), {
    factory: FACTORY,
    event: accountCreatedEvent,
    argNames: { owner: "owner", account: "account" },
    chunkBlocks: CHUNK,
    deadlineMs,
  });
}

async function scanAll(d: AccountDiscovery, from: bigint, to: bigint, signal?: AbortSignal) {
  const windows: { found: DiscoveredAccount[]; last: bigint }[] = [];
  let error: unknown = null;
  try {
    await d.scan(from, to, async (found, last) => void windows.push({ found, last }), signal);
  } catch (e) {
    error = e;
  }
  return { windows, error, accounts: windows.flatMap((w) => w.found.map((f) => f.account.toLowerCase())), last: windows.at(-1)?.last ?? null };
}

describe("Next up 68: AccountDiscovery reads a refused window in halves, down to one block", () => {
  it("a flood spread one log per block (blocks 100-149, cap 10) is read whole: every account, cursor at the head", async () => {
    const chain = newMockChain();
    for (let i = 0; i < 50; i++) chain.emitAccountCreated(addr("0e0e", i), addr("f100d", i), 100n + BigInt(i));
    const victim = addr("dead", 1);
    chain.emitAccountCreated(addr("beef", 1), victim, 2_500n);
    const p = provider(chain, CAP);
    const r = await scanAll(discoveryOn(chain), 100n, 3_000n);
    assert.equal(r.error, null);
    assert.equal(r.accounts.length, 51);
    assert.ok(r.accounts.includes(victim.toLowerCase()));
    assert.equal(r.last, 3_000n);
    assert.ok(p.refused.length > 0, "the cap really tripped");
    // windows are contiguous and in block order: each ends before the next one's first block
    const lasts = r.windows.map((w) => w.last);
    assert.deepEqual([...lasts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), lasts);
  });

  it("one block holding 50 logs is passed over: accounts before AND after it registered, the cursor held just before it, the block named", async () => {
    const chain = newMockChain();
    const early = addr("ea1e", 1);
    chain.emitAccountCreated(addr("beef", 2), early, 60n);
    for (let i = 0; i < 50; i++) chain.emitAccountCreated(addr("0e0e", i), addr("f100d", i), 100n);
    const victim = addr("dead", 1);
    chain.emitAccountCreated(addr("beef", 1), victim, 2_500n);
    provider(chain, CAP);
    const d = discoveryOn(chain);
    const r = await scanAll(d, 50n, 3_000n);
    assert.ok(r.error instanceof DiscoveryPassedOverError, `a DiscoveryPassedOverError, got ${String(r.error)}`);
    assert.deepEqual((r.error as DiscoveryPassedOverError).blocks, [100n]);
    assert.deepEqual(r.accounts, [early.toLowerCase(), victim.toLowerCase()], "the account after the refused block is registered");
    assert.equal(r.last, 99n, "the cursor moves right up to the block that cannot be read, and no further");
    // Next tick: only the passed block is read again (the rest was read ahead), and it still throws.
    const again = await scanAll(d, 100n, 3_000n);
    assert.ok(again.error instanceof DiscoveryPassedOverError);
    assert.equal(again.windows.length, 0);
  });

  it("a node that is down costs ⌈log2 2000⌉ + 2 = 13 reads, never 2^11, and does not shrink the window", async () => {
    const chain = newMockChain();
    const p = provider(chain, CAP);
    p.down = true;
    const d = discoveryOn(chain);
    const r = await scanAll(d, 100n, 3_000n);
    assert.ok(r.error instanceof DiscoveryRefusedError, `a DiscoveryRefusedError, got ${String(r.error)}`);
    assert.equal(p.reads.length, 13, JSON.stringify(p.reads));
    assert.equal(r.windows.length, 0);
    assert.equal(d.windowBlocks(), CHUNK);
  });

  it("review W10-R1: a provider that answers a long range too slowly (no result cap) still lets every tick make progress", async () => {
    const chain = newMockChain();
    for (let i = 0; i < 50; i++) chain.emitAccountCreated(addr("0e0e", i), addr("f100d", i), 100n + BigInt(i));
    const victim = addr("dead", 1);
    chain.emitAccountCreated(addr("beef", 1), victim, 2_500n);
    const p = provider(chain, 1_000_000);
    p.slowAbove = { blocks: 100n, ms: 300 }; // a range over 100 blocks answers after 300 ms; the read deadline is 150 ms
    const d = discoveryOn(chain, 150);
    let cursor = 99n;
    const cursors: bigint[] = [];
    const accounts = new Set<string>();
    let smallest = d.windowBlocks();
    for (let t = 0; t < 12 && cursor < 3_000n; t++) {
      const r = await scanAll(d, cursor + 1n, 3_000n);
      smallest = Math.min(smallest, d.windowBlocks());
      for (const a of r.accounts) accounts.add(a);
      if (r.last !== null) cursor = r.last;
      cursors.push(cursor);
    }
    assert.equal(cursor, 3_000n, `the cursor reaches the head: ${cursors.join(",")}`);
    assert.ok(accounts.has(victim.toLowerCase()));
    assert.equal(accounts.size, 51);
    assert.ok(smallest <= 100, `the window shrank to what the provider answers in time: ${smallest}`);
    // Once the provider is fast again, scans with nothing refused grow the window back to chunkBlocks.
    p.slowAbove = null;
    for (let t = 0; t < 12; t++) await scanAll(d, 3_001n, 3_000n + BigInt(t));
    assert.equal(d.windowBlocks(), CHUNK);
  });

  it("an aborted tick is never split: one read, the abort passed on", async () => {
    const chain = newMockChain();
    for (let i = 0; i < 50; i++) chain.emitAccountCreated(addr("0e0e", i), addr("f100d", i), 100n);
    const p = provider(chain, CAP);
    const ac = new AbortController();
    p.onRead = () => ac.abort(new Error("tick over"));
    const r = await scanAll(discoveryOn(chain), 100n, 3_000n, ac.signal);
    assert.ok(r.error instanceof AbortedError, `an AbortedError, got ${String(r.error)}`);
    assert.equal(p.reads.length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The monitors: a failing discovery pages the operator.

const BASE_CONFIG: MonitorConfig = {
  concurrency: 4,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: 50n,
  unknownEscalationStreak: 3,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 60,
  maxRecordStalls: 2,
  maxRungRefires: 0,
  clockDriftMaxS: 120,
};

function memoryStore(): KeeperStore {
  const never = fileURLToPath(new URL("./fixtures/discovery-split.never-written.json", import.meta.url));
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

const isDiscoveryPage = (e: KeeperEvent) =>
  e.kind === "escalation" && e.severity === "critical" && (e.reasons ?? []).some((r) => /new accounts (are not being found|may be missed)/.test(r));

async function baseScene(opts: { flood: "one-block" | "spread" }) {
  const chain = newMockChain();
  chain.blockNumber = 3_000n;
  const early = addr("ea1e", 1);
  chain.emitAccountCreated(addr("beef", 2), early, 60n);
  for (let i = 0; i < 50; i++) chain.emitAccountCreated(addr("0e0e", i), addr("f100d", i), opts.flood === "one-block" ? 100n : 100n + BigInt(i));
  const victim = addr("dead", 1);
  chain.emitAccountCreated(addr("beef", 1), victim, 2_500n);
  cbBtcPosition(chain, victim, debtForHf(1.02));
  const p = provider(chain, CAP);
  const store = memoryStore();
  await store.open();
  const sink = memorySink();
  const client = chain.publicClient();
  const events: KeeperEvent[] = [];
  const dispatcher = new RecordingDispatcher();
  const monitor = new HealthMonitor({
    reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 }),
    discovery: discoveryOn(chain),
    store,
    ladder: HF_LADDER,
    dispatcher,
    log: new Logger(sink.sink, "debug"),
    config: BASE_CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async (e) => (events.push(e), { personReached: true }) },
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const pagesAfter: number[] = [];
  const tick = async () => {
    await monitor.tick(watchdog.beginTick());
    pagesAfter.push(events.filter(isDiscoveryPage).length);
  };
  const registered = (a: Address) => store.listAccounts().some((r) => r.account.toLowerCase() === a.toLowerCase());
  return { chain, p, store, sink, events, dispatcher, tick, pagesAfter, registered, early, victim };
}

describe("Next up 68: the Base monitor pages a discovery that keeps failing", () => {
  it("a spread flood: the victim at block 2,500 is registered and acted on, and nobody is paged", async () => {
    const s = await baseScene({ flood: "spread" });
    await s.tick();
    assert.ok(s.p.refused.length > 0, "the cap really tripped");
    assert.equal(s.registered(s.victim), true);
    assert.ok(s.dispatcher.seen.includes(s.victim.toLowerCase()));
    assert.equal(s.store.cursor, 3_000n);
    assert.equal(s.events.filter(isDiscoveryPage).length, 0);
  });

  it("a one-block flood: the block is passed over, the victim after it registered and acted on; the cursor holds just before it; critical page on the 3rd failing tick, again on the 6th, naming the block", async () => {
    const s = await baseScene({ flood: "one-block" });
    for (let t = 0; t < 7; t++) await s.tick();
    assert.equal(s.registered(s.early), true, "the account before the refused block is registered");
    assert.equal(s.registered(s.victim), true, "the account after the refused block is registered (RT-20261129-11, triage bypass 4)");
    assert.ok(s.dispatcher.seen.includes(s.victim.toLowerCase()), "and acted on");
    assert.equal(s.store.cursor, 99n);
    assert.deepEqual(s.pagesAfter, [0, 0, 1, 1, 1, 2, 2]);
    const page = s.events.find(isDiscoveryPage)!;
    const text = page.reasons!.join(" ");
    assert.match(text, /block 100/);
    assert.match(text, /cursor/);
  });

  it("recovery: once the block reads, the counter resets, the victim is registered, and 'discovery resumed' is logged", async () => {
    const s = await baseScene({ flood: "one-block" });
    for (let t = 0; t < 3; t++) await s.tick();
    assert.equal(s.pagesAfter.at(-1), 1);
    s.p.cap = 1_000; // the operator moved to a provider with a higher limit
    await s.tick();
    assert.equal(s.registered(s.victim), true);
    assert.equal(s.store.cursor, 3_000n);
    assert.ok(s.sink.lines.some((l) => l.includes("discovery resumed")));
    // a fresh failure streak needs three ticks again
    s.p.down = true;
    s.chain.blockNumber = 3_100n;
    for (let t = 0; t < 2; t++) await s.tick();
    assert.equal(s.pagesAfter.at(-1), 1, "no page on the 1st and 2nd ticks of a new streak");
    await s.tick();
    assert.equal(s.pagesAfter.at(-1), 2);
  });
});

class PerpsNoopDispatcher implements PerpsDispatcher {
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "33".repeat(32)) as `0x${string}` };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

describe("Next up 68: the perps monitor pages a discovery that keeps failing", () => {
  it("a one-block flood on the HyperEVM factory pages critically on the 3rd failing tick", async () => {
    const evm = new FakeHyperEvm();
    const from = evm.chain.blockNumber;
    for (let i = 1; i <= 50; i++) evm.addAccount(addr("5a", i), addr("bad", i), null, { szi: 0n, entry: null });
    // provider() reads the factory's logs straight off the mock chain; the perps factory is the chain's factory
    assert.ok(evm.chain.logs.filter((l) => l.blockNumber === from).length >= 50);
    const p = provider(evm.chain, CAP);
    const store = memoryStore();
    await store.open();
    const events: KeeperEvent[] = [];
    const client = evm.chain.publicClient();
    const monitor = new PerpsMonitor({
      reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
      discovery: new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 }),
      store: store as never,
      floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
      dispatcher: new PerpsNoopDispatcher(),
      log: new Logger(memorySink().sink, "error"),
      config: { concurrency: 4, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: from, settleBlocks: 10 },
      valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
      notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async (e) => (events.push(e), { personReached: true }) },
    });
    const watchdog = new ProgressWatchdog({ stallMs: 60_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    const pages: number[] = [];
    for (let t = 0; t < 3; t++) {
      evm.advance();
      await monitor.tick(watchdog.beginTick());
      pages.push(events.filter(isDiscoveryPage).length);
    }
    assert.ok(p.refused.length >= 3, "the cap really tripped");
    assert.deepEqual(pages, [0, 0, 1]);
    assert.match(events.find(isDiscoveryPage)!.reasons!.join(" "), new RegExp(`block ${from}`));
  });
});

describe("Next up 68 review (High): refused reads never outlast the watchdog", () => {
  it("slow refusals: the tick is not aborted, known accounts are still protected, the 3rd failing tick pages, and discovery still progresses (review W10-R1)", async () => {
    const chain = newMockChain();
    chain.blockNumber = 80n;
    const early = addr("ea1e", 1);
    chain.emitAccountCreated(addr("beef", 2), early, 60n);
    cbBtcPosition(chain, early, debtForHf(1.02));
    for (let i = 0; i < 50; i++) chain.emitAccountCreated(addr("0e0e", i), addr("f100d", i), 100n);
    const p = provider(chain, CAP);
    const store = memoryStore();
    await store.open();
    const events: KeeperEvent[] = [];
    const dispatcher = new RecordingDispatcher();
    const client = chain.publicClient();
    const DEADLINE = 120;
    const monitor = new HealthMonitor({
      reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 2_000 }),
      discovery: discoveryOn(chain, DEADLINE),
      store,
      ladder: HF_LADDER,
      dispatcher,
      log: new Logger(memorySink().sink, "error"),
      config: { ...BASE_CONFIG, maxDispatchAttempts: 100, maxRungRefires: 100 },
      now: () => new Date(Number(chain.nowS) * 1000),
      notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async (e) => (events.push(e), { personReached: true }) },
    });
    // The stall time is above one read deadline (the config's only rule) but below two.
    const watchdog = new ProgressWatchdog({ stallMs: 200, backoff: { initialMs: 1, maxMs: 2, factor: 2 } });
    const timer = setInterval(() => watchdog.check(), 10);
    try {
      const r0 = await monitor.tick(watchdog.beginTick()); // head 80: the early account is registered
      assert.equal(r0.aborted, false);
      assert.equal(store.cursor, 80n);
      chain.blockNumber = 3_000n;
      p.hang = { block: 100n, ms: 90 }; // each read over block 100 takes 90 ms, then is refused
      const victim = addr("dead", 1);
      chain.emitAccountCreated(addr("beef", 1), victim, 2_500n);
      const pages: number[] = [];
      const aborted: boolean[] = [];
      const cursors: (bigint | null)[] = [];
      const TICKS = 10;
      for (let t = 0; t < TICKS; t++) {
        dispatcher.seen.length = 0;
        let rep;
        try {
          rep = await monitor.tick(watchdog.beginTick());
        } catch (e) {
          aborted.push(true);
          pages.push(events.filter(isDiscoveryPage).length);
          continue;
        }
        aborted.push(rep.aborted);
        assert.ok(dispatcher.seen.includes(early.toLowerCase()), `tick ${t}: the known account at HF 1.02 is still acted on`);
        pages.push(events.filter(isDiscoveryPage).length);
        cursors.push(store.cursor);
      }
      assert.deepEqual(aborted, Array(TICKS).fill(false), "no tick is aborted by the watchdog");
      assert.deepEqual(pages.slice(0, 3), [0, 0, 1], "the 3rd failing tick pages");
      // Review W10-R1: each tick refused for its deadline reads the next in half the window, so discovery progresses:
      // the cursor reaches the refused block, the block is passed over, and the account after it is registered.
      assert.equal(store.cursor, 99n, `the cursor moves right up to the refused block: ${cursors.join(",")}`);
      assert.ok(store.listAccounts().some((a) => a.account.toLowerCase() === victim.toLowerCase()), "the account created after the refused block is registered");
    } finally {
      clearInterval(timer);
    }
  });
});
