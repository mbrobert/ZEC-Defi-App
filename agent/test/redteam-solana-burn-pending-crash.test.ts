/**
 * RED TEAM RT-20261126-32: a Base burn whose receipt is not yet found crashes the whole Solana keeper.
 *
 * Attacker: none needed. Any Base burn still pending at the next tick (a gas spike, a lagging load-balanced RPC
 * node) is enough; a dropped or replaced burn (RT-20261124-11, or a nonce collision on the same Base key) makes
 * it last for ever, and a lying or withholding Base RPC can hold it at will.
 *
 * The confirm path below is the REAL one: KeeperSolanaDispatcher.confirm -> advanceBridge -> KeeperBaseBurner
 * .confirm -> KeeperDispatcher.confirmBurn, over a Base client whose getTransactionReceipt returns null (pending).
 * confirmBurn answers {status: SENT, txHash: 0x...} with no bridge; mapBurn carries the 0x hash as `signature`
 * with bridge undefined; recordResult writes it into the record's `txHash`; the store (BASE58 codec) refuses it
 * ("txHash malformed"); recordResult sits outside resumePending's try, so monitor.tick rejects. In production
 * runSolanaKeeper's loop has no catch and the process exits 1 — on restart the same record is resumed first.
 * Only the initial send is scripted. The store is held in memory (no disk).
 *
 * Passing = the attack fails (a pending burn is a wait: the tick resolves, every account is evaluated, the
 * crossing record keeps its bridge and a Solana-shaped txHash).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET, rungById } from "@zyo/shared";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { KeeperBaseBurner } from "../src/solana/baseBurner.js";
import { KeeperSolanaDispatcher, type SolanaDispatchIntent, type SolanaDispatchRecord, type SolanaDispatchResult, type SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig, type SolanaTickReport } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore, emptyState } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";

const ONE_ZEC = 100_000_000n;
const LT = 0.65;
const R = { derisk: rungById("derisk"), emergency: rungById("emergency") };
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
const P_DERISK = priceAt((R.derisk.hf + R.emergency.hf) / 2);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const debtForHf = (c: bigint, px: number, hf: number): bigint => BigInt(Math.floor(((Number(c) / 1e8) * px * LT * 1e6) / hf));
const BASE_HASH = "0x" + "ab".repeat(32);
const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
const sent = { chain: "base" as const, stage: "burn-sent" as const, burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount };

/** One market whose refreshed numbers follow the price (copied, trimmed, from the RT-28 harness). */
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

class SilentNotifier implements Notifier {
  failures = 0;
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return false;
  }
  async deliver(_e: KeeperEvent): Promise<Delivery> {
    return { personReached: false };
  }
}

/** A KeeperStore held in memory with the Solana keeper's BASE58 codec: lock, tamper check and write stubbed (no disk). */
function memoryStore(): KeeperStore<string, string> {
  const s = new KeeperStore<string, string>("/nonexistent/redteam-rt32-in-memory.json", { idCodec: BASE58_ID_CODEC });
  const m = s as unknown as Record<string, unknown>;
  m.state = emptyState(BASE58_ID_CODEC);
  m.locked = true;
  m.assertLockOurs = async () => undefined;
  m.assertUntampered = async () => undefined;
  m.persist = async () => undefined;
  return s;
}

