/**
 * Red team RT-20261126-3 — K-8 on Solana: one observe-only tick against the keeper's own store (a restart
 * without KEEPER_SOLANA_KEYPAIR) turns an in-flight keeper_protect, and an open CCTP crossing, into a
 * `permanent:` REFUSED; the keeper ABANDONS both on its first tick back, latching the rung and dropping the
 * crossing. SolanaObserveOnlyDispatcher.confirm answers "nothing was ever sent" for records that were sent.
 *
 * Attacker: operator error (one restart with the key unset). Rig copied from solana-monitor.test.ts, with the
 * store kept in memory (MemoryStore) and the fake dispatcher not reading the store from disk.
 *
 * Every assertion states the SAFE outcome. Passing = the attack fails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET, rungById } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { SolanaObserveOnlyDispatcher, type SolanaDispatchIntent, type SolanaDispatchRecord, type SolanaDispatchResult, type SolanaDispatcher } from "../src/solana/dispatcher.js";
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
    super("/redteam-rt-20261126-3-in-memory/store.json", { idCodec: BASE58_ID_CODEC });
    const self = this as unknown as StoreInternals;
    self.assertLockOurs = async () => {};
    self.persist = async () => {};
  }
  override async open(): Promise<void> {
    const self = this as unknown as StoreInternals;
    self.state = emptyState<string, string>(BASE58_ID_CODEC);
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
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const debtForHf = (collateralZec: bigint, zecUsd: number, hf: number): bigint => BigInt(Math.floor(((Number(collateralZec) / 1e8) * zecUsd * LT * 1e6) / hf));
const SIG = (i: number) => "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[i % 58].repeat(88);

interface Position { view: UserAccountView; collateralZec: bigint; debtUsdc: bigint; idleUsdc: bigint }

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

/** Scripted keeper dispatcher (in memory; no store read from disk). */
class FakeDispatcher implements SolanaDispatcher {
  calls: SolanaDispatchIntent[] = [];
  confirms: SolanaDispatchRecord[] = [];
  script: ((intent: SolanaDispatchIntent) => Promise<SolanaDispatchResult> | SolanaDispatchResult)[] = [];
  confirmScript: ((record: SolanaDispatchRecord) => SolanaDispatchResult)[] = [];
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls.push(intent);
    const fn = this.script.shift();
    return fn ? fn(intent) : intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", signature: SIG(this.calls.length) };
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
    return true;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

async function rig() {
  const world = new FakeWorld();
  const store = new MemoryStore();
  await store.open();
  const log = new Logger(memorySink().sink, "debug", { svc: "redteam" });
  const notifier = new RecordingNotifier();
  const fake = new FakeDispatcher();
  const escalations: { account: string; reasons: string[] }[] = [];
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const mk = (dispatcher: SolanaDispatcher) =>
    new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher, log, config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier, onEscalate: (e) => escalations.push(e) });
  const keeper = mk(fake);
  // The same store, opened by a process restarted without KEEPER_SOLANA_KEYPAIR (keeper.ts:196).
  const observe = mk(new SolanaObserveOnlyDispatcher(log, notifier));
  const tick = async () => {
    world.advance();
    return keeper.tick(watchdog.beginTick());
  };
  const observeTick = async () => {
    world.advance();
    return observe.tick(watchdog.beginTick());
  };
  return { world, store, fake, notifier, escalations, tick, observeTick, close: () => store.close() };
}

/** Emergency fires; the transaction is broadcast and its signature persisted: the record is SENT. */
async function sentEmergency(r: Awaited<ReturnType<typeof rig>>) {
  const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
  await r.tick();
  r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
  r.fake.script.push(async (i) => {
    await i.persistBeforeSend!({ signature: SIG(9), plan: {} as never });
    return { status: "SENT", signature: SIG(9) };
  });
  await r.tick();
  const rec = r.store.listDispatches({ account: id }).find((d) => d.rung === "emergency")!;
  assert.equal(rec.status, "SENT", "setup: the emergency record is SENT");
  return { id, key: rec.key };
}

const DROPPED = (): SolanaDispatchResult => ({ status: "FAILED", error: "signature not found (blockhash likely expired); re-evaluate and re-send" });

