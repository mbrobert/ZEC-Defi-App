/**
 * RT-20261127-6 (Medium) — a dispatch that runs past its deadline is never counted, escalated or quarantined on
 * the Solana and perps keepers, so a slow or withholding RPC leaves a fired rung unprotected and nobody is told
 * the keeper cannot act.
 *
 * Flaw:
 *   agent/src/solana/monitor.ts:438-442 (fire path) and :306-309 (resume path): `e instanceof DeadlineError`
 *     returns / `continue`s before `recordResult`, so `attempts` stays 0 and no escalation is ever sent. The
 *     Solana dispatcher's own reads (readUserAccount → reader.discover's getProgramAccounts, blockhash, simulate)
 *     throw the SAME DeadlineError class unwrapped, so one slow read is mistaken for the monitor's own deadline.
 *   agent/src/perps/monitor.ts:455-459 (fire path) and :295-298 (resume path): the same pattern; here the outer
 *     withDeadline(dispatchDeadlineMs) fires because the dispatch's ~7 sequential reads take too long.
 *   Base for contrast: agent/src/monitors/healthMonitor.ts quarantineOrCount (warn per stall, critical escalation
 *   at quarantine, maxRecordStalls) — never ported.
 *
 * A fix must make true: a dispatch that stalls on its deadline tick after tick is COUNTED (an attempt or a stall
 * on the record) and, within maxDispatchAttempts + 2 ticks, a person is told by a critical escalation that names
 * the stalled dispatch — the same notice a dispatch that FAILS normally already gets (the controls below).
 *
 * No network, no fs: the KeeperStore runs in memory (persist / lock are no-ops; the path is never written).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { rungById, type HfRungId, KAMINO_ZCASH_MARKET } from "@zyo/shared";
import type { Hex } from "viem";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher, PerpsGrantSnapshot } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import type { PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { DeadlineError } from "../src/services/deadline.js";
import type { SolanaDispatchIntent, SolanaDispatchRecord, SolanaDispatchResult, SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
// Setup typing only (founder's standing permission, 2026-12-02): the reserve fields RT-20261127-2 added, and the Scope feed
// read from shared's market constants (PK.scopePrices is gone). No assertion changed.
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, EVM_ID_CODEC, KeeperStore, emptyState, type IdCodec } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, VENUE } from "./perpsFixtures.js";

// ---- shared: an in-memory store and a recording notifier ------------------------------------------------

/** A repo-local absolute path the store is constructed over and never writes to. */
const NEVER_WRITTEN = fileURLToPath(new URL("./fixtures/redteam-rt-20261127-6-never-written.json", import.meta.url));

function memStore<Id extends string, Tx extends string>(codec: IdCodec): KeeperStore<Id, Tx> {
  const store = new KeeperStore<Id, Tx>(NEVER_WRITTEN, { idCodec: codec });
  const s = store as unknown as Record<string, unknown>;
  s.state = emptyState<Id, Tx>(codec);
  s.locked = true;
  s.persist = async () => undefined;
  s.assertLockOurs = async () => undefined;
  s.assertUntampered = async () => undefined;
  s.close = async () => undefined;
  return store;
}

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

type Escalation = { account: string; reasons: string[]; streak: number };

/** The safe outcome, as one check: the stalled dispatch was counted, or a person was told about it. */
function assertStallSurfaced(label: string, rec: { key: string; status: string; attempts: number; stalls?: number } | undefined, escalations: Escalation[], notifier: RecordingNotifier, ticks: number): void {
  assert.ok(rec, `${label}: the fired rung has a dispatch record`);
  const named = escalations.filter((e) => e.reasons.some((r) => r.includes(rec!.key) || /deadline|stall|no answer/i.test(r)));
  const criticalNotices = notifier.events.filter((e) => e.kind !== "rung-fired" && e.severity === "critical");
  const counted = rec!.attempts > 0 || (rec!.stalls ?? 0) > 0;
  assert.ok(
    named.length > 0 && criticalNotices.length > 0 && counted,
    `${label}: after ${ticks} ticks of a dispatch stalling on its deadline, nobody was told and nothing was counted — ` +
      `record ${rec!.status} attempts=${rec!.attempts} stalls=${rec!.stalls ?? 0}, escalations=${escalations.length}, ` +
      `critical non-rung-fired notices=${criticalNotices.length}, notifier kinds=[${notifier.events.map((e) => e.kind).join(",")}]`
  );
}

// ---- Solana: a fake Kamino world (the solana-monitor.test.ts FakeWorld, trimmed) -------------------------

const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const R = { derisk: rungById("derisk"), emergency: rungById("emergency") };
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;

