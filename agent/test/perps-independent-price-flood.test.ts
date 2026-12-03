/**
 * RT-20261127-7 (Medium), regression: empty accounts no longer use up the independent price.
 *
 * The red team's proof (local `redteam/RT-20261127-7` @ 6ff3d49d,
 * test/redteam-independent-price-amplification.test.ts) showed `PerpsReader.snapshot` fetching the
 * independent mark once per account per tick, so N empty accounts minted through the public factory (gas only)
 * made N+1 info-API calls a tick; past the API's quota P3 (`valuation.ts`, `requireIndependent`) failed closed
 * and every real short read UNKNOWN. `7473cb3` (Next up 110, 2026-11-29, after the row was filed) fixed it in
 * the reader: an account with no position never asks for the mark, and the mark was fetched once per block and
 * shared by every account valued at it (`PerpsReader.independentAt`). Run unchanged on main, the proof's
 * SAFE OUTCOME holds (the victim is valued OK and its repay rung dispatched, one call a tick); two of its
 * harness assertions fail instead, because they measured the old behaviour: control 2 pins 21 calls a tick
 * (now 1) and both pin `evaluated === 21` on every tick (the hot/cold schedule of `7473cb3` now leaves cold
 * empty accounts out of most ticks). This file keeps the proof's rig, setup and safe-outcome assertion and
 * pins the fixed behaviour, including the row's bypass case: a quota smaller than the number of REAL positions.
 *
 * Reopened by the triage verifier (local `redteam/RT-20261127-7-bypass-triage` @ d02c2bf, imported as
 * test/redteam-rt7-bypass-probe.test.ts): per BLOCK was still too narrow, because the dispatcher's re-checks snapshot at
 * a fresh head and evicted the tick head's entry. The mark is now shared per time window (`INDEPENDENT_MARK_REUSE_MS`);
 * the last describe block below pins that window.
 *
 * The quota is scripted (K calls per tick, then `info API HTTP 429`): the real Hyperliquid limit is not recorded
 * in docs/VERIFIED-*. No network, no filesystem: the store is the real KeeperStore with its disk I/O stubbed out.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, keccak256, toHex, type Hex } from "viem";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { INDEPENDENT_MARK_REUSE_MS, PerpsReader, type PerpsIndependentMark, type PerpsIndependentPriceSource } from "../src/perps/reader.js";
import type { PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, VENUE } from "./perpsFixtures.js";

const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
const hashOf = (s: string): Hex => keccak256(toHex(s));
const QUOTA_PER_TICK = 5;
const SYBILS = 20;

/** The real KeeperStore with every disk touch stubbed: state lives in memory only (no tmpdir, no lock file). */
function memoryStore(): KeeperStore<Address, Hex> {
  const s = new KeeperStore<Address, Hex>("/oilskin-redteam-in-memory/never-written.json");
  const m = s as unknown as Record<string, unknown> & { queue: Promise<unknown> };
  m.persist = async () => undefined;
  m.assertLockOurs = async () => undefined;
  m.assertUntampered = async () => undefined;
  m.open = async () => {
    m.state = emptyState();
    m.locked = true;
  };
  m.close = async () => {
    await m.queue;
    m.locked = false;
    m.state = null;
  };
  return s;
}

class RecordingDispatcher implements PerpsDispatcher {
  calls: PerpsDispatchIntent[] = [];
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: hashOf(intent.record.key) };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  readonly channels: readonly string[] = ["recording"];
  readonly failures = 0;
  get hasPersonChannel(): boolean {
    return true;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}

/**
 * The venue's info API as a third party with a per-client quota: it answers the scene's own mark (so P3's
 * deviation bound passes) for the first `quota` calls of a tick, then `info API HTTP 429` — the exact error
 * `infoApiPriceSource` throws on a non-2xx answer.
 */
class QuotaPriceSource implements PerpsIndependentPriceSource {
  readonly name = "hyperliquid-info-api";
  callsThisTick = 0;
  totalCalls = 0;
  constructor(
    private readonly evm: FakeHyperEvm,
    private readonly quota: number
  ) {}
  resetTick(): void {
    this.callsThisTick = 0;
  }
  async mark(): Promise<PerpsIndependentMark> {
    this.callsThisTick += 1;
    this.totalCalls += 1;
    if (this.callsThisTick > this.quota) throw new Error("info API HTTP 429");
    return { markRaw: this.evm.mark, atS: Number(this.evm.nowS), source: this.name };
  }
}

