/**
 * Red team RT-20261126-1 — PK-1 never reached the Solana keeper: the last-resort (emergency) rung is ABANDONED
 * after maxDispatchAttempts results that only time clears (an exhausted repay budget, a Base burn still crossing
 * that the dispatcher answers "waiting for delivery"), and is never sent again in that episode.
 *
 * SolanaMonitor.recordResult (agent/src/solana/monitor.ts ~:584) sets ABANDONED on any non-crossing record at
 * the cap with no last-resort exemption; the exemption at :269 is on the resume path and never sees an
 * ABANDONED record. A dispatcher 'wait' (dispatcher.ts:221) is a non-permanent REFUSED and is charged as an
 * attempt (:542). The Base (C-MED-4) and perps (PK-1) monitors carry both rules; the Solana one does not.
 *
 * Rig: copied from agent/test/solana-monitor.test.ts (not exported), with the store's disk I/O stubbed out
 * (MemoryStore) so the test writes no files. Every assertion states the SAFE outcome. Passing = the attack fails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET, rungById } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { SolanaDispatchIntent, SolanaDispatchRecord, SolanaDispatchResult, SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore, emptyState } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";

type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore<string, string> {
  constructor() {
    super("/redteam-solana-last-resort/store.json", { idCodec: BASE58_ID_CODEC });
    const self = this as unknown as StoreInternals;
    self.assertLockOurs = async () => {};
    self.persist = async () => {};
  }
  override async open(): Promise<void> {
    const self = this as unknown as StoreInternals;
    self.state = emptyState(BASE58_ID_CODEC);
    self.locked = true;
  }
  override async close(): Promise<void> {
    (this as unknown as StoreInternals).locked = false;
  }
}

const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const R = { derisk: rungById("derisk"), emergency: rungById("emergency") };
const between = (a: number, b: number) => (a + b) / 2;
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const debtForHf = (collateralZec: bigint, zecUsd: number, hf: number): bigint => BigInt(Math.floor(((Number(collateralZec) / 1e8) * zecUsd * LT * 1e6) / hf));
const SIG = (i: number) => "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[i % 58].repeat(88);

class FakeWorld {
  slot = 447_000_000n;
  nowS = 1_789_000_000n;
  zecUsd = 1000;
  positions = new Map<string, { view: UserAccountView; collateralZec: bigint; debtUsdc: bigint; idleUsdc: bigint }>();
  add(collateralZec: bigint, debtUsdc: bigint, idleUsdc = 0n): string {
    const account = Keypair.generate().publicKey;
    const view: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: Keypair.generate().publicKey, createdSlot: this.slot, entryHfBps: 0n, baseAccount: new Uint8Array(32) };
    this.positions.set(account.toBase58(), { view, collateralZec, debtUsdc, idleUsdc });
    return account.toBase58();
  }
  advance(): void {
    this.slot += 5n;
    this.nowS += 2n;
  }
  private reserve(zec: boolean): ReserveView {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return { slot: this.slot, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n, liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? this.zecUsd : 1), mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default };
  }
  snapshot(id: string): SolanaSnapshot {
    const p = this.positions.get(id)!;
    const collateralUsd = (Number(p.collateralZec) / 1e8) * this.zecUsd;
    const debtUsd = Number(p.debtUsdc) / 1e6;
    const obligation: ObligationView = { slot: this.slot, stale: false, priceStatus: 63, owner: new PublicKey(id), lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: p.debtUsdc > 0n ? [PK.usdcReserve] : [], zecDepositedCtokens: p.collateralZec, usdcBorrowedAmountSf: p.debtUsdc * SF_ONE, depositedValueSf: usdSf(collateralUsd), borrowFactorAdjustedDebtValueSf: usdSf(debtUsd), borrowedAssetsMarketValueSf: usdSf(debtUsd), allowedBorrowValueSf: usdSf(collateralUsd * 0.4), unhealthyBorrowValueSf: usdSf(collateralUsd * LT), hasDebt: p.debtUsdc > 0n };
    const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: this.slot, unixTimestamp: this.nowS, priceUsd });
    return { slot: this.slot, nowS: this.nowS, obligation, zecReserve: this.reserve(true), usdcReserve: this.reserve(false), scopeZec: scope(430, this.zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: p.idleUsdc, accountZec: 0n };
  }
  reader(): SolanaReader {
    const fake = {
      slot: async () => this.slot,
      blockTime: async () => this.nowS,
      discover: async (): Promise<DiscoveredSolanaAccount[]> => [...this.positions.entries()].map(([id, p]) => ({ account: new PublicKey(id), view: p.view })),
      snapshot: async (account: PublicKey) => this.snapshot(account.toBase58()),
    };
    return fake as unknown as SolanaReader;
  }
}

class FakeDispatcher implements SolanaDispatcher {
  calls: SolanaDispatchIntent[] = [];
  confirms: SolanaDispatchRecord[] = [];
  script: ((intent: SolanaDispatchIntent) => SolanaDispatchResult)[] = [];
  confirmScript: ((record: SolanaDispatchRecord) => SolanaDispatchResult)[] = [];
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls.push(intent);
    const fn = this.script.shift();
    if (fn) return fn(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", signature: SIG(this.calls.length - 1) };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    this.confirms.push(record);
    const fn = this.confirmScript.shift();
    return fn ? fn(record) : { status: "CONFIRMED", signature: record.txHash! };
  }
}

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  failures = 0;
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return false;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: false };
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

async function rig() {
  const world = new FakeWorld();
  const store = new MemoryStore();
  await store.open();
  const fake = new FakeDispatcher();
  const escalations: { account: string; reasons: string[] }[] = [];
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log: new Logger(memorySink().sink, "debug", { svc: "test" }), config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier: new RecordingNotifier(), onEscalate: (e) => escalations.push(e) });
  const tick = async () => {
    world.advance();
    return monitor.tick(watchdog.beginTick());
  };
  return { world, store, fake, escalations, tick, close: () => store.close() };
}

const budgetRefused = (): SolanaDispatchResult => ({ status: "REFUSED", reason: "repay budget for this period is exhausted", permanent: false });
const rungCalls = (r: Awaited<ReturnType<typeof rig>>, rung: string) => r.fake.calls.filter((c) => c.record.rung === rung);

describe("RT-20261126-1: the Solana last-resort rung is never abandoned, and a wait is not an attempt", () => {
  it("A: emergency answered 'repay budget exhausted' maxDispatchAttempts times is retried once the budget refills, not ABANDONED", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 0n);
    await r.tick();
    r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
    r.fake.script.push(budgetRefused, budgetRefused, budgetRefused);
    for (let i = 0; i < 5; i++) await r.tick();
    const recs = r.store.listDispatches({ account: id }).filter((d) => d.rung === "emergency");
    assert.ok(recs.length >= 1, "the emergency rung fired");
    assert.ok(recs.every((d) => d.status !== "ABANDONED"), `defect: the last-resort rung was ABANDONED after ${CONFIG.maxDispatchAttempts} transient refusals (${JSON.stringify(recs.map((d) => [d.status, d.attempts, d.error]))})`);
    assert.ok(rungCalls(r, "emergency").length >= 4, `defect: the last resort was never sent again once the budget refilled (dispatcher asked ${rungCalls(r, "emergency").length} times)`);
    await r.close();
  });

  it("B: emergency told 'a Base burn is in flight — waiting' is kept open and the waits are not charged as attempts", async () => {
    const r = await rig();
    const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
    const BASE_HASH = "0x" + "ab".repeat(32);
    const sent = { chain: "base" as const, stage: "burn-sent" as const, burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount };
    const confirmed = { ...sent, stage: "burn-confirmed" as const, amountUsdc: "1000000000", nonce: "0x" + "11".repeat(32) };
    const crossingWait = (): SolanaDispatchResult => ({ status: "SENT", signature: BASE_HASH, bridge: confirmed });
    // Derisk fires and is answered on Base: the crossing sits SENT, waiting on Circle (Standard finality: minutes).
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk.hf, R.emergency.hf));
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: sent };
    });
    await r.tick();
    assert.equal(r.store.listDispatches({ account: id }).find((d) => d.bridge)?.status, "SENT", "setup: the derisk crossing is in flight");
    // ZEC keeps falling under the emergency rung while the burn is still crossing.
    r.fake.confirmScript.push(crossingWait, crossingWait, crossingWait, crossingWait, crossingWait, crossingWait);
    r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
    for (let i = 0; i < 6; i++) r.fake.script.push(() => ({ status: "REFUSED", reason: "a Base burn is in flight (40 s old; stall window 1800 s) — waiting for delivery" }));
    for (let i = 0; i < 5; i++) await r.tick();
    const em = r.store.listDispatches({ account: id }).filter((d) => d.rung === "emergency");
    assert.ok(em.length >= 1, "setup: the emergency rung fired");
    assert.ok(em.every((d) => d.status !== "ABANDONED"), `defect: the last-resort rung was ABANDONED while only waiting on an in-flight burn (${JSON.stringify(em.map((d) => [d.status, d.attempts, d.error]))})`);
    assert.ok(em.every((d) => d.attempts <= 1), `defect: each 'waiting for delivery' answer was charged as an attempt (attempts ${em.map((d) => d.attempts).join(",")})`);
    assert.equal(rungCalls(r, "emergency").length, 5, `defect: the keeper stopped asking about the last resort during the wait (asked ${rungCalls(r, "emergency").length} of 5 ticks)`);
    await r.close();
  });

  it("control (passes today): a non-last-resort rung (derisk) refused maxDispatchAttempts times is still ABANDONED at the cap", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk.hf, R.emergency.hf));
    r.fake.script.push(budgetRefused, budgetRefused, budgetRefused);
    for (let i = 0; i < 5; i++) await r.tick();
    const recs = r.store.listDispatches({ account: id }).filter((d) => d.rung === "derisk");
    assert.equal(recs.length, 1);
    assert.equal(recs[0].status, "ABANDONED");
    assert.equal(recs[0].attempts, CONFIG.maxDispatchAttempts);
    assert.ok(r.escalations.some((e) => e.reasons.some((x) => x.includes("abandoned"))));
    await r.close();
  });
});
