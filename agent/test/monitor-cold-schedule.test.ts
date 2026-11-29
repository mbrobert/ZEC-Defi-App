/**
 * Next up 33 (RT-20261124-18): the Base keeper values hot accounts every tick and cold ones (last NO_DEBT, not named
 * by the router since) on a bounded rotation, discovers a window in one store write, and writes a tick's bookkeeping
 * once. The red team's proof (redteam-factory-flood.test.ts) pins the flood's costs; these pin that protection does
 * not slip: a loan opened through the router is valued at once however long the cold queue, a loan taken around the
 * router is reached on the rotation, and anything unknown values everyone. Mock chain, store disk I/O stubbed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAbiItem, getAddress, parseUnits, type Hex } from "viem";
import { ladderFor } from "@zyo/shared";
/**
 * The 1.25 floor's ladder (warn < 1.23) these fixtures at HF 1.22 were written for; the shared default is the 1.13
 * floor's since Next up 89. A setup value only.
 */
const LADDER_125 = ladderFor(1.25);
import { accountCreatedEvent, strategyRouterAbi } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { DEFAULT_COLD_PER_TICK, HealthMonitor, scheduleAccounts, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { RouterEntryHfReader } from "../src/services/entryHf.js";
import { KeeperStore, emptyState, type AccountRecord, type DispatchRecord, type StoreState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class CountingStore extends KeeperStore {
  writes = 0;
  constructor() {
    super("/cold-schedule-in-memory/store.json");
    const self = this as unknown as StoreInternals;
    self.assertLockOurs = async () => {};
    self.persist = async () => {};
  }
  override async open(): Promise<void> {
    const self = this as unknown as StoreInternals;
    self.state = emptyState();
    self.locked = true;
  }
  override mutate<T>(fn: (s: StoreState<Address, `0x${string}`>) => T): Promise<T> {
    this.writes += 1;
    return super.mutate(fn);
  }  failNextBatch = false;
  override updateAccounts(p: Parameters<KeeperStore["updateAccounts"]>[0]): Promise<void> {
    if (this.failNextBatch) {
      this.failNextBatch = false;
      return Promise.reject(new Error("disk full (test)"));
    }
    return super.updateAccounts(p);
  }
}

class FakeDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as Hex };
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const ENTRY = getAbiItem({ abi: strategyRouterAbi, name: "EntryHfRecorded" });
const spam = (i: number) => getAddress("0x5a" + i.toString(16).padStart(38, "0")) as Address;
const spamOwner = (i: number) => getAddress("0xbad" + i.toString(16).padStart(37, "0")) as Address;

function config(over: Partial<MonitorConfig> = {}): MonitorConfig {
  return {
    concurrency: 4,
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
    ...over,
  };
}

function rig(K: number, over: Partial<MonitorConfig> = {}) {
  const chain = newMockChain();
  chain.contracts.set(ROUTER.toLowerCase(), (data) => {
    const { functionName } = decodeFunctionData({ abi: strategyRouterAbi, data });
    if (functionName !== "entryHfWad") throw new Error(`mock router: ${functionName} not mocked`);
    return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: parseUnits("0", 18) });
  });
  const store = new CountingStore();
  const client = chain.publicClient();
  const dispatcher = new FakeDispatcher();
  const escalations: string[][] = [];
  const monitor = new HealthMonitor({
    reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 5_000 }),
    discovery: new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 2000, deadlineMs: 5_000 }),
    store,
    ladder: LADDER_125,
    entryHf: new RouterEntryHfReader(client, ROUTER, { deadlineMs: 5_000 }),
    dispatcher,
    log: new Logger(memorySink().sink, "error"),
    config: config(over),
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: (e: { reasons?: string[] }) => escalations.push(e.reasons ?? []),
    onFatal: () => {},
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  } as unknown as ConstructorParameters<typeof HealthMonitor>[0]);
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  for (let i = 1; i <= K; i++) chain.emitAccountCreated(spamOwner(i), spam(i), 2n);
  const watchdog = new ProgressWatchdog({ stallMs: 60_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = () => monitor.tick(watchdog.beginTick());
  const firedFor = (a: Address) => dispatcher.calls.some((c) => c.record.key.startsWith(a.toLowerCase() + ":"));
  return { chain, store, dispatcher, tick, firedFor, escalations, monitor };
}

/** Every `eth_getLogs` on the router fails (a provider refusing the scan however it is split) while `on()` is true. */
function failRouterScans(chain: MockChain, on: () => boolean): void {
  const orig = chain.request.bind(chain);
  chain.request = (async (args: { method: string; params?: unknown }) => {
    const q = (args.params as { address?: string }[] | undefined)?.[0];
    if (on() && args.method === "eth_getLogs" && q?.address?.toLowerCase() === ROUTER.toLowerCase()) throw new Error("mock: getLogs refused");
    return orig(args);
  }) as typeof chain.request;
}

/** The router's `EntryHfRecorded(account, hf)` at the chain's current block, as a borrow through it emits. */
function routerBorrowed(chain: MockChain, account: Address): void {
  const topics = encodeEventTopics({ abi: [ENTRY], eventName: "EntryHfRecorded", args: { account } as never }) as Hex[];
  const data = encodeAbiParameters([{ type: "uint256" }], [parseUnits("1.5", 18)]);
  chain.logs.push({ address: ROUTER, topics, data, blockNumber: chain.blockNumber, logIndex: chain.logs.length });
}

describe("Next up 33: hot every tick, cold on a bounded rotation, and nothing hidden", async () => {
  it("a loan opened through the router behind 300 cold accounts is valued, and its rung fires, in the next tick", async () => {
    const r = rig(300, { coldPerTick: 1 });
    await r.store.open();
    await r.tick(); // discovery: everyone is new, so everyone is valued once — all NO_DEBT
    assert.equal(r.store.listAccounts().filter((a) => a.lastValuation === "NO_DEBT").length, 301);
    r.chain.blockNumber += 10n;
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.22));
    routerBorrowed(r.chain, ACCOUNT_A);
    const rep = await r.tick();
    assert.ok(r.firedFor(ACCOUNT_A), "named by the router: valued at once");
    assert.ok(rep.evaluated <= 2, `the 300 cold accounts were not all valued (${rep.evaluated})`);
  });

  it("the control: the same loan with no router event waits for the rotation (coldPerTick 1)", async () => {
    const r = rig(300, { coldPerTick: 1 });
    await r.store.open();
    await r.tick();
    r.chain.blockNumber += 10n;
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.22));
    await r.tick();
    assert.equal(r.firedFor(ACCOUNT_A), false, "one cold account per tick, and this tick's was another");
  });

  it("a loan taken around the router is reached within ⌈cold / coldPerTick⌉ ticks", async () => {
    const r = rig(300);
    await r.store.open();
    await r.tick();
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.22));
    const bound = Math.ceil(301 / DEFAULT_COLD_PER_TICK);
    let ticks = 0;
    while (!r.firedFor(ACCOUNT_A) && ticks < bound) {
      r.chain.blockNumber += 1n;
      await r.tick();
      ticks += 1;
    }
    assert.ok(r.firedFor(ACCOUNT_A), `not reached in ${bound} ticks`);
  });

  it("an unreadable router event scan values every account that tick", async () => {
    const r = rig(40);
    await r.store.open();
    await r.tick();
    let failing = true;
    failRouterScans(r.chain, () => failing);
    r.chain.blockNumber += 5n;
    const rep = await r.tick();
    failing = false;
    assert.equal(rep.evaluated, 41, "fail toward reading more, never fewer");
  });

  it("with no more cold accounts than coldPerTick every account is valued every tick, as before", async () => {
    const r = rig(10);
    await r.store.open();
    await r.tick();
    for (let i = 0; i < 3; i++) {
      r.chain.blockNumber += 1n;
      assert.equal((await r.tick()).evaluated, 11);
    }
  });

  it("one discovery window is one store write, and a quiet tick costs the same writes with or without 200 minted accounts", async () => {
    const quiet = async (K: number) => {
      const r = rig(K);
      await r.store.open();
      const w0 = r.store.writes;
      await r.tick();
      const discovery = r.store.writes - w0;
      const w1 = r.store.writes;
      r.chain.blockNumber += 1n;
      await r.tick();
      return { discovery, quiet: r.store.writes - w1 };
    };
    const none = await quiet(0);
    const flood = await quiet(200);
    assert.ok(flood.discovery <= none.discovery + 1, `discovering 200 more accounts cost ${flood.discovery - none.discovery} more writes`);
    assert.equal(flood.quiet, none.quiet, "a quiet tick's writes (the tick counter, the discovery cursor) do not grow with minted accounts");
  });

  it("UNKNOWN streaks survive the batched write and still escalate", async () => {
    const r = rig(0);
    await r.store.open();
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.6));
    await r.tick();
    r.chain.faults.set(`getUserAccountData(${ACCOUNT_A.toLowerCase()})`, { kind: "revert", message: "node is down" });
    for (let i = 0; i < 2; i++) {
      r.chain.blockNumber += 1n;
      await r.tick();
    }
    const a = r.store.listAccounts().find((x) => x.account === ACCOUNT_A.toLowerCase())!;
    assert.equal(a.lastValuation, "UNKNOWN");
    assert.ok(a.unknownStreak >= 2, `streak ${a.unknownStreak}`);
    assert.ok(r.escalations.length >= 1, "the streak escalated");
  });
});