/** `dispatch` is scripted (the send); `confirm` is the production stage machine over the given Base receipt. */
class RigDispatcher implements SolanaDispatcher {
  script: ((i: SolanaDispatchIntent) => SolanaDispatchResult)[] = [];
  confirms: { key: string; result: SolanaDispatchResult }[] = [];
  private readonly real: KeeperSolanaDispatcher;
  constructor(log: Logger, receipt: () => Promise<unknown>) {
    const client = { getTransactionReceipt: receipt };
    const base = new KeeperDispatcher({ client, config: { deadlineMs: 2_000 }, log } as never);
    const baseBurner = new KeeperBaseBurner({ base, fees: null, policy: {} as never, collateralAssetForProbe: "0x0000000000000000000000000000000000000001", log });
    this.real = new KeeperSolanaDispatcher({ log, baseBurner } as never);
  }
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    const fn = this.script.shift();
    return fn ? fn(intent) : { status: "REFUSED", reason: "unscripted" };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    const result = await this.real.confirm(record);
    this.confirms.push({ key: record.key, result });
    return result;
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 10, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

/** A (linked, about to fire derisk over the bridge) and B (unpaired, healthy); tick 1 registers, tick 2 sends A's burn. */
async function scene(receipt: () => Promise<unknown>) {
  const world = new FakeWorld();
  const store = memoryStore();
  const log = new Logger(memorySink().sink, "debug", { svc: "rt32" });
  const fake = new RigDispatcher(log, receipt);
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log, config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier: new SilentNotifier(), onEscalate: () => undefined });
  const tick = async (): Promise<SolanaTickReport> => {
    world.slot += 5n;
    world.nowS += 2n;
    return monitor.tick(watchdog.beginTick());
  };
  const a = world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
  const b = world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 3.5));
  await tick();
  world.zecUsd = P_DERISK;
  fake.script.push((intent) => {
    intent.onPairRead?.(linked);
    return { status: "SENT", signature: BASE_HASH, bridge: sent };
  });
  const t1 = await tick();
  assert.equal(t1.outcomes.find((o) => o.account === a)!.fired, "derisk", "harness check: A fired derisk");
  assert.equal(t1.outcomes.find((o) => o.account === b)!.fired, null, "harness check: B is healthy and fires nothing");
  const rec = store.listDispatches({ account: a }).find((d) => d.bridge)!;
  assert.ok(rec, "harness check: A's crossing is stored");
  assert.equal(rec.bridge!.stage, "burn-sent", "harness check: the crossing waits on the Base receipt");
  return { store, fake, tick, a, b, key: rec.key, attempts0: rec.attempts };
}

/** Run a tick and report whether it resolved, without letting a rejection end the test early. */
async function settle(p: Promise<SolanaTickReport>): Promise<{ ok: true; report: SolanaTickReport } | { ok: false; error: string }> {
  try {
    return { ok: true, report: await p };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

describe("RT-20261126-32: a Base burn still pending does not crash the Solana keeper", () => {
  it("control: a burn whose receipt is a mined revert is handled inside the tick (it resolves, both accounts evaluated)", async () => {
    const s = await scene(async () => ({ status: "reverted", logs: [] }));
    const t = await settle(s.tick());
    assert.ok(t.ok, `control: the tick must resolve (${t.ok ? "" : t.error})`);
    assert.equal(t.report.evaluated, 2);
    assert.equal(s.fake.confirms[0].result.status, "FAILED", "control: the reverted-receipt path ran");
  });

  it("a burn whose receipt is not found yet is a wait: the tick resolves, every account is evaluated, the crossing is kept", async () => {
    const s = await scene(async () => null);
    const t2 = await settle(s.tick());
    // harness check: the real stage machine ran and produced the bridge-less SENT the finding names
    assert.equal(s.fake.confirms.length, 1, "harness check: the crossing was confirmed through the real stage machine");
    const r = s.fake.confirms[0].result;
    assert.equal(r.status, "SENT", "harness check: a missing receipt is SENT");
    assert.equal("bridge" in r ? r.bridge : undefined, undefined, "harness check: confirmBurn's SENT carries no bridge");

    const broken: string[] = [];
    const want = (ok: boolean, msg: string) => void (ok || broken.push(msg));
    want(t2.ok, `ATTACK WORKED: monitor.tick rejected ("${t2.ok ? "" : t2.error}") — in production runSolanaKeeper's loop has no catch and the keeper process exits`);
    want(t2.ok && t2.report.evaluated === 2, `ATTACK WORKED: ${t2.ok ? t2.report.evaluated : 0} of 2 accounts evaluated — unpaired account B (and every other Solana account) goes unprotected while one Base receipt is missing`);
    const rec = s.store.listDispatches({ account: s.a }).find((d) => d.key === s.key)!;
    want(rec.status === "SENT" && rec.bridge?.stage === "burn-sent", `ATTACK WORKED: the crossing record lost its state (status ${rec.status}, stage ${rec.bridge?.stage})`);
    want(rec.txHash === undefined || !rec.txHash.startsWith("0x"), `ATTACK WORKED: the Base hash ${rec.txHash} was put in a Solana record's txHash`);
    want(rec.attempts === s.attempts0, `ATTACK WORKED: a wait was charged as an attempt (${s.attempts0} -> ${rec.attempts})`);
    // the restart: the same record is resumed first, and the crash repeats
    const t3 = await settle(s.tick());
    want(t3.ok, `ATTACK WORKED: the next tick rejects too ("${t3.ok ? "" : t3.error}") — a crash loop for as long as the receipt is missing`);
    assert.deepEqual(broken, [], broken.join("\n"));
  });
});
