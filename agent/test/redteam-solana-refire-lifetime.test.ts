/**
 * Red team RT-20261126-5 (Low) — PK-9 never reached the Solana keeper: SolanaMonitor's episode-end patch
 * (agent/src/solana/monitor.ts, the no-fire branch) sets `episode = null` but writes `rungRefires` back
 * unchanged, so the "bounded re-arm of a CONFIRMED-but-ineffective rung" budget (maxRungRefires) is spent
 * once per keeper store lifetime, not once per episode. The perps twin resets it (perps/monitor.ts, PK-9).
 *
 * No attacker: the product's own lifecycle. Every cross-chain derisk delivery is a CONFIRMED that moves no
 * HF (dispatcher.ts "the repay is the next rung firing"), so only a re-arm turns it into the Solana repay.
 * Once the lifetime budget is spent, a later episode's derisk fires once, CONFIRMS ineffectively, and stays
 * latched: the delivered USDC sits idle until the uncapped emergency rung fires.
 *
 * Modelled with a fake Kamino world (no RPC) and a dispatcher that answers CONFIRMED without moving HF, the
 * same shape as test/solana-monitor.test.ts, with the store held in memory (no file I/O).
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

/** The real KeeperStore with its disk I/O stubbed out (the test writes no files). */
type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore<string, string> {
  constructor() {
    super("/redteam-rt-20261126-5-in-memory/store.json", { idCodec: BASE58_ID_CODEC });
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
const R = { warn: rungById("warn"), derisk: rungById("derisk"), emergency: rungById("emergency") };
/** The price that puts the fixture (10 ZEC, 3,990 USDC of debt) at `hf`. */
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
/** Inside the derisk band: under derisk, above emergency. */
const P_DERISK = priceAt((R.derisk.hf + R.emergency.hf) / 2);
/** Healthy again: above warn's disarm level, so every rung re-arms and the episode ends. */
const P_HEALTHY = priceAt(R.warn.disarmHf + 0.05);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const SIG = (i: number) => "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[i % 58].repeat(88);

/** One Kamino position whose refreshed numbers follow the Scope price (trimmed from solana-monitor.test.ts). */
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

/** Every action CONFIRMS and moves no HF — a cross-chain delivery (or any ineffective action) in miniature. */
class IneffectiveDispatcher implements SolanaDispatcher {
  calls: SolanaDispatchIntent[] = [];
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", signature: SIG(this.calls.length) };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    return { status: "CONFIRMED", signature: record.txHash! };
  }
}

class QuietNotifier implements Notifier {
  readonly channels: readonly string[] = ["recording"];
  readonly hasPersonChannel = false;
  failures = 0;
  async deliver(_e: KeeperEvent): Promise<Delivery> {
    return { personReached: false };
  }
}

const MAX_REFIRES = 2;
const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: MAX_REFIRES };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

async function rig() {
  const world = new FakeWorld();
  const store = new MemoryStore();
  await store.open();
  const log = new Logger(memorySink().sink, "debug", { svc: "redteam" });
  const fake = new IneffectiveDispatcher();
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log, config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier: new QuietNotifier(), onEscalate: () => {} });
  const tick = async () => {
    world.advance();
    return monitor.tick(watchdog.beginTick());
  };
  const deriskCalls = () => fake.calls.filter((c) => c.record.rung === "derisk").length;
  return { world, store, fake, tick, deriskCalls, close: () => store.close() };
}

/** One derisk episode: drop into the derisk band, tick `ticks` times (every action ineffective), recover. */
async function episode(r: Awaited<ReturnType<typeof rig>>, id: string, ticks: number): Promise<number> {
  const before = r.deriskCalls();
  r.world.zecUsd = P_DERISK;
  for (let i = 0; i < ticks; i++) await r.tick();
  const fired = r.deriskCalls() - before;
  r.world.zecUsd = P_HEALTHY;
  await r.tick();
  return fired;
}

describe("RT-20261126-5: the Solana refire bound is per episode, not per store lifetime", () => {
  it("control: inside one episode an ineffective CONFIRMED derisk re-arms exactly maxRungRefires times, then stays latched (the designed bound)", async () => {
    const r = await rig();
    r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick(); // discover, healthy
    const fired = await episode(r, [...r.world.positions.keys()][0], 6);
    assert.equal(fired, 1 + MAX_REFIRES, "first fire plus maxRungRefires re-arms, then the cap holds");
    await r.close();
  });

  it("after the episode ends the refire counter is cleared, and a later episode's ineffective derisk is re-armed again (a cross-chain delivery becomes the repay)", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();

    const first = await episode(r, id, 6);
    assert.equal(first, 1 + MAX_REFIRES, "episode 1: the designed per-episode budget is spent");
    const acct = r.store.getAccount(id)!;
    assert.equal(acct.episode, null, "episode 1 ended (healthy above warn's disarm level)");
    const carried = structuredClone(acct.rungRefires ?? {});

    // Weeks later, a new episode: derisk fires, its delivery CONFIRMS without moving HF.
    const second = await episode(r, id, 6);
    assert.ok(
      second >= 2,
      `DEFECT: in a later episode the ineffective-CONFIRMED derisk dispatched only ${second} time(s) and stayed latched — the delivered USDC is never turned into the Solana repay; the position sits between derisk and emergency unprotected`
    );
    assert.equal(second, first, "a later episode gets the same re-arm budget as the first");
    assert.deepEqual(
      carried,
      {},
      `DEFECT: the episode ended but rungRefires carried over as ${JSON.stringify(carried)} — the refire budget is lifetime, not per episode (PK-9 not ported to Solana)`
    );
    await r.close();
  });
});
