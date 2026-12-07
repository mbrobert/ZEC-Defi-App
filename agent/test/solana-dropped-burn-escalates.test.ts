/**
 * RT-20261203-10 regression: a Base burn that never reaches finality must not hold the Solana last resort in silence.
 *
 * Derived from the record's proof (`redteam/RT-20261203-10` @ 8afcf6d,
 * `agent/test/redteam-wf-base-burn-1.test.ts`), reduced to the agreed fix direction: past the stall window the monitor
 * TELLS A PERSON on the `waitingEscalateS` cadence, and it still sends NOTHING — no second burn and no re-dispatch (the
 * existing no-second-burn rule stands). The proof's "asked again or the stage moved on" assertion asked for a re-send
 * that the finding's fix direction rules out.
 *
 * The confirm path is the real one: KeeperSolanaDispatcher.confirm -> advanceBridge -> KeeperBaseBurner.confirm ->
 * KeeperDispatcher.confirmBurn -> unminedVerdict, over a stub Base node that accepted the send and never forwarded it.
 * Before the fix the record sat SENT at `burn-sent` for ever with no escalation.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { TransactionReceiptNotFoundError } from "viem";
import { KAMINO_ZCASH_MARKET, rungById } from "@zyo/shared";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import type { KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { KeeperBaseBurner } from "../src/solana/baseBurner.js";
import { KeeperSolanaDispatcher, type SolanaDispatchIntent, type SolanaDispatchRecord, type SolanaDispatchResult } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore, emptyState } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";

const ONE_ZEC = 100_000_000n;
const LT = 0.65;
const R = { emergency: rungById("emergency") };
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
const P_EMERGENCY = priceAt(R.emergency.hf - 0.02);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const debtForHf = (c: bigint, px: number, hf: number): bigint => BigInt(Math.floor(((Number(c) / 1e8) * px * LT * 1e6) / hf));
const BASE_HASH = ("0x" + "ab".repeat(32)) as `0x${string}`;
const KEEPER = "0x00000000000000000000000000000000000000Ee" as const;
const ROUTER = "0x00000000000000000000000000000000000000Bb" as const;
const SENT_NONCE = 7;
const STALL_S = 1800;
const WAIT_TELL_S = 600;
const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
const sent = { chain: "base" as const, stage: "burn-sent" as const, burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount };

class Clock {
  ms = Date.parse("2026-12-03T12:00:00Z");
  now = () => new Date(this.ms);
}

class FakeWorld {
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
  private reserve(zec: boolean): ReserveView {
    const supply = 1_000_000n * (zec ? ONE_ZEC : 1_000_000n);
    return { slot: this.slot, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n, liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? this.zecUsd : 1), mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default };
  }
  snapshot(id: string): SolanaSnapshot {
    const p = this.positions.get(id)!;
    const cUsd = (Number(p.collateralZec) / 1e8) * this.zecUsd;
    const dUsd = Number(p.debtUsdc) / 1e6;
    const obligation: ObligationView = { slot: this.slot, stale: false, priceStatus: 63, owner: new PublicKey(id), lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve], zecDepositedCtokens: p.collateralZec, usdcBorrowedAmountSf: p.debtUsdc * SF_ONE, depositedValueSf: usdSf(cUsd), borrowFactorAdjustedDebtValueSf: usdSf(dUsd), borrowedAssetsMarketValueSf: usdSf(dUsd), allowedBorrowValueSf: usdSf(cUsd * 0.4), unhealthyBorrowValueSf: usdSf(cUsd * LT), hasDebt: true };
    const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: this.slot, unixTimestamp: this.nowS, priceUsd });
    return { slot: this.slot, nowS: this.nowS, obligation, zecReserve: this.reserve(true), usdcReserve: this.reserve(false), scopeZec: scope(430, this.zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: 0n, accountZec: 0n };
  }
  reader(): SolanaReader {
    return {
      slot: async () => this.slot,
      blockTime: async () => this.nowS,
      discover: async (): Promise<DiscoveredSolanaAccount[]> => [...this.positions.entries()].map(([id, p]) => ({ account: new PublicKey(id), view: p.view })),
      snapshot: async (a: PublicKey) => this.snapshot(a.toBase58()),
    } as unknown as SolanaReader;
  }
}

class RecordingNotifier implements Notifier {
  failures = 0;
  events: KeeperEvent[] = [];
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return false;
  }
  async deliver(e: KeeperEvent): Promise<{ personReached: boolean }> {
    this.events.push(e);
    return { personReached: false };
  }
}

function memoryStore(): KeeperStore<string, string> {
  const s = new KeeperStore<string, string>("/nonexistent/solana-dropped-burn-escalates.json", { idCodec: BASE58_ID_CODEC });
  const m = s as unknown as Record<string, unknown>;
  m.state = emptyState(BASE58_ID_CODEC);
  m.locked = true;
  m.assertLockOurs = async () => undefined;
  m.assertUntampered = async () => undefined;
  m.persist = async () => undefined;
  return s;
}

/** Base as the keeper's node sees it: the send was accepted and never reached the chain. */
function droppedBaseClient(clock: Clock) {
  return {
    getTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      throw new TransactionReceiptNotFoundError({ hash });
    },
    getTransactionCount: async () => SENT_NONCE,
    getBlock: async (a: { blockTag?: string; blockNumber?: bigint }) => ({ number: a.blockNumber ?? 1_000n, hash: ("0x" + "cc".repeat(32)) as `0x${string}`, timestamp: BigInt(Math.floor(clock.ms / 1000)) }),
    getLogs: async () => [],
  };
}

