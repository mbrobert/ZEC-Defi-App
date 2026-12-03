/**
 * RED TEAM RT-20261126-28: a Base burn that is MINED AND REVERTS stays "in flight" for ever.
 *
 * Attacker: none needed. In a fast market the keeper's closeLpAndBurn simulates fine and reverts once mined
 * (the TWAP guard, the price band, slippage or the deadline); with ordering power an attacker forces it by
 * pushing the thin cbZEC/USDC pool for the one block that holds the keeper's burn.
 *
 * The confirm path below is the REAL one: KeeperSolanaDispatcher.confirm -> advanceBridge -> KeeperBaseBurner
 * .confirm -> KeeperDispatcher.confirmBurn, over a Base client whose receipt says `reverted`. Only the initial
 * send and the later firing are scripted. The store is held in memory (no disk).
 *
 * What today's code does: the reverted burn comes back FAILED (not permanent), the record keeps
 * bridge.stage = burn-sent, the monitor keeps it open across episodes and re-confirms it every tick, and
 * bridgeInFlightAgeS reports it on every later firing. Past the 30-minute stall window bridgeDecision then
 * routes every derisk/emergency rung of the account to the single-chain path: the Base LP never protects the
 * Solana loan again, although no USDC ever left Base.
 *
 * Passing = the attack fails (a reverted burn ends the crossing; the next crash may bridge again).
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
import { SolanaMonitor, type SolanaMonitorConfig } from "../src/solana/monitor.js";
import { bridgeDecision } from "../src/solana/pair.js";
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

/** One market whose refreshed numbers follow the price (copied, trimmed, from solana-monitor.test.ts). */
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
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return false;
  }
  async deliver(_e: KeeperEvent): Promise<Delivery> {
    return { personReached: false };
  }
}

/** A KeeperStore held in memory: the lock, the tamper check and the atomic write are stubbed out (no disk). */
function memoryStore(): KeeperStore<string, string> {
  const s = new KeeperStore<string, string>("/nonexistent/redteam-rt28-in-memory.json", { idCodec: BASE58_ID_CODEC });
  const m = s as unknown as Record<string, unknown>;
  m.state = emptyState(BASE58_ID_CODEC);
  m.locked = true;
  m.assertLockOurs = async () => undefined;
  m.assertUntampered = async () => undefined;
  m.persist = async () => undefined;
  return s;
}

/**
 * `dispatch` is scripted (the send and the later firing); `confirm` is the production stage machine over a
 * Base client whose receipt for the burn is a mined revert — what Base returns for every later read too.
 */
class RigDispatcher implements SolanaDispatcher {
  calls: SolanaDispatchIntent[] = [];
  script: ((i: SolanaDispatchIntent) => SolanaDispatchResult)[] = [];
  confirms: { key: string; result: SolanaDispatchResult }[] = [];
  private readonly real: KeeperSolanaDispatcher;
  constructor(log: Logger) {
    // The founder's choice (2026-12-02, Next up 42): since Next up 50 a revert is final only in a safe block — the stub's
    // receipt names one and getBlock reports it safe, with the same hash.
    const BLOCK_HASH = ("0x" + "b1".repeat(32)) as `0x${string}`;
    const client = {
      getTransactionReceipt: async () => ({ status: "reverted", logs: [], blockNumber: 100n, blockHash: BLOCK_HASH }),
      getBlock: async (a: { blockTag?: string; blockNumber?: bigint }) => (a.blockTag === "safe" ? { number: 200n, hash: ("0x" + "cc".repeat(32)) } : { number: a.blockNumber ?? 100n, hash: BLOCK_HASH }),
    };
    const base = new KeeperDispatcher({ client, config: { deadlineMs: 2_000 }, log } as never);
    const baseBurner = new KeeperBaseBurner({ base, fees: null, policy: {} as never, collateralAssetForProbe: "0x0000000000000000000000000000000000000001", log });
    this.real = new KeeperSolanaDispatcher({ log, baseBurner } as never);
  }
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls.push(intent);
    const fn = this.script.shift();
    return fn ? fn(intent) : { status: "REFUSED", reason: "unscripted" };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    const result = await this.real.confirm(record);
    this.confirms.push({ key: record.key, result });
    return result;
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

function rig() {
  const world = new FakeWorld();
  const store = memoryStore();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "rt28" });
  const fake = new RigDispatcher(log);
  const escalations: { account: string; reasons: string[] }[] = [];
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log, config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier: new RecordingNotifier(), onEscalate: (e) => escalations.push(e) });
  const tick = async () => {
    world.slot += 5n;
    world.nowS += 2n;
    return monitor.tick(watchdog.beginTick());
  };
  return { world, store, fake, escalations, tick };
}