describe("Next up 33, review: a router name is never spent before its valuation lands, and a failed scan costs one tick", () => {
  const valuedIn = (rep: { outcomes: { account: string; valuation: string }[] }, a: Address) =>
    rep.outcomes.some((o) => o.account.toLowerCase() === a.toLowerCase() && o.valuation !== "READ_FAILED");

  it("issue 1: a named account whose bookkeeping write failed is still hot next tick", async () => {
    const r = rig(300, { coldPerTick: 1 });
    await r.store.open();
    await r.tick(); // the scan cursor is now at this head
    r.chain.blockNumber += 10n;
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.9)); // a loan above every rung: nothing fires, only bookkeeping
    routerBorrowed(r.chain, ACCOUNT_A);
    r.chain.blockNumber += 400n; // the next scan reads the event deep in its range ...
    r.store.failNextBatch = true;
    const t2 = await r.tick();
    assert.ok(valuedIn(t2, ACCOUNT_A), "valued in the tick that read its name");
    assert.equal(r.store.listAccounts().find((x) => x.account === ACCOUNT_A.toLowerCase())!.lastValuation, "NO_DEBT", "and that valuation never landed");
    r.chain.blockNumber += 1n; // ... so the following scan's 256-block overlap no longer reaches it
    const t3 = await r.tick();
    assert.ok(valuedIn(t3, ACCOUNT_A), "the kept name keeps it hot");
    assert.equal(r.store.listAccounts().find((x) => x.account === ACCOUNT_A.toLowerCase())!.lastValuation, "OK", "written with its debt: hot by its own record from now on");
  });

  it("issue 2: a borrow that lands in an already-scanned block (a reorg) is read on the overlap", async () => {
    const r = rig(300, { coldPerTick: 1 });
    await r.store.open();
    await r.tick();
    r.chain.blockNumber += 10n;
    await r.tick(); // the scan has now read through this head
    const scannedThrough = r.chain.blockNumber;
    r.chain.blockNumber += 2n;
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.22));
    const atHead = r.chain.blockNumber;
    r.chain.blockNumber = scannedThrough - 3n; // the replacement block, below the cursor
    routerBorrowed(r.chain, ACCOUNT_A);
    r.chain.blockNumber = atHead;
    await r.tick();
    assert.ok(r.firedFor(ACCOUNT_A), "the overlap re-read found it");
  });

  it("issue 3: one failed scan values everyone for that tick only; the next tick is back on the cold schedule", async () => {
    const r = rig(100);
    await r.store.open();
    await r.tick();
    r.chain.blockNumber += 1n;
    await r.tick(); // scanning normally now
    let failing = true;
    failRouterScans(r.chain, () => failing);
    r.chain.blockNumber += 3n;
    assert.equal((await r.tick()).evaluated, 101, "the failed scan's tick values everyone");
    failing = false;
    r.chain.blockNumber += 1n;
    assert.ok((await r.tick()).evaluated <= DEFAULT_COLD_PER_TICK + 1, "and the next one does not");
  });
});