class RigDispatcher {
  calls: SolanaDispatchIntent[] = [];
  confirms: SolanaDispatchResult[] = [];
  private readonly real: KeeperSolanaDispatcher;
  constructor(log: Logger, clock: Clock) {
    const client = droppedBaseClient(clock);
    const reader = { head: async () => ({ number: 1_000n, timestamp: BigInt(Math.floor(clock.ms / 1000)) }) };
    const base = new KeeperDispatcher({ client, reader, keeper: KEEPER, router: ROUTER, config: { deadlineMs: 2_000 }, log, now: clock.now } as never);
    const baseBurner = new KeeperBaseBurner({ base, fees: null, policy: {} as never, collateralAssetForProbe: "0x0000000000000000000000000000000000000001", log });
    this.real = new KeeperSolanaDispatcher({ log, baseBurner, now: clock.now } as never);
  }
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls.push(intent);
    return { status: "REFUSED", reason: "unscripted (the rig records that the rung was asked again)" };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    const result = await this.real.confirm(record);
    this.confirms.push(result);
    return result;
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, lostBurnHoldS: STALL_S, waitingEscalateS: WAIT_TELL_S };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

const burnSent = async (intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> => {
  intent.onPairRead?.(linked);
  await intent.persistBeforeBurn?.({ nonce: SENT_NONCE, txHash: BASE_HASH, closeIds: [1n], leftOver: 0 });
  return { status: "SENT", signature: BASE_HASH, bridge: sent };
};

function rig() {
  const clock = new Clock();
  const world = new FakeWorld();
  const store = memoryStore();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "rt-wf-base-burn-1" });
  const fake = new RigDispatcher(log, clock);
  const escalations: { account: string; reasons: string[]; streak: number }[] = [];
  const notifier = new RecordingNotifier();
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log, config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier, onEscalate: (e) => escalations.push(e), now: clock.now });
  const tick = async (advanceS = 30) => {
    clock.ms += advanceS * 1000;
    world.slot += 5n;
    world.nowS += BigInt(advanceS);
    return monitor.tick(watchdog.beginTick());
  };
  const scene = async () => {
    const id = world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
    await tick();
    world.zecUsd = P_EMERGENCY;
    const scripted = burnSent;
    // The first dispatch is the burn; everything after it is the stage machine's confirm path.
    const realDispatch = fake.dispatch.bind(fake);
    let first = true;
    fake.dispatch = async (intent) => (first ? ((first = false), scripted(intent)) : realDispatch(intent));
    const t = await tick();
    assert.equal(t.outcomes.find((o) => o.account === id)!.fired, "emergency", "harness check: the emergency rung fired");
    const rec = store.listDispatches({ account: id }).find((d) => d.bridge)!;
    assert.equal(rec.sentNonce, SENT_NONCE, "harness check: the nonce is on disk with the crossing");
    return { id, key: rec.key };
  };
  return { clock, world, store, fake, escalations, notifier, tick, scene };
}

describe("RT-20261203-10: a dropped Base burn past the stall window tells a person, and sends no second burn", () => {
  it("nothing is escalated inside the stall window — a slow but healthy crossing is not an alarm", async () => {
    const r = rig();
    const s = await r.scene();
    // 1500 s: still inside the 1800 s window.
    for (let i = 0; i < 5; i++) await r.tick(300);
    assert.equal(r.escalations.filter((e) => e.account === s.id).length, 0, "no alarm before the stall window is outlasted");
    const rec = r.store.listDispatches({ account: s.id }).find((d) => d.key === s.key)!;
    assert.equal(rec.status, "SENT");
    assert.equal(rec.bridge?.stage, "burn-sent");
  });

  it("past the stall window a person is told, on the waitingEscalateS cadence, and the burn is never re-sent", async () => {
    const r = rig();
    const s = await r.scene();
    const askedBefore = r.fake.calls.length;
    // Two hours, four times the 1800 s stall window, ticking every 5 minutes; ZEC keeps sliding.
    for (let i = 0; i < 24; i++) {
      r.world.zecUsd = P_EMERGENCY * (1 - i * 0.005);
      await r.tick(300);
    }
    const rec = r.store.listDispatches({ account: s.id }).find((d) => d.key === s.key)!;
    assert.ok(r.fake.confirms.length >= 20, `harness check: the real stage machine confirmed the crossing every tick (${r.fake.confirms.length})`);
    assert.match(JSON.stringify(r.fake.confirms.at(-1)), /"SENT"/, "harness check: the stage machine answers SENT on the dropped burn");
    assert.equal(r.fake.calls.length, askedBefore, "no re-dispatch beside the open crossing — the no-second-burn rule stands");
    assert.equal(rec.status, "SENT", "the crossing stays open, waiting for a burn that may still land");
    assert.equal(rec.bridge?.stage, "burn-sent");
    const told = r.escalations.filter((e) => e.account === s.id && e.reasons.some((x) => /no Base finality/.test(x)));
    assert.ok(told.length >= 1, `a person is told the burn has no finality (${told.length} tells)`);
    // 2 h past a 1800 s window at a 600 s cadence: several tells, never one per tick.
    assert.ok(told.length >= 2 && told.length <= 10, `told on the waitingEscalateS cadence, not every tick (${told.length} tells)`);
    assert.match(told[0].reasons.join(" "), /stall window 1800 s/);
    assert.match(told[0].reasons.join(" "), /no second burn is sent/);
  });
});