class FakeKamino {
  slot = 447_000_000n;
  nowS = 1_789_000_000n;
  zecUsd = 1000;
  positions = new Map<string, { view: UserAccountView; collateralZec: bigint; debtUsdc: bigint }>();
  add(collateralZec: bigint, debtUsdc: bigint): string {
    const account = Keypair.generate().publicKey;
    const view: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: Keypair.generate().publicKey, createdSlot: this.slot, entryHfBps: 0n, baseAccount: new Uint8Array(32) };
    this.positions.set(account.toBase58(), { view, collateralZec, debtUsdc });
    return account.toBase58();
  }
  advance(): void {
    this.slot += 5n;
    this.nowS += 2n;
  }
  private reserve(zec: boolean): ReserveView {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return {
      slot: this.slot,
      stale: false,
      priceStatus: 63,
      status: 0,
      loanToValuePct: 40,
      liquidationThresholdPct: 65,
      borrowFactorPct: 100n,
      liquidityMint: zec ? PK.zecMint : PK.usdcMint,
      liquidityAvailable: supply,
      liquidityBorrowedSf: 0n,
      marketPriceSf: usdSf(zec ? this.zecUsd : 1),
      mintDecimals: zec ? 8 : 6,
      collateralTotalSupply: supply,
      maxAgePriceSeconds: 180n,
      scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices),
      scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE,
      farmCollateral: PublicKey.default,
      farmDebt: PublicKey.default,
    };
  }
  snapshot(id: string): SolanaSnapshot {
    const p = this.positions.get(id)!;
    const collateralUsd = (Number(p.collateralZec) / 1e8) * this.zecUsd;
    const debtUsd = Number(p.debtUsdc) / 1e6;
    const obligation: ObligationView = {
      slot: this.slot,
      stale: false,
      priceStatus: 63,
      owner: new PublicKey(id),
      lendingMarket: PK.market,
      depositReserves: [PK.zecReserve],
      borrowReserves: p.debtUsdc > 0n ? [PK.usdcReserve] : [],
      zecDepositedCtokens: p.collateralZec,
      usdcBorrowedAmountSf: p.debtUsdc * SF_ONE,
      depositedValueSf: usdSf(collateralUsd),
      borrowFactorAdjustedDebtValueSf: usdSf(debtUsd),
      borrowedAssetsMarketValueSf: usdSf(debtUsd),
      allowedBorrowValueSf: usdSf(collateralUsd * 0.4),
      unhealthyBorrowValueSf: usdSf(collateralUsd * LT),
      hasDebt: p.debtUsdc > 0n,
    };
    const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: this.slot, unixTimestamp: this.nowS, priceUsd });
    return { slot: this.slot, nowS: this.nowS, obligation, zecReserve: this.reserve(true), usdcReserve: this.reserve(false), scopeZec: scope(430, this.zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: 0n, accountZec: 0n };
  }
  reader(): SolanaReader {
    return {
      slot: async () => this.slot,
      blockTime: async () => this.nowS,
      discover: async (): Promise<DiscoveredSolanaAccount[]> => [...this.positions.entries()].map(([id, p]) => ({ account: new PublicKey(id), view: p.view })),
      snapshot: async (account: PublicKey) => this.snapshot(account.toBase58()),
    } as unknown as SolanaReader;
  }
}

class ScriptedSolanaDispatcher implements SolanaDispatcher {
  calls = 0;
  constructor(private readonly answer: () => Promise<SolanaDispatchResult>) {}
  async dispatch(_intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls += 1;
    return this.answer();
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    return { status: "CONFIRMED", signature: record.txHash! };
  }
}

const SOL_CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const SOL_PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

async function solanaScene(answer: () => Promise<SolanaDispatchResult>) {
  const world = new FakeKamino();
  const store = memStore<string, string>(BASE58_ID_CODEC);
  const notifier = new RecordingNotifier();
  const escalations: Escalation[] = [];
  const dispatcher = new ScriptedSolanaDispatcher(answer);
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher, log: new Logger(memorySink().sink, "debug", { svc: "rt" }), config: SOL_CONFIG, valuationParams: SOL_PARAMS, simPayer: Keypair.generate().publicKey, notifier, onEscalate: (e) => escalations.push(e) });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    world.advance();
    return monitor.tick(watchdog.beginTick());
  };
  const id = world.add(10n * ONE_ZEC, 3_990n * ONE_USDC); // HF 1.629 at $1,000
  await tick(); // registered, healthy
  world.zecUsd = priceAt((R.derisk.hf + R.emergency.hf) / 2); // into the de-risk band
  const ticks = SOL_CONFIG.maxDispatchAttempts + 2;
  const fired: (string | null)[] = [];
  for (let k = 0; k < ticks; k++) {
    const rep = await tick();
    fired.push(rep.outcomes.find((o) => o.account === id)?.fired ?? null);
  }
  const recs = store.listDispatches({ account: id }).filter((d) => d.rung === "derisk");
  return { store, notifier, escalations, dispatcher, recs, fired, ticks };
}

