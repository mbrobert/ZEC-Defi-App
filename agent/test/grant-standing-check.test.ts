/**
 * RT-20261126-9 (Next up 39, K-7): the Base monitor's standing grant check — throttled per account, an expiry told
 * once, a failed read never stops the ladder.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { ladderFor } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher, StandingGrant } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";

type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore {
  constructor() {
    super("/grant-standing-in-memory/store.json");
    const self = this as unknown as StoreInternals;
    self.assertLockOurs = async () => {};
    self.persist = async () => {};
  }
  override async open(): Promise<void> {
    const self = this as unknown as StoreInternals;
    self.state = emptyState();
    self.locked = true;
  }
}
class Recording implements Notifier {
  events: KeeperEvent[] = [];
  failures = 0;
  readonly channels = ["recording"] as const;
  readonly hasPersonChannel = true;
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}
class FakeDispatcher implements Dispatcher {
  reads = 0;
  next: () => StandingGrant | Error = () => new Error("unset");
  async dispatch(_i: DispatchIntent): Promise<DispatchResult> {
    return { status: "FAILED", error: "nothing fires in these tests" };
  }
  async confirm(_r: DispatchRecord): Promise<DispatchResult> {
    return { status: "FAILED", error: "unused" };
  }
  async grantFor(): Promise<StandingGrant> {
    this.reads++;
    const g = this.next();
    if (g instanceof Error) throw g;
    return g;
  }
}
const CONFIG: MonitorConfig = { concurrency: 2, priceMaxAgeS: 30 * 86_400 /* the hour-long ticks below must not age the mock prices out */, oracleDeviationBps: 300, hfToleranceBps: 100, discoveryFromBlock: 0n, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRecordStalls: 3, maxRungRefires: 2, clockDriftMaxS: 120 };
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;

async function rig() {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(2.0));
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  const client = chain.publicClient();
  const notifier = new Recording();
  const dispatcher = new FakeDispatcher();
  const store = new MemoryStore();
  await store.open();
  const escalations: { reasons: string[] }[] = [];
  const monitor = new HealthMonitor({
    reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 }),
    store, ladder: ladderFor(1.25), dispatcher, log: new Logger(memorySink().sink, "debug"), config: CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000), notifier, onEscalate: (e) => escalations.push(e),
    discovery: new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async (advanceS = 30n) => {
    chain.nowS += advanceS;
    chain.blockNumber += advanceS / 2n;
    return monitor.tick(watchdog.beginTick());
  };
  return { chain, dispatcher, notifier, escalations, tick };
}
const live = (expiry: number, nowS: number): StandingGrant => ({ live: true, target: ROUTER, selector: "0x" as Hex, active: true, allowCallback: true, expiry, nowS });

describe("RT-20261126-9: the Base standing grant check", () => {
  it("reads at most once per grantCheckEveryS, and tells an expiry once however often it is read", async () => {
    const r = await rig();
    r.dispatcher.next = () => live(Number(r.chain.nowS) + 2 * 86_400, Number(r.chain.nowS));
    await r.tick();
    await r.tick();
    await r.tick();
    assert.equal(r.dispatcher.reads, 1, "throttled inside the hour");
    await r.tick(3_700n);
    await r.tick(3_700n);
    assert.equal(r.dispatcher.reads, 3);
    // The same expiry each read: told once.
    const fixed = Number(r.chain.nowS) + 86_400;
    r.dispatcher.next = () => live(fixed, Number(r.chain.nowS));
    await r.tick(3_700n);
    await r.tick(3_700n);
    const told = r.notifier.events.filter((e) => e.kind === "grant-expiring");
    assert.equal(told.filter((e) => (e.detail as { expiry?: number })?.expiry === fixed).length, 1, "one notice per expiry");
  });

  it("a failed grant read never stops the valuation, and backs off before reading again", async () => {
    const r = await rig();
    r.dispatcher.next = () => new Error("rpc: timeout");
    const rep = await r.tick();
    assert.equal(rep.outcomes[0]?.valuation, "OK");
    await r.tick();
    assert.equal(r.dispatcher.reads, 1, "backed off for a few minutes, not re-read every tick");
    await r.tick(400n);
    assert.equal(r.dispatcher.reads, 2, "read again after the back-off");
  });

  it("review: a grant that was live and has since EXPIRED is told (judged live when the snapshot was taken)", async () => {
    const r = await rig();
    const expiry = Number(r.chain.nowS) + 3_000 + 30;
    r.dispatcher.next = () => live(expiry, Number(r.chain.nowS));
    await r.tick();
    r.dispatcher.next = () => ({ ...live(expiry, Number(r.chain.nowS)), live: false, why: `the grant expired at ${expiry}` });
    await r.tick(3_700n);
    await r.tick(3_700n);
    const told = r.escalations.filter((e) => e.reasons.some((x) => x.includes("cannot protect")));
    assert.equal(told.length, 1, "told once, when it lapsed");
  });
});