/** A later firing: record the in-flight age the monitor hands the dispatcher, and route it as production would. */
function firing(seen: (number | null | undefined)[]) {
  return (intent: SolanaDispatchIntent): SolanaDispatchResult => {
    seen.push(intent.inFlightAgeS);
    intent.onPairRead?.(linked);
    return { status: "REFUSED", reason: "recorded" };
  };
}
const route = (age: number | null | undefined) => bridgeDecision({ action: "derisk", status: "linked", burnerAvailable: true, inFlightAgeS: age ?? null, stallS: 1800, idleCoversNeed: false }).route;

describe("RT-20261126-28: a Base burn that reverted on chain does not hold the account's bridge for ever", () => {
  it("control: an account that never burned fires derisk with nothing in flight, and the rung is routed to the Base LP", async () => {
    const r = rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
    await r.tick();
    r.world.zecUsd = P_DERISK;
    const seen: (number | null | undefined)[] = [];
    r.fake.script.push(firing(seen));
    const t = await r.tick();
    assert.equal(t.outcomes.find((o) => o.account === id)!.fired, "derisk");
    assert.deepEqual(seen, [null]);
    assert.equal(route(seen[0]), "bridge");
  });

  it("after one reverted keeper burn, the next crash (a new episode, 2 h later) may still close the Base LP and burn home", async () => {
    const r = rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
    await r.tick();
    // 1. derisk fires and is answered on Base: the burn is sent (SENT, burn-sent)
    r.world.zecUsd = P_DERISK;
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: sent };
    });
    await r.tick();
    const key = r.store.listDispatches({ account: id }).find((d) => d.bridge)!.key;

    // 2. the burn is mined and REVERTS: the real stage machine reads the receipt
    await r.tick();
    assert.equal(r.fake.confirms.length, 1, "the crossing was confirmed once");
    const first = r.fake.confirms[0].result;
    assert.equal(first.status, "FAILED");
    assert.match((first as { error: string }).error, /reverted on chain/, "harness check: this is the reverted-receipt path");

    // 3. health recovers: the episode ends
    r.world.zecUsd = 1000;
    await r.tick();
    assert.equal(r.store.getAccount(id)!.episode, null, "harness check: the first episode ended");

    // 4. two hours later the next crash fires derisk on the same account
    await r.store.mutate((s) => {
      const d = s.dispatches.find((x) => x.key === key)!;
      d.createdAt = new Date(Date.now() - 7200_000).toISOString();
    });
    r.world.zecUsd = P_DERISK;
    const seen: (number | null | undefined)[] = [];
    r.fake.script.push(firing(seen));
    const t = await r.tick();
    assert.equal(t.outcomes.find((o) => o.account === id)!.fired, "derisk", "harness check: the new crash fired derisk");
    assert.equal(seen.length, 1, "harness check: the dispatcher was asked");

    // Every safe outcome is checked, and every one the attack defeats is reported together.
    const broken: string[] = [];
    const want = (ok: boolean, msg: string) => void (ok || broken.push(msg));
    const rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    want(!(rec.bridge && rec.bridge.stage !== "delivered" && rec.status !== "ABANDONED"), `ATTACK WORKED: the reverted burn is still an open crossing (status ${rec.status}, stage ${rec.bridge?.stage}) — nothing left Base, yet it is tracked as USDC in transit`);
    want(r.fake.confirms.length === 1, `ATTACK WORKED: the dead crossing was re-confirmed ${r.fake.confirms.length - 1} more time(s) after its revert was seen — it takes a resume slot every tick for ever`);
    want(seen[0] === null, `ATTACK WORKED: the new episode's derisk was told a burn is in flight (${String(seen[0])} s old) — a burn that reverted two hours ago`);
    want(route(seen[0]) === "bridge", `ATTACK WORKED: the rung is routed '${route(seen[0])}' — the Base LP is never closed and burned home for this account again; the loan is answered by the reserve, a keeper sale of the user's ZEC, or nothing`);
    const lie = r.escalations.flatMap((e) => e.reasons).find((x) => x.includes(key) && /burned USDC is not delivered/.test(x));
    want(lie === undefined, `ATTACK WORKED: the operator was told "${lie}" about a burn that reverted`);
    assert.deepEqual(broken, [], broken.join("\n"));
  });
});