describe("Next up 148: a rung first crossed in a keyless window", () => {
  it("pages the keeper's own configuration, never the owner's grant", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 0n);
    r.world.zecUsd = priceAt(R.derisk.hf - 0.02);
    for (let i = 0; i < 3; i++) await r.observeTick();
    assert.equal(r.store.listDispatches({ account: id }).length, 1, "setup: the derisk rung fired once and was refused in observe-only");
    const kinds = r.notifier.events.map((e) => e.kind);
    assert.ok(!kinds.includes("grant-misconfigured"), `an observe-only refusal was paged as the owner's grant problem: ${kinds.join(",")}`);
    const told = r.escalations.filter((e) => e.account === id).flatMap((e) => e.reasons).join("\n");
    assert.match(told, /observe-only/);
    assert.match(told, /KEEPER_SOLANA_KEYPAIR/);
    assert.doesNotMatch(told, /needs the owner/);
    await r.close();
  });
});

describe("RT-20261126-3: an observe-only restart must not abandon in-flight Solana work", () => {
  it("control: without the restart, the keeper keeps driving a SENT emergency record whose send was dropped", async () => {
    const r = await rig();
    const { id, key } = await sentEmergency(r);
    r.fake.confirmScript.push(DROPPED);
    for (let i = 0; i < 3; i++) await r.tick();
    const rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.notEqual(rec.status, "ABANDONED", `control: ${rec.error}`);
    assert.ok(r.fake.confirms.length + r.fake.calls.length > 2, "control: the keeper retried the emergency");
    await r.close();
  });

  it("case A: one observe-only tick, then the key comes back — the SENT emergency is not abandoned and the keeper re-confirms or re-sends it", async () => {
    const r = await rig();
    const { id, key } = await sentEmergency(r);
    const callsBefore = r.fake.calls.length;
    await r.observeTick();
    const midError = r.store.listDispatches({ account: id }).find((d) => d.key === key)!.error;
    r.fake.confirmScript.push(DROPPED);
    for (let i = 0; i < 3; i++) await r.tick();
    const rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.notEqual(rec.status, "ABANDONED", `one observe-only restart made the keeper ABANDON its in-flight emergency (${rec.error})`);
    assert.ok(r.fake.confirms.length + (r.fake.calls.length - callsBefore) >= 1, "the keeper never touched the emergency again — the last-resort rung is latched with nothing sent");
    assert.ok(!r.escalations.some((e) => e.reasons.some((x) => x.includes(key) && x.includes("observe-only"))), "the keeper sent the owner to the grant for an observe-only artefact");
    assert.ok(!midError?.includes("nothing was ever sent"), `the observe-only process stamped a broadcast record "${midError}" — false`);
    await r.close();
  });

  it("case B: one observe-only tick during an open CCTP crossing — the crossing is not abandoned and the keeper keeps driving it", async () => {
    const r = await rig();
    const BASE_HASH = "0x" + "ab".repeat(32);
    const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
    const sent = { chain: "base" as const, stage: "burn-sent" as const, burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount };
    const confirmed = { ...sent, stage: "burn-confirmed" as const, amountUsdc: "1000000000", nonce: "0x" + "11".repeat(32) };
    const wait = (): SolanaDispatchResult => ({ status: "SENT", signature: BASE_HASH, bridge: confirmed });
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt((R.derisk.hf + R.emergency.hf) / 2);
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: sent };
    });
    await r.tick();
    const key = r.store.listDispatches({ account: id }).find((d) => d.bridge)!.key;
    r.fake.confirmScript.push(wait);
    await r.tick(); // burn-confirmed: the USDC is burned on Base and waiting on Circle
    const confirmsBefore = r.fake.confirms.length;
    assert.equal(r.store.listDispatches({ account: id }).find((d) => d.key === key)!.bridge?.stage, "burn-confirmed", "setup: crossing open at burn-confirmed");

    await r.observeTick();
    r.fake.confirmScript.push(wait, wait);
    await r.tick();
    await r.tick();
    const rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.notEqual(rec.status, "ABANDONED", `one observe-only restart made the keeper ABANDON an open crossing — burned USDC left undelivered (${rec.error})`);
    assert.ok(r.fake.confirms.length - confirmsBefore >= 1, "the keeper never re-entered the crossing's stage machine after the restart");
    await r.close();
  });
});
