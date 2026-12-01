/**
 * Red team RT-20261126-2 — PK-3 never reached the Solana keeper: a keeper_protect refused at chain time as
 * RungNotCrossed (the program's refreshed HF sat just above the trigger the keeper read just under) comes back
 * SUPERSEDED, and the rung stays latched. `SolanaMonitor.reArmIneffective` re-arms only a rung whose last record
 * is CONFIRMED, and `stepLadder` re-arms only at HF >= disarmHf, so when the price falls further — far below the
 * emergency trigger — nothing is ever sent again in the episode and the position is liquidated. Perps fixed this
 * as PK-3 (`PerpsMonitor.supersededByWorld`); the Solana monitor has no counterpart.
 *
 * Rig: the fake Kamino world and scripted dispatcher of solana-monitor.test.ts, with the real KeeperStore's disk
 * I/O stubbed out (MemoryStore — no files are written).
 *
 * Every assertion states the SAFE outcome. Passing = the attack fails.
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

const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const R = { emergency: rungById("emergency") };
/** The price that puts the fixture (10 ZEC, 3,990 USDC of debt) at `hf`. */
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIG = (i: number) => B58[i % 58].repeat(88);
/** What the real dispatcher returns when simulation hits the program's RungNotCrossed (dispatcher.ts:287-291). */
const RUNG_NOT_CROSSED: SolanaDispatchResult = {
  status: "SUPERSEDED",
  reason: "RungNotCrossed: Program log: AnchorError occurred. Error Code: RungNotCrossed. Error Number: 6016. Error Message: rung not crossed.",
};

/** The real KeeperStore with its disk I/O stubbed out (the test writes no files). */
type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore<string, string> {
  constructor() {
    super("/redteam-rt-20261126-2-in-memory/store.json", { idCodec: BASE58_ID_CODEC });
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

interface Position {
  view: UserAccountView;
  collateralZec: bigint;
  debtUsdc: bigint;
  idleUsdc: bigint;
}

/** One ZEC/USDC reserve pair whose refreshed numbers follow the Scope price (copied from solana-monitor.test.ts). */
class FakeWorld {
  slot = 447_000_000n;
  nowS = 1_789_000_000n;
  zecUsd = 1000;
  positions = new Map<string, Position>();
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
    return {
      slot: this.slot, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n,
      liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? this.zecUsd : 1),
      mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default,
    };
  }
  snapshot(id: string): SolanaSnapshot {
    const p = this.positions.get(id)!;
    const collateralUsd = (Number(p.collateralZec) / 1e8) * this.zecUsd;
    const debtUsd = Number(p.debtUsdc) / 1e6;
    const obligation: ObligationView = {
      slot: this.slot, stale: false, priceStatus: 63, owner: new PublicKey(id), lendingMarket: PK.market, depositReserves: [PK.zecReserve],
      borrowReserves: p.debtUsdc > 0n ? [PK.usdcReserve] : [], zecDepositedCtokens: p.collateralZec, usdcBorrowedAmountSf: p.debtUsdc * SF_ONE,
      depositedValueSf: usdSf(collateralUsd), borrowFactorAdjustedDebtValueSf: usdSf(debtUsd), borrowedAssetsMarketValueSf: usdSf(debtUsd),
      allowedBorrowValueSf: usdSf(collateralUsd * 0.4), unhealthyBorrowValueSf: usdSf(collateralUsd * LT), hasDebt: p.debtUsdc > 0n,
    };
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

/** Recording dispatcher whose answers are scripted per call (no RPC, no signing). */
class FakeDispatcher implements SolanaDispatcher {
  calls: SolanaDispatchIntent[] = [];
  script: (() => SolanaDispatchResult)[] = [];
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls.push(intent);
    const fn = this.script.shift();
    if (fn) return fn();
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", signature: SIG(this.calls.length - 1) };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    return { status: "CONFIRMED", signature: record.txHash! };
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
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "redteam" });
  const fake = new FakeDispatcher();
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log, config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier: new RecordingNotifier(), onEscalate: () => {} });
  const tick = async () => {
    world.advance();
    return monitor.tick(watchdog.beginTick());
  };
  return { world, store, fake, tick, close: () => store.close() };
}

/** Fire the emergency rung at a keeper read just under its trigger, answered by `first`. */
async function fireEmergency(first: () => SolanaDispatchResult) {
  const r = await rig();
  const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
  await r.tick(); // healthy: discovered, nothing fires
  r.world.zecUsd = priceAt(R.emergency.hf - 0.005); // keeper reads HF ≈ 1.045, just under the trigger
  r.fake.script.push(first);
  const t = await r.tick();
  assert.equal(t.outcomes.find((o) => o.account === id)!.fired, "emergency", "rig: the emergency rung fires at the first read under its trigger");
  assert.equal(r.fake.calls.length, 1);
  return { r, id };
}

const emergencySends = (fake: FakeDispatcher) => fake.calls.filter((c) => c.record.rung === "emergency" && c.record.action !== "notify");

describe("RT-20261126-2: a world-superseded Solana emergency rung must not latch", () => {
  it("emergency refused at chain time as RungNotCrossed, then HF falls far below the trigger: the keeper sends the emergency rung again", async () => {
    const { r, id } = await fireEmergency(() => RUNG_NOT_CROSSED);
    const first = r.store.listDispatches({ account: id }).find((d) => d.rung === "emergency")!;
    assert.equal(first.status, "SUPERSEDED", "rig: the RungNotCrossed refusal is recorded SUPERSEDED");
    assert.ok(r.store.getAccount(id)!.ladder.fired.includes("emergency"), "rig: the ladder keeps emergency fired");

    // The crash continues: HF ≈ 1.01, then ≈ 0.98 — under the emergency trigger and, at the second, under liquidation.
    r.world.zecUsd = priceAt(R.emergency.hf - 0.04);
    await r.tick();
    r.world.zecUsd = priceAt(R.emergency.hf - 0.07);
    await r.tick();

    assert.ok(
      emergencySends(r.fake).length >= 2,
      `DEFECT: the SUPERSEDED (RungNotCrossed) emergency rung stayed latched — HF fell to ≈${(R.emergency.hf - 0.07).toFixed(2)} and the keeper sent ${emergencySends(r.fake).length - 1} further keeper_protect(emergency) (dispatcher calls: ${r.fake.calls.length}); the position is left for liquidation`
    );
    const later = r.store.listDispatches({ account: id }).filter((d) => d.rung === "emergency" && d.key !== first.key);
    assert.ok(later.length >= 1, "DEFECT: no new emergency dispatch record was ever created after the world-superseded one");
    await r.close();
  });

  it("control (passes today): a CONFIRMED emergency rung that did not clear is re-armed and sent again", async () => {
    const { r } = await fireEmergency(() => ({ status: "CONFIRMED", signature: SIG(0) }));
    r.world.zecUsd = priceAt(R.emergency.hf - 0.04);
    await r.tick();
    assert.ok(emergencySends(r.fake).length >= 2, "rig: the CONFIRMED-but-ineffective path re-arms and resends emergency");
    await r.close();
  });

  it("control (passes today): after a world-superseded emergency, HF that stays above the trigger (inside the hysteresis band) sends nothing more", async () => {
    const { r } = await fireEmergency(() => RUNG_NOT_CROSSED);
    r.world.zecUsd = priceAt((R.emergency.hf + R.emergency.disarmHf) / 2); // above 1.05, below 1.07
    await r.tick();
    await r.tick();
    assert.equal(emergencySends(r.fake).length, 1, "no resend while the program would still refuse it as not crossed");
    await r.close();
  });
});