const sybilAccount = (i: number): Address => getAddress(`0x5eb0${i.toString(16).padStart(36, "0")}`) as Address;
const sybilOwner = (i: number): Address => getAddress(`0x5eb1${i.toString(16).padStart(36, "0")}`) as Address;

async function rig(opts: { sybils: number; quota: number; secondShort?: boolean }) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  // The attacker's accounts come first in the factory's log (any outsider, any owner, gas only): no position,
  // no entry, no grant.
  for (let i = 0; i < opts.sybils; i++) evm.addAccount(sybilAccount(i), sybilOwner(i), null, { szi: 0n, entry: null });
  // The victim: the scene's short with a live grant for the keeper, at +10 % — inside its repay band.
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  evm.scene(PERP_ACCOUNT_A, 10);
  if (opts.secondShort) {
    evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
    evm.scene(PERP_ACCOUNT_B, 10);
  }

  const store = memoryStore();
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "redteam" });
  const notifier = new RecordingNotifier();
  const dispatcher = new RecordingDispatcher();
  const escalations: { account: string; reasons: string[]; streak: number }[] = [];
  const independent = new QuotaPriceSource(evm, opts.quota);
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent });
  const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
  // Production's shape: concurrency 4 (perps/keeper.ts:45), the independent mark required (chain 999).
  const config: PerpsMonitorConfig = { concurrency: 4, unknownEscalationStreak: 3, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber - 1n };
  const valuationParams: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: true };
  const monitor = new PerpsMonitor({
    reader,
    discovery,
    store,
    floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
    dispatcher,
    log,
    config,
    valuationParams,
    notifier,
    onEscalate: (e) => escalations.push(e),
    // Host time = chain time, so the independent mark's age is 0 and no clock drift enters the scene.
    now: () => new Date(Number(evm.nowS) * 1000),
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    independent.resetTick();
    return monitor.tick(watchdog.beginTick());
  };
  const victim = PERP_ACCOUNT_A.toLowerCase();
  return { evm, store, dispatcher, notifier, escalations, independent, monitor, tick, victim, close: () => store.close() };
}

describe("RT-20261127-7: the independent mark is shared, not fetched per account, and skipped for empty accounts", () => {
  it("control: the victim alone, under the same quota and requireIndependent, is valued OK and its repay rung is dispatched", async () => {
    const r = await rig({ sybils: 0, quota: QUOTA_PER_TICK });
    try {
      const t = await r.tick();
      assert.equal(t.evaluated, 1);
      const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim)!;
      assert.equal(o.valuation, "OK");
      assert.equal(o.fired, "repay");
      assert.equal(r.dispatcher.calls.filter((c) => c.record.account.toLowerCase() === r.victim && c.record.rung === "repay").length, 1);
      assert.equal(r.independent.callsThisTick, 1);
    } finally {
      await r.close();
    }
  });

  it("with 20 empty accounts and no quota, every account is discovered and evaluated, and the independent mark is fetched ONCE", async () => {
    const r = await rig({ sybils: SYBILS, quota: Number.POSITIVE_INFINITY });
    try {
      const t = await r.tick();
      assert.equal(t.discovered, SYBILS + 1);
      assert.equal(t.evaluated, SYBILS + 1);
      const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim)!;
      assert.equal(o.valuation, "OK");
      assert.equal(o.fired, "repay");
      const sybilKinds = new Set(t.outcomes.filter((x) => x.account.toLowerCase() !== r.victim).map((x) => x.valuation));
      assert.deepEqual([...sybilKinds], ["NO_POSITION"], "the empty accounts hold nothing to protect");
      assert.equal(r.independent.callsThisTick, 1, "one shared read, not one per account");
    } finally {
      await r.close();
    }
  });

  it("SAFE OUTCOME: with 20 empty accounts and a quota of 5 calls per tick, the victim in its repay band is valued OK and its rung dispatched", async () => {
    const r = await rig({ sybils: SYBILS, quota: QUOTA_PER_TICK });
    try {
      const outcomes: { tick: number; valuation: string; fired: string | null }[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = await r.tick();
        assert.ok(r.independent.callsThisTick <= 1, `tick ${k}: ${r.independent.callsThisTick} independent-price calls`);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        assert.ok(o, `tick ${k}: the real short is evaluated every tick`);
        outcomes.push({ tick: k, valuation: o!.valuation, fired: o!.fired });
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      const repayDispatched = r.dispatcher.calls.some((c) => c.record.account.toLowerCase() === r.victim && c.record.rung === "repay");
      assert.ok(repayDispatched, `the victim's repay rung was never dispatched: outcomes ${JSON.stringify(outcomes)}; last reasons ${JSON.stringify(rec.lastReasons ?? [])}`);
      assert.equal(outcomes[0]!.valuation, "OK");
      assert.equal(r.escalations.length, 0, "no UNKNOWN escalation");
    } finally {
      await r.close();
    }
  });

  it("a quota of ONE call per tick, below the number of real shorts (two), still values both OK: the read is shared, not cached per account", async () => {
    const r = await rig({ sybils: SYBILS, quota: 1, secondShort: true });
    try {
      const t = await r.tick();
      assert.equal(r.independent.callsThisTick, 1);
      for (const acct of [PERP_ACCOUNT_A, PERP_ACCOUNT_B]) {
        const o = t.outcomes.find((x) => x.account.toLowerCase() === acct.toLowerCase());
        assert.ok(o, `${acct} evaluated`);
        assert.equal(o!.valuation, "OK", `${acct}: ${o!.valuation}`);
        assert.equal(o!.fired, "repay");
      }
    } finally {
      await r.close();
    }
  });
});