describe("Next up 33, second review: names cannot be faked into growth, and a burst is read in halves", () => {
  const pending = (m: HealthMonitor) => (m as unknown as { hotCold: { named: Map<string, bigint> } }).hotCold.named;

  it("a router name for an address that is not a registered account is dropped, not kept", async () => {
    const r = rig(5);
    await r.store.open();
    await r.tick();
    r.chain.blockNumber += 10n;
    for (let i = 0; i < 50; i++) routerBorrowed(r.chain, getAddress("0xfa" + i.toString(16).padStart(38, "0")) as Address); // empty opens from a stranger's contracts
    await r.tick();
    r.chain.blockNumber += 1n;
    await r.tick();
    assert.equal(pending(r.monitor).size, 0, "nothing the keeper does not know is held");
  });

  it("a name already valued and written is not taken again from the overlap", async () => {
    const r = rig(300, { coldPerTick: 1 });
    await r.store.open();
    await r.tick();
    r.chain.blockNumber += 10n;
    routerBorrowed(r.chain, spam(7)); // a router event, but the account still owes nothing
    await r.tick(); // valued (NO_DEBT) and written
    assert.equal(pending(r.monitor).has(spam(7).toLowerCase()), false);
    r.chain.blockNumber += 1n;
    await r.tick(); // the overlap reads the same event again
    assert.equal(pending(r.monitor).has(spam(7).toLowerCase()), false, "a spent name is not re-taken");
  });

  it("a range the provider refuses whole is read as halves", async () => {
    const chain = newMockChain();
    const reader = new RouterEntryHfReader(chain.publicClient(), ROUTER, { deadlineMs: 5_000 });
    chain.blockNumber = 1_100n;
    routerBorrowed(chain, ACCOUNT_A);
    chain.faults.set("eth_getLogs(1000-1199)", { kind: "revert", message: "query returned more than 10000 results" });
    const named = await reader.recordedIn(1_000n, 1_199n);
    assert.equal(named.get(ACCOUNT_A.toLowerCase()), 1_100n, "found in a half, with its block");
  });
});