describe("RT-20261127-6 · Solana: a dispatch that stalls on its deadline is never counted or escalated", () => {
  it("control: a dispatcher that FAILS normally is counted every tick, ABANDONED at the cap, and a person is told", async () => {
    const r = await solanaScene(async () => ({ status: "FAILED", error: "rpc: simulateTransaction failed" }));
    assert.equal(r.fired[0], "derisk", "the de-risk rung fires on the first tick in the band");
    assert.equal(r.recs.length, 1);
    assert.equal(r.recs[0]!.status, "ABANDONED");
    assert.equal(r.recs[0]!.attempts, SOL_CONFIG.maxDispatchAttempts);
    assert.ok(r.escalations.some((e) => /dispatch abandoned after 3 attempts/.test(e.reasons.join(";"))), "escalated at the cap");
    assert.ok(r.notifier.events.some((e) => e.kind === "escalation" && e.severity === "critical"));
  });

  it("a dispatch whose inner read throws DeadlineError (getProgramAccounts) every tick: the stall is counted and a person is told", async () => {
    const r = await solanaScene(async () => {
      throw new DeadlineError("getProgramAccounts(UserAccount)", 15_000);
    });
    assert.equal(r.fired[0], "derisk", "harness: the de-risk rung fired");
    assert.ok(r.dispatcher.calls >= r.ticks, `harness: the dispatch was tried every tick (fire then resume), got ${r.dispatcher.calls}`);
    assertStallSurfaced("solana", r.recs[0], r.escalations, r.notifier, r.ticks);
  });
});

// ---- perps: the FakeHyperEvm world (perpsFixtures.ts), a scripted dispatcher -----------------------------

const A = PERP_ACCOUNT_A.toLowerCase() as Address;

class ScriptedPerpsDispatcher implements PerpsDispatcher {
  mode?: "keeper" | "observe-only";
  calls: PerpsDispatchIntent[] = [];
  constructor(private readonly answer: () => Promise<PerpsDispatchResult>) {}
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    return this.answer();
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
  async grantFor(): Promise<PerpsGrantSnapshot> {
    throw new Error("no grant scripted");
  }
  rungCalls(rung: HfRungId): number {
    return this.calls.filter((c) => c.record.rung === rung).length;
  }
}

async function perpsScene(answer: () => Promise<PerpsDispatchResult>, over: Partial<PerpsMonitorConfig> = {}) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = memStore<Address, Hex>(EVM_ID_CODEC);
  const notifier = new RecordingNotifier();
  const escalations: Escalation[] = [];
  const dispatcher = new ScriptedPerpsDispatcher(answer);
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
  const config: PerpsMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber, ...over };
  const params: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };
  const monitor = new PerpsMonitor({ reader, discovery, store, floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps), dispatcher, log: new Logger(memorySink().sink, "debug", { svc: "rt" }), config, valuationParams: params, notifier, onEscalate: (e) => escalations.push(e) });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    return monitor.tick(watchdog.beginTick());
  };
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
  evm.scene(PERP_ACCOUNT_A, 40); // the emergency band (as in redteam-perps-keeper.test.ts PK-1)
  const ticks = config.maxDispatchAttempts + 2;
  const fired: (string | null)[] = [];
  for (let k = 0; k < ticks; k++) {
    const rep = await tick();
    fired.push(rep.outcomes.find((o) => o.account === A)?.fired ?? null);
  }
  const recs = store.listDispatches({ account: A }).filter((d) => d.rung === "emergency");
  return { notifier, escalations, dispatcher, recs, fired, ticks };
}

describe("RT-20261127-6 · perps: a dispatch that runs past dispatchDeadlineMs is never counted or escalated", () => {
  it("control: an emergency dispatch that FAILS normally is counted and a person is told on the first failure", async () => {
    const r = await perpsScene(async () => ({ status: "FAILED", error: "eth_call: execution reverted" }));
    assert.ok(r.fired.includes("emergency"), `the emergency rung fires, got ${r.fired.join(",")}`);
    assert.equal(r.recs.length, 1);
    assert.ok(r.recs[0]!.attempts >= r.ticks, `counted every tick, got ${r.recs[0]!.attempts}`);
    assert.ok(r.escalations.some((e) => /emergency dispatch .* failed — still retrying/.test(e.reasons.join(";"))), "told on the first failure");
  });

  it("a dispatch that never answers inside dispatchDeadlineMs (slow HyperEVM reads) every tick: the stall is counted and a person is told", async () => {
    const r = await perpsScene(() => new Promise<PerpsDispatchResult>(() => undefined), { dispatchDeadlineMs: 50 });
    assert.ok(r.fired.includes("emergency"), `harness: the emergency rung fired, got ${r.fired.join(",")}`);
    assert.ok(r.dispatcher.rungCalls("emergency") >= r.ticks, `harness: the dispatch was tried every tick (fire then resume), got ${r.dispatcher.rungCalls("emergency")}`);
    assert.ok(r.notifier.events.some((e) => e.kind === "rung-fired" && e.severity === "critical"), "harness: the last-resort rung-fired event is delivered (the only notice today)");
    assertStallSurfaced("perps", r.recs[0], r.escalations, r.notifier, r.ticks);
  });
});