describe("RT-20261127-7 (reopened): one independent mark per time window, whatever block is valued", () => {
  function windowRig() {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    let calls = 0;
    let fail = false;
    const src: PerpsIndependentPriceSource = {
      name: "counting",
      mark: async () => {
        calls += 1;
        if (fail) throw new Error("info API HTTP 429");
        return { markRaw: evm.mark, atS: Number(evm.nowS), source: "counting" };
      },
    };
    const clock = { ms: 1_000_000 };
    const reader = new PerpsReader(evm.chain.publicClient(), VENUE, { deadlineMs: 5_000, independent: src, nowMs: () => clock.ms });
    const at = () => ({ number: evm.chain.blockNumber, timestamp: evm.nowS });
    return { evm, reader, clock, at, calls: () => calls, setFail: (f: boolean) => (fail = f) };
  }

  it("valuations at twenty different blocks inside the window share one fetch (the dispatcher's fresh heads included)", async () => {
    const r = windowRig();
    for (let i = 0; i < 20; i++) {
      r.evm.advance();
      r.clock.ms += Math.floor(INDEPENDENT_MARK_REUSE_MS / 40);
      const s = await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
      assert.ok(s.independent, `block ${s.blockNumber}: the mark is there`);
    }
    assert.equal(r.calls(), 1, "one fetch for the whole window, not one per block");
  });

  it("past the window the next valuation fetches again, and the reused mark keeps its own age", async () => {
    const r = windowRig();
    const first = await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
    r.evm.advance(1n, 3n);
    r.clock.ms += INDEPENDENT_MARK_REUSE_MS - 1;
    const reused = await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
    assert.equal(r.calls(), 1);
    assert.equal(reused.independent!.atS, first.independent!.atS, "a reused mark carries the time it was fetched, so P3 judges its true age");
    r.clock.ms += 1;
    await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
    assert.equal(r.calls(), 2, "the window is over: fetched again");
  });

  it("a host clock that stepped back fetches again rather than treating the old mark as fresh", async () => {
    const r = windowRig();
    await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
    r.clock.ms -= 1;
    await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
    assert.equal(r.calls(), 2);
  });

  it("a failed fetch is not reused inside the window: the next valuation asks again (second review of Next up 110)", async () => {
    const r = windowRig();
    r.setFail(true);
    const failed = await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
    assert.equal(failed.independent, null);
    r.setFail(false);
    const ok = await r.reader.snapshot(PERP_ACCOUNT_A, r.at());
    assert.ok(ok.independent);
    assert.equal(r.calls(), 2);
  });
});