describe("scheduleAccounts (pure)", () => {
  const rec = (account: string, lastValuation: AccountRecord["lastValuation"], episode: number | null = null) =>
    ({ account, lastValuation, episode } as unknown as AccountRecord);
  const opts = (over: Partial<Parameters<typeof scheduleAccounts>[1]> = {}) => ({ named: new Set<string>(), everyone: false, seq: 1, coldPerTick: 2, lastValued: new Map<string, number>(), ...over });
  const all = [rec("0xd0", "NO_DEBT"), rec("0xa", "OK"), rec("0xn", null), rec("0xb", "NO_DEBT", 3), rec("0xc", "NO_DEBT"), ...Array.from({ length: 4 }, (_, i) => rec(`0xd${i + 1}`, "NO_DEBT"))];

  it("everyone: every account; named first, then debt / episode, then never valued", () => {
    const s = scheduleAccounts(all, opts({ everyone: true, named: new Set(["0xc"]) }));
    assert.equal(s.accounts.length, all.length);
    assert.equal(s.accounts[0]!.account, "0xc");
  });

  it("a name or an episode keeps an account hot; cold is bounded", () => {
    const s = scheduleAccounts(all, opts({ named: new Set(["0xc"]) }));
    assert.deepEqual(s.accounts.slice(0, 4).map((a) => a.account).sort(), ["0xa", "0xb", "0xc", "0xn"]);
    assert.equal(s.accounts.length, 6, "four hot and two of the five cold");
    assert.equal(s.coldSkipped, 3);
  });

  it("issue 5: cold goes least recently valued first, whatever the count, so minting cannot steer the window", () => {
    const lastValued = new Map<string, number>([["0xc", 9], ["0xd0", 9], ["0xd1", 9], ["0xd2", 3], ["0xd3", 9], ["0xd4", 1]]);
    const picked = scheduleAccounts(all, opts({ lastValued })).accounts.slice(-2).map((a) => a.account).sort();
    assert.deepEqual(picked, ["0xd2", "0xd4"]);
    // and every cold account is reached within ⌈6/2⌉ ticks when the picks are recorded
    const seen = new Set<string>();
    const lv = new Map<string, number>();
    for (let seq = 0; seq < 3; seq++) for (const a of scheduleAccounts(all, opts({ seq, lastValued: lv })).accounts) {
      seen.add(a.account);
      lv.set(a.account, seq);
    }
    assert.ok(["0xc", "0xd0", "0xd1", "0xd2", "0xd3", "0xd4"].every((x) => seen.has(x)));
  });
});
