/**
 * RT-20261127-9 — Severity: Medium as filed (two of three refuters corrected it to Low: it needs a restart plus a
 * getProgramAccounts failure that persists while the other reads succeed; the keeper fails closed and escalates).
 *
 * Flaw: agent/src/solana/monitor.ts:110 keeps `views` (the discovered UserAccount views) only in memory, empty at
 * process start; it is replaced only by a successful discover() (:325). When discover() throws, the tick logs
 * "discovery failed — evaluating the accounts already registered" (:219-222) and then evaluateOne (:348-351)
 * finds no view for every registered account and records UNKNOWN "account not found on chain this tick" WITHOUT
 * calling reader.snapshot — although snapshot (reader.ts:127) derives the obligation from the account address
 * alone and the view is only needed for entryHfBps, where resolveLadder already falls back to the floor ladder.
 * So after a restart, while getProgramAccounts (gPA) is refused / rate-limited / times out, every registered
 * Solana account goes unprotected at once and no rung fires.
 *
 * What a fix must make true: an account the store already holds is valued from its own reads after a restart
 * even when discover() fails (snapshot from the store's address, or a getAccountInfo on the single UserAccount
 * PDA), and a rung fires for the one below it. Note (refuter 1/2): KeeperSolanaDispatcher.dispatch
 * (dispatcher.ts:192 → readUserAccount :672-673) also runs the full reader.discover() per dispatch, so a real
 * fix must cover that call site too; this test uses a scripted dispatcher and only proves the monitor half.
 *
 * In memory only: the KeeperStore is patched so its "disk" is a string held by the test (no fs, no tmpdir).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { rungById, KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import type { SolanaDispatchIntent, SolanaDispatchRecord, SolanaDispatchResult, SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
// Setup typing only (founder's standing permission, 2026-12-02): the reserve fields RT-20261127-2 added, and the Scope feed
// read from shared's market constants (PK.scopePrices is gone). No assertion changed.
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore, emptyState, parseStore } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";

// ---- an in-memory KeeperStore: the same class, with its fs-touching internals replaced -------------------------

interface Disk {
  content: string | null;
}
/** Never touched: the patched store does no fs I/O. Must only be absolute for the constructor. */
const VIRTUAL_PATH = "/oilskin-redteam-in-memory/solana-store.json";

function memoryStore(disk: Disk): KeeperStore<string, string> {
  const store = new KeeperStore<string, string>(VIRTUAL_PATH, { idCodec: BASE58_ID_CODEC });
  const s = store as unknown as Record<string, unknown>;
  s.open = async () => {
    s.state = disk.content === null ? emptyState<string, string>(BASE58_ID_CODEC) : parseStore<string, string>(disk.content, VIRTUAL_PATH, BASE58_ID_CODEC);
    s.locked = true;
    disk.content = JSON.stringify(s.state, null, 2);
  };
  s.close = async () => {
    await (s.queue as Promise<unknown>);
    s.locked = false;
    s.state = null;
  };
  s.persist = async () => {
    disk.content = JSON.stringify(s.state, null, 2);
  };
  s.assertLockOurs = async () => undefined;
  s.assertUntampered = async () => undefined;
  return store;
}

// ---- a fake Kamino world (the shape of solana-monitor.test.ts's FakeWorld) -----------------------------------

const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const R = { repay: rungById("repay"), derisk: rungById("derisk") };
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
/** Inside the repay band of the floor's ladder: under repay (1.16), above de-risk (1.09). */
const P_REPAY = priceAt((R.repay.hf + R.derisk.hf) / 2);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIG = (i: number) => B58[i % 58].repeat(88);

interface Position {
  view: UserAccountView;
  collateralZec: bigint;
  debtUsdc: bigint;
  idleUsdc: bigint;
}

class FakeWorld {
  slot = 447_000_000n;
  nowS = 1_789_000_000n;
  zecUsd = 1000;
  /** The trigger: getProgramAccounts refused (timeout / HTTP 429 / provider policy). */
  gpaFails = false;
  discoverCalls = 0;
  snapshotCalls = 0;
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
    this.snapshotCalls++;
    const p = this.positions.get(id);
    if (!p) throw new Error(`no such account ${id}`);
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
    return { slot: this.slot, nowS: this.nowS, obligation, zecReserve: this.reserve(true), usdcReserve: this.reserve(false), scopeZec: scope(430, this.zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: p.idleUsdc, accountZec: 0n };
  }
  reader(): SolanaReader {
    const fake = {
      slot: async () => this.slot,
      blockTime: async () => this.nowS,
      discover: async (): Promise<DiscoveredSolanaAccount[]> => {
        this.discoverCalls++;
        if (this.gpaFails) throw new Error("rpc: getProgramAccounts timed out after 15000 ms");
        return [...this.positions.entries()].map(([id, p]) => ({ account: new PublicKey(id), view: p.view }));
      },
      // Setup (founder's standing permission, 2026-12-02; no assertion changed): the one-account read a fix adds
      // (`SolanaReader.readAccount`, getAccountInfo on the address), answering as the chain does — gPA's failure is its own.
      readAccount: async (account: PublicKey) => this.positions.get(account.toBase58())?.view ?? null,
      // The reader's snapshot needs only the account (it derives the obligation from it); the view is passed but unused.
      snapshot: async (account: PublicKey) => this.snapshot(account.toBase58()),
    };
    return fake as unknown as SolanaReader;
  }
}

