/**
 * TRIAGE VERIFIER BYPASS PROBE for RT-20261127-7 (rig copied from the original proof 6ff3d49d; probes appended).
 * The fix (PerpsReader.independentAt, one entry keyed by block number) is evicted by every dispatch/confirm
 * re-check at a fresh head, so the monitor's next account at the tick head refetches: calls per tick grow with
 * the number of positioned, granted accounts that fire in the same tick (HyperEVM ~0.98 s/block,
 * docs/VERIFIED-PERPS-FACTS-2026-09-14.md:380).
 *
 * Original header follows.
 *
 * RT-20261127-7 (Medium) — Sybil accounts use up the independent-price API's rate limit, so the perps keeper
 * marks a REAL position UNKNOWN and takes no action (protection off).
 *
 * The flaw: agent/src/perps/reader.ts:259-266 — `PerpsReader.snapshot` calls the independent mark source
 * (`infoApiPriceSource`, reader.ts:88-103: one uncached POST `metaAndAssetCtxs` per call) once PER ACCOUNT, every
 * tick, including for accounts with no position. agent/src/perps/monitor.ts:222-238 evaluates every discovered
 * account (any `AccountCreated` log from the factory, gas only) with no pre-filter; a thrown fetch becomes
 * `independent = null`, and agent/src/perps/valuation.ts:108-110 (P3, `requireIndependent` — mandatory on chain
 * 999) turns it into UNKNOWN: fail closed, no rung. So N empty Sybil accounts make N+1 calls per tick to a
 * third-party API with a per-client quota; once past it, the victim's repay rung never runs. (The Solana twin,
 * agent/src/solana/reader.ts:167-173, has the same shape; it is not proven here.)
 *
 * A fix must make true: the number of independent-price calls per tick does not grow with the number of accounts
 * (one shared read per tick, or a short cache, or accounts with no position never consume it), so a victim in its
 * repay band is valued OK and its rung dispatched however many empty accounts the factory has emitted.
 *
 * The quota is scripted (K calls per tick, then `info API HTTP 429`): the real Hyperliquid limit is not recorded
 * in docs/VERIFIED-*. No network, no filesystem: the store is the real KeeperStore with its disk I/O stubbed out.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import { KeeperPerpsDispatcher } from "../src/perps/dispatcher.js";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader, type PerpsIndependentMark, type PerpsIndependentPriceSource } from "../src/perps/reader.js";
import type { PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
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

async function rig(opts: { sybils: number; quota: number; mode?: "empty" | "dust" | "firing"; realDispatcher?: boolean; fastBlocks?: boolean | "once" }) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  // The attacker's accounts come first in the factory's log (any outsider, any owner, gas only): no position,
  // no entry, no grant.
  for (let i = 0; i < opts.sybils; i++) {
    if (opts.mode === "dust") evm.addAccount(sybilAccount(i), sybilOwner(i), null, { szi: -1n, entry: null });
    else if (opts.mode === "firing") { evm.addAccount(sybilAccount(i), sybilOwner(i), KEEPER); }
    else evm.addAccount(sybilAccount(i), sybilOwner(i), null, { szi: 0n, entry: null });
  }
  // The victim: the scene's short with a live grant for the keeper, at +10 % — inside its repay band.
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  evm.scene(PERP_ACCOUNT_A, 10);
  if (opts.mode === "firing") for (let i = 0; i < opts.sybils; i++) evm.scene(sybilAccount(i), 10);

  const store = memoryStore();
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "redteam" });
  const notifier = new RecordingNotifier();
  const recDispatcher = new RecordingDispatcher();
  const escalations: { account: string; reasons: string[]; streak: number }[] = [];
  const independent = new QuotaPriceSource(evm, opts.quota);
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent });
  const hr = { n: 0 };
  if (opts.fastBlocks) {
    const orig = reader.head.bind(reader);
    (reader as unknown as { head: typeof orig }).head = async (s?: AbortSignal) => {
      hr.n += 1;
      if (opts.fastBlocks === true || hr.n === 2) evm.advance();
      return orig(s);
    };
  }
  const wallet = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
  const realD = opts.realDispatcher
    ? new KeeperPerpsDispatcher({ client, wallet, keeper: KEEPER, venue: VENUE, reader, valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: true }, deriskFractionBps: 3_333, planMarginBps: 50, actionDelayBlocks: 5, deadlineMs: 5_000, log: new Logger(memorySink().sink, "debug", {}), notifier, now: () => new Date(Number(evm.nowS) * 1000) } as never)
    : null;
  const dispatcher = realD ?? recDispatcher;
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
    hr.n = 0;
    independent.resetTick();
    return monitor.tick(watchdog.beginTick());
  };
  const victim = PERP_ACCOUNT_A.toLowerCase();
  return { evm, store, dispatcher: recDispatcher, realD, notifier, escalations, independent, monitor, tick, victim, close: () => store.close() };
}

describe("RT-20261127-7 bypass probes (triage verifier)", () => {
  for (const mode of ["dust"] as const) {
    it(`probe A: 20 Sybils holding a dust short (szi -1, no grant), quota 1/tick: victim OK + repay dispatched`, async () => {
      const r = await rig({ sybils: SYBILS, quota: 1, mode });
      try {
        const per: number[] = [];
        const outs: string[] = [];
        for (let k = 1; k <= 3; k++) {
          const t = await r.tick();
          per.push(r.independent.callsThisTick);
          const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
          outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        }
        console.log("probeA calls per tick", per, "victim", outs);
        assert.ok(r.dispatcher.calls.some((c) => c.record.account.toLowerCase() === r.victim && c.record.rung === "repay"));
      } finally { await r.close(); }
    });
  }
  it("probe B: BYPASS: 20 attacker shorts with keeper grants, in their repay band, real dispatcher, a new block on every head read, quota 5/tick — the victim must stay OK", async () => {
    const r = await rig({ sybils: SYBILS, quota: QUOTA_PER_TICK, mode: "firing", realDispatcher: true, fastBlocks: true });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`probeB tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("probeB victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
  it("probeOnce: BYPASS (head moves ONCE in the tick): 20 attacker shorts in band, quota 5 — the victim must stay OK", async () => {
    const r = await rig({ sybils: SYBILS, quota: QUOTA_PER_TICK, mode: "firing", realDispatcher: true, fastBlocks: "once" });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 1; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`probeOnce tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("probeOnce victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
  it("probeOnce5: control: head moves once, 5 attacker shorts, quota 5 — victim OK (under quota)", async () => {
    const r = await rig({ sybils: 5, quota: QUOTA_PER_TICK, mode: "firing", realDispatcher: true, fastBlocks: "once" });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 1; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`probeOnce5 tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("probeOnce5 victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
  it("ctlNoFast: control: same 20 firing shorts, head does not move inside the tick — one shared call, victim OK", async () => {
    const r = await rig({ sybils: SYBILS, quota: QUOTA_PER_TICK, mode: "firing", realDispatcher: true, fastBlocks: false });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`ctlNoFast tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("ctlNoFast victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
  it("ctlAlone: control: the victim alone with a moving head, quota 5 — victim OK", async () => {
    const r = await rig({ sybils: 0, quota: QUOTA_PER_TICK, mode: "firing", realDispatcher: true, fastBlocks: true });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`ctlAlone tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("ctlAlone dispatches", JSON.stringify((r.store as unknown as { state: { dispatches: { status: string; error?: string; rung: string }[] } }).state.dispatches.map((d) => [d.rung, d.status, d.error]))); console.log("ctlAlone victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
  it("ctlNoQuota: control: 20 firing shorts, moving head, NO quota — the call count per tick (logged) grows with the firing accounts", async () => {
    const r = await rig({ sybils: SYBILS, quota: Number.POSITIVE_INFINITY, mode: "firing", realDispatcher: true, fastBlocks: true });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`ctlNoQuota tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("ctlNoQuota victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
  it("probeB5: BYPASS (5 attacker shorts): moving head, quota 5/tick — the victim must stay OK on every tick", async () => {
    const r = await rig({ sybils: 5, quota: QUOTA_PER_TICK, mode: "firing", realDispatcher: true, fastBlocks: true });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`probeB5 tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("probeB5 victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
  it("ctlEmptyFast: control: 20 EMPTY accounts (the row as filed), moving head, quota 5 — fixed: victim OK", async () => {
    const r = await rig({ sybils: SYBILS, quota: QUOTA_PER_TICK, mode: "empty", realDispatcher: true, fastBlocks: true });
    try {
      const per: number[] = [];
      const outs: string[] = [];
      for (let k = 1; k <= 3; k++) {
        const t = await r.tick();
        per.push(r.independent.callsThisTick);
        const o = t.outcomes.find((x) => x.account.toLowerCase() === r.victim);
        outs.push(o ? `${o.valuation}/${o.fired}` : "skipped");
        const unk = t.outcomes.filter((x) => x.valuation === "UNKNOWN").length;
        console.log(`ctlEmptyFast tick ${k}: evaluated ${t.evaluated}, UNKNOWN ${unk}, calls ${r.independent.callsThisTick}`);
      }
      const rec = r.store.getAccount(r.victim as Address)!;
      console.log("ctlEmptyFast victim", outs, "status", JSON.stringify(rec.lastReasons ?? []), "sent", r.evm.sent.length);
      assert.equal(outs[0]!.split("/")[0], "OK");
    } finally { await r.close(); }
  });
});