class RecordingDispatcher implements SolanaDispatcher {
  calls: SolanaDispatchIntent[] = [];
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", signature: SIG(this.calls.length - 1) };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    return { status: "CONFIRMED", signature: record.txHash! };
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

/** One keeper process: a fresh SolanaMonitor (empty `views`) over a store opened from the shared in-memory disk. */
async function boot(world: FakeWorld, disk: Disk) {
  const store = memoryStore(disk);
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "redteam" });
  const dispatcher = new RecordingDispatcher();
  const escalations: { account: string; reasons: string[]; streak: number }[] = [];
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher, log, config: CONFIG, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, onEscalate: (e) => escalations.push(e) });
  const tick = async () => {
    world.advance();
    return monitor.tick(watchdog.beginTick());
  };
  return { store, dispatcher, escalations, sink, tick, close: () => store.close() };
}

/** Process 1: registers and values the victim (healthy, HF ≈ 1.629), then the process stops. */
async function firstProcess() {
  const world = new FakeWorld();
  const disk: Disk = { content: null };
  const victim = world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
  const p1 = await boot(world, disk);
  const rep = await p1.tick();
  return { world, disk, victim, p1, rep };
}

describe("RT-20261127-9: the Solana monitor's account views live only in memory", () => {
  it("control: before the restart the first monitor discovers, registers and values the victim OK; the store keeps it across the restart", async () => {
    const { disk, victim, p1, rep } = await firstProcess();
    assert.equal(rep.discovered, 1);
    assert.equal(rep.outcomes.length, 1);
    assert.equal(rep.outcomes[0].account, victim);
    assert.equal(rep.outcomes[0].valuation, "OK");
    assert.ok(Math.abs(rep.outcomes[0].hf! - 1.6291) < 0.001, `hf ${rep.outcomes[0].hf}`);
    assert.equal(p1.dispatcher.calls.length, 0, "healthy: nothing fires");
    await p1.close();
    const reopened = memoryStore(disk);
    await reopened.open();
    assert.ok(reopened.getAccount(victim), "the victim is still registered after the restart");
    assert.equal(reopened.getAccount(victim)!.lastValuation, "OK");
    await reopened.close();
  });

  it("control: a WARM monitor (no restart) whose getProgramAccounts starts failing still values the victim and fires repay", async () => {
    const { world, victim, p1 } = await firstProcess();
    world.gpaFails = true;
    world.zecUsd = P_REPAY;
    const rep = await p1.tick();
    assert.equal(rep.outcomes[0].account, victim);
    assert.equal(rep.outcomes[0].valuation, "OK", "the last good view is kept");
    assert.equal(rep.outcomes[0].fired, "repay");
    assert.equal(p1.dispatcher.calls.length, 1);
    await p1.close();
  });

  it("control: after a restart with getProgramAccounts working, the victim in the repay band fires repay", async () => {
    const { world, disk, victim, p1 } = await firstProcess();
    await p1.close();
    world.zecUsd = P_REPAY;
    const p2 = await boot(world, disk);
    const rep = await p2.tick();
    assert.equal(rep.discovered, 0, "already registered from the store");
    assert.equal(rep.outcomes[0].account, victim);
    assert.equal(rep.outcomes[0].valuation, "OK");
    assert.equal(rep.outcomes[0].fired, "repay");
    assert.equal(p2.dispatcher.calls.length, 1);
    assert.equal(p2.dispatcher.calls[0].record.action, "repay");
    await p2.close();
  });

  it("SAFE OUTCOME: after a restart while getProgramAccounts fails, the registered victim in the repay band is still valued from its own reads and repay reaches the dispatcher", async () => {
    const { world, disk, victim, p1 } = await firstProcess();
    await p1.close();
    // The restart: a NEW SolanaMonitor (empty views) over the same store state; gPA now refused; ZEC falls into the repay band.
    world.gpaFails = true;
    world.zecUsd = P_REPAY;
    const p2 = await boot(world, disk);
    const snapsBefore = world.snapshotCalls;
    const rep = await p2.tick();
    assert.ok(world.discoverCalls >= 2, "the trigger ran: the restarted monitor's discover() was called and threw");
    assert.equal(rep.outcomes.length, 1, "the registered victim was evaluated");
    const o = rep.outcomes[0];
    assert.equal(o.account, victim);
    const acct = p2.store.getAccount(victim)!;
    assert.equal(
      o.valuation,
      "OK",
      `the victim (HF ≈ 1.125, under repay 1.16) must be valued from its own reads after the restart; got ${o.valuation} ` +
        `with reasons ${JSON.stringify(acct.lastReasons)} and ${world.snapshotCalls - snapsBefore} snapshot read(s) — ` +
        "monitor.ts:348-351 records UNKNOWN 'account not found on chain this tick' because `views` (:110) is empty after a restart and discover() failed"
    );
    assert.equal(o.fired, "repay");
    assert.equal(p2.dispatcher.calls.length, 1, "the repay intent reaches the dispatcher");
    assert.equal(p2.dispatcher.calls[0].record.action, "repay");
    await p2.close();
  });
});
