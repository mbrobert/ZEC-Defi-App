/**
 * RT-20261126-32 / RT-20261127-10, beyond the red team's own proofs: one record whose result the store refuses is
 * contained to that record, on the Solana keeper and on the perps keeper. (The pending-receipt root cause itself is
 * the red team's own proof, redteam-solana-burn-pending-crash.test.ts.)
 *
 *  - Solana, the red team's "fix vs bypass" check: a SECOND record that fails validation for another reason (a
 *    single-chain confirm answering a malformed signature) still does not stop the other accounts' evaluation; a
 *    record that was SENT stays SENT (a transaction may be in flight: it is confirmed again, never re-sent because a
 *    write failed), and a person is told ONCE, not every tick.
 *  - Perps: a hash that is malformed on every send is charged as an attempt, so it reaches the attempt cap and is
 *    ABANDONED with an escalation; the sends are bounded.
 *
 * Every store here is held in memory (no file is ever written).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { keccak256, toHex, type Hex } from "viem";
import { KAMINO_ZCASH_MARKET, rungById } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { PerpsObserveOnlyDispatcher, type PerpsDispatchIntent, type PerpsDispatchRecord, type PerpsDispatchResult, type PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import type { PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { type SolanaDispatchIntent, type SolanaDispatchRecord, type SolanaDispatchResult, type SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig, type SolanaTickReport } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore, StoreWriteError, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, VENUE } from "./perpsFixtures.js";

// ---------------------------------------------------------------- Solana harness (the RT-32 proof's, trimmed)

const ONE_ZEC = 100_000_000n;
const LT = 0.65;
const R = { derisk: rungById("derisk"), emergency: rungById("emergency") };
const P_DERISK = (((R.derisk.hf + R.emergency.hf) / 2) * 3_990) / (10 * LT);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const debtForHf = (c: bigint, px: number, hf: number): bigint => BigInt(Math.floor(((Number(c) / 1e8) * px * LT * 1e6) / hf));
const GOOD_SIG = "5".repeat(88); // base58-shaped: the store's Solana codec accepts it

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

function solanaStore(): KeeperStore<string, string> {
  const s = new KeeperStore<string, string>("/nonexistent/keeper-record-containment.json", { idCodec: BASE58_ID_CODEC });
  const m = s as unknown as Record<string, unknown>;
  m.state = emptyState(BASE58_ID_CODEC);
  m.locked = true;
  m.assertLockOurs = async () => undefined;
  m.assertUntampered = async () => undefined;
  m.persist = async () => undefined;
  return s;
}

class ScriptedSolana implements SolanaDispatcher {
  dispatches = 0;
  confirms = 0;
  intents: SolanaDispatchIntent[] = [];
  constructor(
    private readonly confirmWith: (r: SolanaDispatchRecord) => SolanaDispatchResult,
    private readonly sendWith: (i: SolanaDispatchIntent) => SolanaDispatchResult | Promise<SolanaDispatchResult> = () => ({ status: "SENT", signature: GOOD_SIG }),
  ) {}
  async dispatch(i: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    this.dispatches++;
    this.intents.push(i);
    return this.sendWith(i);
  }
  async confirm(r: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    this.confirms++;
    return this.confirmWith(r);
  }
}

const S_CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 10, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const S_PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

describe("a Solana record whose result the store refuses is contained to that record (RT-20261126-32, the bypass check)", () => {
  it("a single-chain confirm answering a malformed signature: every tick resolves, both accounts are evaluated, the SENT record stays SENT (never re-sent), and a person is told once", async () => {
    const world = new FakeWorld();
    const store = solanaStore();
    const notifier = new RecordingNotifier();
    const escalations: { account: string; reasons: string[] }[] = [];
    const fake = new ScriptedSolana(() => ({ status: "SENT", signature: "0xnot-a-solana-signature" }));
    const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log: new Logger(memorySink().sink, "debug"), config: S_CONFIG, valuationParams: S_PARAMS, simPayer: Keypair.generate().publicKey, notifier, onEscalate: (e) => escalations.push(e) });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    const tick = async (): Promise<SolanaTickReport> => {
      world.slot += 5n;
      world.nowS += 2n;
      return monitor.tick(watchdog.beginTick());
    };
    const a = world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
    const b = world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 3.5));
    await tick();
    world.zecUsd = P_DERISK;
    const t1 = await tick();
    assert.equal(t1.outcomes.find((o) => o.account === a)!.fired, "derisk", "harness: A fired a single-chain rung");
    const key = store.listDispatches({ account: a }).find((d) => d.status === "SENT")!.key;

    for (const n of [2, 3]) {
      const t = await tick(); // resume: confirm answers a signature the store refuses
      assert.equal(t.evaluated, 2, `tick ${n}: both accounts are evaluated`);
      assert.ok(t.outcomes.some((o) => o.account === b), `tick ${n}: the unpaired account is still evaluated`);
      const rec = store.listDispatches({ account: a }).find((d) => d.key === key)!;
      assert.equal(rec.status, "SENT", `tick ${n}: a record that was SENT stays SENT — its transaction may be in flight`);
      assert.equal(rec.txHash, GOOD_SIG, `tick ${n}: the stored signature is kept, never the refused one`);
      assert.match(rec.error ?? "", /could not record the result/);
    }
    assert.equal(fake.dispatches, 1, "never re-sent because a write failed");
    assert.ok(fake.confirms >= 2, "confirmed again on each tick");
    const told = escalations.filter((e) => e.account === a && e.reasons.some((r) => /could not record/.test(r)));
    assert.equal(told.length, 1, "a person is told once, not every tick");
  });
});

describe("a crossing whose Base receipt is not visible yet SAVES normally (RT-20261126-32's guard, pinned on its own)", () => {
  it("the bridge-less SENT the burner answers is recorded as a wait on the same crossing — no containment, no Base hash in txHash, no attempt charged", async () => {
    // The red team's proof also passes with this guard reverted (the per-record catch alone keeps the tick alive);
    // this case fails then: the save would be refused and contained ("could not record") instead of recorded.
    const BASE_HASH = "0x" + "ab".repeat(32);
    const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
    const bridge = { chain: "base" as const, stage: "burn-sent" as const, burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount };
    const world = new FakeWorld();
    const store = solanaStore();
    const escalations: { account: string; reasons: string[] }[] = [];
    const fake = new ScriptedSolana(
      () => ({ status: "SENT", signature: BASE_HASH }), // what mapBurn passes on for a receipt not found yet
      (intent) => {
        intent.onPairRead?.(linked);
        return { status: "SENT", signature: BASE_HASH, bridge };
      },
    );
    const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log: new Logger(memorySink().sink, "debug"), config: S_CONFIG, valuationParams: S_PARAMS, simPayer: Keypair.generate().publicKey, notifier: new RecordingNotifier(), onEscalate: (e) => escalations.push(e) });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    const tick = async (): Promise<SolanaTickReport> => {
      world.slot += 5n;
      world.nowS += 2n;
      return monitor.tick(watchdog.beginTick());
    };
    const a = world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
    await tick();
    world.zecUsd = P_DERISK;
    await tick();
    const before = store.listDispatches({ account: a }).find((d) => d.bridge)!;
    assert.ok(before, "harness: the crossing is stored");
    const t = await tick(); // the resume: the receipt is not visible yet
    assert.equal(t.evaluated, 1);
    const after = store.listDispatches({ account: a }).find((d) => d.key === before.key)!;
    assert.doesNotMatch(after.error ?? "", /could not record/, "saved normally, not contained");
    assert.equal(escalations.filter((e) => e.reasons.some((r) => /could not record/.test(r))).length, 0, "no containment escalation");
    assert.equal(after.txHash, before.txHash, "no Base hash filed as the Solana txHash");
    assert.equal(after.status, "SENT");
    assert.equal(after.bridge?.stage, "burn-sent", "the crossing keeps its stage");
    assert.equal(after.attempts, before.attempts, "a wait is not an attempt");
  });
});

describe("containment never swallows a FATAL store error (a keeper that cannot record what it did must not act)", () => {
  it("Solana: a StoreWriteError while recording a resumed result still stops the tick and reaches onFatal", async () => {
    const world = new FakeWorld();
    const store = solanaStore();
    const fatals: Error[] = [];
    const fake = new ScriptedSolana(() => ({ status: "SENT", signature: GOOD_SIG }));
    const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log: new Logger(memorySink().sink, "debug"), config: S_CONFIG, valuationParams: S_PARAMS, simPayer: Keypair.generate().publicKey, notifier: new RecordingNotifier(), onEscalate: () => undefined, onFatal: (e) => fatals.push(e) });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    const tick = async (): Promise<SolanaTickReport> => {
      world.slot += 5n;
      world.nowS += 2n;
      return monitor.tick(watchdog.beginTick());
    };
    world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
    await tick();
    world.zecUsd = P_DERISK;
    await tick(); // the rung fires and is SENT
    // The next tick resumes it first; its first store write is recordResult's — make the disk fail there.
    const m = store as unknown as { mutate: (fn: unknown) => Promise<unknown> };
    const real = m.mutate.bind(store);
    let armed = true;
    m.mutate = async (fn: unknown) => {
      if (armed) {
        armed = false;
        throw new StoreWriteError("disk full (test)");
      }
      return real(fn);
    };
    await assert.rejects(() => tick(), (e: unknown) => e instanceof StoreWriteError, "a fatal store error still stops the tick");
    assert.equal(fatals.length >= 1, true, "and reaches onFatal");
  });
});

// ---------------------------------------------------------------- perps (the RT-27-10 proof's rig, trimmed)

const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
const A = PERP_ACCOUNT_A.toLowerCase() as Address;
const B = PERP_ACCOUNT_B.toLowerCase() as Address;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "keeper-record-containment.never-written.json");

function perpsStore(): KeeperStore<Address, Hex> {
  const store = new KeeperStore<Address, Hex>(NEVER_WRITTEN);
  const s = store as unknown as Record<string, unknown>;
  s.open = async () => {
    s.state = emptyState();
    s.locked = true;
  };
  s.close = async () => {
    s.locked = false;
  };
  s.persist = async () => undefined;
  s.assertLockOurs = async () => undefined;
  s.assertUntampered = async () => undefined;
  return store;
}

class AlwaysMalformedForA implements PerpsDispatcher {
  sendsToA = 0;
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    if (intent.record.action === "notify") return { status: "NOTIFIED" };
    if (intent.record.account === A) {
      this.sendsToA++;
      return { status: "SENT", txHash: "0xdeadbeef" as Hex };
    }
    return { status: "CONFIRMED", txHash: keccak256(toHex(intent.record.key)) };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

describe("a perps record whose hash is malformed on every send is bounded (RT-20261127-10)", () => {
  it("charged as an attempt each time, so it reaches the cap and is ABANDONED with an escalation; every tick resolves", async () => {
    const evm = new FakeHyperEvm();
    const client = evm.chain.publicClient();
    const store = perpsStore();
    await store.open();
    const fake = new AlwaysMalformedForA();
    const escalations: { account: string; reasons: string[] }[] = [];
    const config: PerpsMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber };
    const valuationParams: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };
    const monitor = new PerpsMonitor({
      reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
      discovery: new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 }),
      store,
      floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
      dispatcher: fake,
      log: new Logger(memorySink().sink, "debug"),
      config,
      valuationParams,
      notifier: new RecordingNotifier(),
      onEscalate: (e) => escalations.push(e),
    });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    evm.scene(PERP_ACCOUNT_B, 10);
    try {
      for (let i = 0; i < 8; i++) {
        evm.advance();
        const t = await monitor.tick(watchdog.beginTick());
        assert.ok(t.outcomes.some((o) => o.account === B), `tick ${i + 1}: the other account is evaluated`);
      }
      const recA = store.listDispatches().filter((d) => d.account === A && d.action !== "notify");
      assert.ok(recA.length >= 1);
      assert.ok(recA.every((d) => d.status !== "PENDING" && d.status !== "SENT"), `no record of A is left in flight: ${recA.map((d) => d.status).join(",")}`);
      assert.ok(recA.some((d) => d.status === "ABANDONED"), "the malformed send reached the attempt cap");
      assert.ok(fake.sendsToA <= (config.maxDispatchAttempts + 1) * recA.length, `the sends are bounded (${fake.sendsToA})`);
      assert.ok(escalations.some((e) => e.account === A), "a person is told");
    } finally {
      await store.close();
    }
  });
});

// ---------------------------------------------------------------- fresh-eyes review of the containment (2026-11-27)

/** Models the real perps dispatcher's replay guard: a nonce sent at tick t settles at tick t + SETTLE. */
const SETTLE = 2;
class NonceDispatcher implements PerpsDispatcher {
  tick = 0;
  next = 0;
  sentAt = new Map<number, number>();
  sends: { tick: number; key: string; rung: string; nonce: number; unsettledOthers: number[] }[] = [];
  unsettled(): number[] {
    return [...this.sentAt.entries()].filter(([, t]) => this.tick - t < SETTLE).map(([n]) => n);
  }
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    const r = intent.record;
    if (r.action === "notify") return { status: "NOTIFIED" };
    if (r.sentNonce !== undefined && this.unsettled().includes(r.sentNonce)) return { status: "FAILED", waiting: true, error: "nonce unsettled" };
    const nonce = this.next++;
    await intent.persistBeforeSend!({ nonce, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
    this.sends.push({ tick: this.tick, key: r.key, rung: r.rung, nonce, unsettledOthers: this.unsettled() });
    this.sentAt.set(nonce, this.tick);
    return { status: "SENT", txHash: "0xdeadbeef" as Hex };
  }
  async confirm(rec: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: rec.txHash! };
  }
  async sendSettled(rec: PerpsDispatchRecord): Promise<boolean> {
    return rec.sentNonce === undefined || !this.unsettled().includes(rec.sentNonce);
  }
}

function perpsMonitor(dispatcher: PerpsDispatcher, escalations: { account: string; reasons: string[] }[], concurrency = 2, opts: { now?: () => Date; waitingEscalateS?: number } = {}) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = perpsStore();
  const config: PerpsMonitorConfig = { concurrency, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber, ...(opts.waitingEscalateS ? { waitingEscalateS: opts.waitingEscalateS } : {}) };
  const monitor = new PerpsMonitor({
    ...(opts.now ? { now: opts.now } : {}),
    reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
    discovery: new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 }),
    store,
    floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
    dispatcher,
    log: new Logger(memorySink().sink, "debug"),
    config,
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    notifier: new RecordingNotifier(),
    onEscalate: (e) => escalations.push(e),
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { evm, store, monitor, config, tick: () => monitor.tick(watchdog.beginTick()) };
}

describe("review: a perps send that is out but unrecordable stays in flight by its nonce", () => {
  it("charged and bounded by the cap, never ABANDONED while its nonce is unsettled, and no more severe rung sends beside an unsettled nonce", async () => {
    const fake = new NonceDispatcher();
    const r = perpsMonitor(fake, [], 1);
    await r.store.open();
    r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    try {
      for (let i = 0; i < 20; i++) {
        fake.tick = i;
        if (i === 8) r.evm.scene(PERP_ACCOUNT_A, 20); // a more severe rung fires while sends are out
        r.evm.advance();
        await r.tick();
        const recs = r.store.listDispatches().filter((d) => d.account === A && d.action !== "notify");
        for (const d of recs) {
          if (d.sentNonce !== undefined && fake.unsettled().includes(d.sentNonce)) assert.notEqual(d.status, "ABANDONED", `tick ${i}: ${d.key} abandoned with its nonce ${d.sentNonce} unsettled`);
        }
      }
      const beside = fake.sends.filter((s) => s.unsettledOthers.length > 0);
      assert.deepEqual(beside, [], `a protect was sent while another nonce was unsettled: ${JSON.stringify(beside)}`);
      assert.ok(fake.sends.length >= 2, "harness: the sends went out");
      // Bounded: every out-send the store refused is charged, so no record is sent more than the cap allows (an
      // uncharged one was re-sent every time its nonce settled — 20 sends in 40 ticks, review of the first fix).
      const perKey = new Map<string, number>();
      for (const x of fake.sends) perKey.set(x.key, (perKey.get(x.key) ?? 0) + 1);
      // The fire path's own first send is caught per account and left PENDING uncharged (RT-20261127-10's proof pins
      // that path); every resumed send after it is charged. So a record goes out at most maxDispatchAttempts + 1 times.
      for (const [k, n] of perKey) assert.ok(n <= r.config.maxDispatchAttempts + 1, `${k} sent ${n} times, over the bound of ${r.config.maxDispatchAttempts + 1}`);
      const recs = r.store.listDispatches().filter((d) => d.account === A && d.action !== "notify");
      assert.ok(recs.some((d) => d.status === "ABANDONED"), "the first record is abandoned once its last nonce settled");
    } finally {
      await r.store.close();
    }
  });
});

describe("review: a perps record that was SENT stays SENT when its confirm cannot be recorded", () => {
  it("confirmed again each tick, never re-dispatched, a person told once", async () => {
    let dispatches = 0;
    let confirms = 0;
    const fake: PerpsDispatcher = {
      async dispatch(intent) {
        if (intent.record.action === "notify") return { status: "NOTIFIED" };
        if (intent.record.account === A) dispatches++;
        return intent.record.account === A ? { status: "SENT", txHash: keccak256(toHex("good")) } : { status: "CONFIRMED", txHash: keccak256(toHex(intent.record.key)) };
      },
      async confirm() {
        confirms++;
        return { status: "SENT", txHash: "0xdeadbeef" as Hex };
      },
    };
    const escalations: { account: string; reasons: string[] }[] = [];
    const r = perpsMonitor(fake, escalations);
    await r.store.open();
    r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    r.evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.evm.scene(PERP_ACCOUNT_B, 10);
    try {
      for (let i = 0; i < 4; i++) {
        r.evm.advance();
        const t = await r.tick();
        assert.ok(t.outcomes.some((o) => o.account === B), `tick ${i + 1}: B is evaluated`);
      }
      const recA = r.store.listDispatches().filter((d) => d.account === A && d.action !== "notify");
      assert.ok(recA.some((d) => d.status === "SENT"), "A's record stays SENT");
      assert.equal(dispatches, 1, "never re-sent because a write failed");
      assert.ok(confirms >= 2, "confirmed again each tick");
      assert.equal(escalations.filter((e) => e.account === A && e.reasons.some((x) => /could not record/.test(x))).length, 1, "told once");
    } finally {
      await r.store.close();
    }
  });
});

describe("review: a Solana bridge burn that is out but unrecordable is never burned again", () => {
  it("the first send's burn cannot be recorded: the record is ABANDONED, never re-dispatched, and a person is told with the burn hash", async () => {
    const BAD_BURN = "0xdead"; // not 32 bytes: the store refuses the bridge, as RT-20261126-32's crossings must never be refused silently
    const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
    const world = new FakeWorld();
    const store = solanaStore();
    const escalations: { account: string; reasons: string[] }[] = [];
    const fake = new ScriptedSolana(
      () => ({ status: "SENT", signature: GOOD_SIG }),
      async (intent) => {
        intent.onPairRead?.(linked);
        if (fake.dispatches > 1) return { status: "REFUSED", reason: "a Base burn is in flight — waiting (the dispatcher's own bridge decision)" };
        await intent.persistBeforeBurn?.({ nonce: 7, closeIds: [1n] }); // as the real burner does before it sends
        return { status: "SENT", signature: BAD_BURN, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BAD_BURN, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount } };
      },
    );
    const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher: fake, log: new Logger(memorySink().sink, "debug"), config: S_CONFIG, valuationParams: S_PARAMS, simPayer: Keypair.generate().publicKey, notifier: new RecordingNotifier(), onEscalate: (e) => escalations.push(e) });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    const tick = async (): Promise<SolanaTickReport> => {
      world.slot += 5n;
      world.nowS += 2n;
      return monitor.tick(watchdog.beginTick());
    };
    const a = world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63));
    await tick();
    world.zecUsd = P_DERISK;
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(fake.dispatches, 1, "the burn is never sent a second time");
    // A deeper rung now fires: it must be told a burn is in flight, so the dispatcher waits out the stall window
    // instead of burning again (an ABANDONED record without its bridge used to be invisible to bridgeInFlightAgeS).
    world.zecUsd = (R.emergency.hf * 0.97 * 3_990) / (10 * LT);
    await tick();
    const later = fake.intents.slice(1);
    assert.ok(later.length >= 1, "harness: the deeper rung fired");
    assert.ok(later.every((i) => i.inFlightAgeS !== null && i.inFlightAgeS !== undefined), `the deeper rung is told the unrecorded burn is in flight: ${JSON.stringify(later.map((i) => i.inFlightAgeS))}`);
    const recs = store.listDispatches({ account: a }).filter((d) => d.action !== "notify");
    assert.ok(recs.some((d) => d.status === "ABANDONED" && /burn 0xdead/.test(d.error ?? "")), `ABANDONED naming the burn: ${JSON.stringify(recs.map((d) => [d.status, d.error]))}`);
    assert.ok(escalations.some((e) => e.account === a && e.reasons.some((x) => /ABANDONED/.test(x) && /0xdead/.test(x))), "a person is told, with the burn hash");
  });
});

describe("review: an unrecordable result is told at the last-resort cadence, not once per process", () => {
  it("Solana and perps: a record charged attempt after attempt is told at attempt 1 and every maxDispatchAttempts", async () => {
    const max = 3;
    // Solana
    {
      const store = solanaStore();
      const escalations: { account: string; reasons: string[] }[] = [];
      const monitor = new SolanaMonitor({ reader: new FakeWorld().reader(), store, ladder: SOLANA_LADDER, dispatcher: new ScriptedSolana(() => ({ status: "SENT", signature: GOOD_SIG })), log: new Logger(memorySink().sink, "debug"), config: { ...S_CONFIG, maxDispatchAttempts: max }, valuationParams: S_PARAMS, simPayer: Keypair.generate().publicKey, notifier: new RecordingNotifier(), onEscalate: (e) => escalations.push(e) });
      const account = Keypair.generate().publicKey.toBase58();
      const now = "2026-11-27T10:00:00.000Z";
      await store.mutate((s) => { const c = (s as unknown as { counters: { episode: number; dispatchSeq: number } }).counters; c.episode = Math.max(c.episode, 1); c.dispatchSeq = Math.max(c.dispatchSeq, 1); s.dispatches.push({ key: `${account}:1:1:emergency`, account, episode: 1, seq: 1, action: "emergency", rung: "emergency", hf: 1.0, status: "FAILED", attempts: 0, createdAt: now, updatedAt: now } as never); });
      const m = monitor as unknown as { containUnrecorded: (r: unknown, res: unknown, e: unknown, l: Logger) => Promise<void> };
      for (let i = 0; i < 2 * max; i++) {
        const rec = store.listDispatches({ account })[0]!;
        await m.containUnrecorded(rec, { status: "FAILED", error: "x" }, new Error("refused"), new Logger(memorySink().sink, "debug"));
      }
      assert.equal(store.listDispatches({ account })[0]!.attempts, 2 * max);
      assert.equal(escalations.length, 3, "told at attempt 1, 3 and 6");
    }
    // perps
    {
      const escalations: { account: string; reasons: string[] }[] = [];
      const r = perpsMonitor(new AlwaysMalformedForA(), escalations);
      await r.store.open();
      try {
        const now = "2026-11-27T10:00:00.000Z";
        await r.store.mutate((s) => { const c = (s as unknown as { counters: { episode: number; dispatchSeq: number } }).counters; c.episode = Math.max(c.episode, 1); c.dispatchSeq = Math.max(c.dispatchSeq, 1); s.dispatches.push({ key: `${A}:1:1:emergency`, account: A, episode: 1, seq: 1, action: "emergency", rung: "emergency", hf: 1.0, status: "FAILED", attempts: 0, createdAt: now, updatedAt: now } as never); });
        const m = r.monitor as unknown as { containUnrecorded: (r: unknown, res: unknown, e: unknown, l: Logger) => Promise<void> };
        for (let i = 0; i < 2 * max; i++) {
          const rec = r.store.listDispatches().find((d) => d.account === A)!;
          await m.containUnrecorded(rec, { status: "FAILED", error: "x" }, new Error("refused"), new Logger(memorySink().sink, "debug"));
        }
        assert.equal(r.store.listDispatches().find((d) => d.account === A)!.attempts, 2 * max);
        assert.equal(escalations.length, 3, "told at attempt 1, 3 and 6");
      } finally {
        await r.store.close();
      }
    }
  });
});

describe("third review: recordResult's own attempt cap never ABANDONS a record whose send may be out", () => {
  it("two charged unrecordable out-sends, then fail-closed replay reads: not abandoned while its nonce is unsettled, and no deeper rung sends beside it", async () => {
    const SETTLE_SLOW = 4;
    class Flaky implements PerpsDispatcher {
      tick = 0;
      next = 0;
      rpcDown = new Set<number>([5, 6]);
      sentAt = new Map<number, number>();
      sends: { tick: number; key: string; rung: string; nonce: number; unsettledOthers: number[] }[] = [];
      unsettled(): number[] {
        return [...this.sentAt.entries()].filter(([, t]) => this.tick - t < SETTLE_SLOW).map(([n]) => n);
      }
      async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
        const r = intent.record;
        if (r.action === "notify") return { status: "NOTIFIED" };
        if (r.sentNonce !== undefined && this.rpcDown.has(this.tick)) return { status: "FAILED", waiting: false, error: `a send may already be out under nonce ${r.sentNonce} and its fate cannot be read (fail closed)` };
        if (r.sentNonce !== undefined && this.unsettled().includes(r.sentNonce)) return { status: "FAILED", waiting: true, error: "nonce unsettled" };
        const nonce = this.next++;
        await intent.persistBeforeSend!({ nonce, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
        this.sends.push({ tick: this.tick, key: r.key, rung: r.rung, nonce, unsettledOthers: this.unsettled() });
        this.sentAt.set(nonce, this.tick);
        return { status: "SENT", txHash: "0xdeadbeef" as Hex };
      }
      async confirm(rec: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
        return { status: "CONFIRMED", txHash: rec.txHash! };
      }
      async sendSettled(rec: PerpsDispatchRecord): Promise<boolean> {
        if (this.rpcDown.has(this.tick)) return false;
        return rec.sentNonce === undefined || !this.unsettled().includes(rec.sentNonce);
      }
    }
    const fake = new Flaky();
    const escalations: { account: string; reasons: string[] }[] = [];
    const r = perpsMonitor(fake, escalations, 1);
    await r.store.open();
    r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const violations: string[] = [];
    try {
      for (let i = 0; i < 14; i++) {
        fake.tick = i;
        if (i === 7) r.evm.scene(PERP_ACCOUNT_A, 20);
        r.evm.advance();
        await r.tick();
        for (const d of r.store.listDispatches().filter((x) => x.account === A && x.action !== "notify")) {
          if (d.status === "ABANDONED" && d.sentNonce !== undefined && fake.unsettled().includes(d.sentNonce)) violations.push(`tick ${i}: ${d.key} abandoned with nonce ${d.sentNonce} unsettled`);
        }
      }
      const beside = fake.sends.filter((s) => s.unsettledOthers.length > 0);
      assert.deepEqual({ violations: [...new Set(violations)], beside }, { violations: [], beside: [] });
      // …and it is not held for ever: once its last nonce settles the record IS abandoned, and a person is told.
      const repay = r.store.listDispatches().find((d) => d.account === A && d.rung === "repay")!;
      assert.equal(repay.status, "ABANDONED", "abandoned once its nonce settled");
      assert.ok(escalations.some((e) => e.account === A && e.reasons.some((x) => /abandoned|attempt cap/.test(x))), "a person is told");
      const perKey = new Map<string, number>();
      for (const x of fake.sends) perKey.set(x.key, (perKey.get(x.key) ?? 0) + 1);
      for (const [k, n] of perKey) assert.ok(n <= r.config.maxDispatchAttempts + 1, `${k} sent ${n} times, over the bound`);
    } finally {
      await r.store.close();
    }
  });
});

describe("review: observe-only never judges a keeper's send settled", () => {
  it("PerpsObserveOnlyDispatcher.sendSettled: true only with no nonce on the record", async () => {
    const d = new PerpsObserveOnlyDispatcher(new Logger(memorySink().sink, "debug"));
    const now = "2026-11-27T10:00:00.000Z";
    const rec = { key: `${A}:1:1:repay`, account: A, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.1, status: "FAILED", attempts: 3, createdAt: now, updatedAt: now } as PerpsDispatchRecord;
    assert.equal(await d.sendSettled(rec), true);
    assert.equal(await d.sendSettled({ ...rec, sentNonce: 4 }), false, "a keeper's send it cannot read is never called settled");
  });
});

describe("follow-ups to the RT-20261127-10 cap (2026-11-27)", () => {
  it("a nonce left from an earlier attempt that has SETTLED does not hold the record at the cap: it is abandoned in the tick it reaches the cap", async () => {
    let sends = 0;
    const fake: PerpsDispatcher = {
      async dispatch(intent) {
        if (intent.record.action === "notify") return { status: "NOTIFIED" };
        if (intent.record.account !== A) return { status: "CONFIRMED", txHash: keccak256(toHex(intent.record.key)) };
        if (sends++ === 0) {
          await intent.persistBeforeSend!({ nonce: 0, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
          return { status: "SENT", txHash: keccak256(toHex("first")) };
        }
        return { status: "FAILED", error: "simulation refused (before any send)" };
      },
      async confirm() {
        return { status: "FAILED", error: "dropped: the receipt never came and the nonce moved on" };
      },
      async sendSettled() {
        return true; // nonce 0 settled long ago
      },
    };
    const escalations: { account: string; reasons: string[] }[] = [];
    const r = perpsMonitor(fake, escalations, 1);
    await r.store.open();
    r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    try {
      let reachedCap = false;
      for (let i = 0; i < 10; i++) {
        r.evm.advance();
        await r.tick();
        const rec = r.store.listDispatches().find((d) => d.account === A && d.rung === "repay");
        if (rec && rec.attempts >= r.config.maxDispatchAttempts) {
          reachedCap = true;
          assert.equal(rec.status, "ABANDONED", `tick ${i + 1}: at the cap with a settled nonce it is abandoned in the same tick, not held (${rec.status}, ${rec.error})`);
          break;
        }
      }
      assert.ok(reachedCap, "harness: the record reached the cap");
    } finally {
      await r.store.close();
    }
  });

  it("a record held at the cap while its nonce never settles is re-told every waitingEscalateS, not once per process", async () => {
    let clock = Date.parse("2026-11-27T10:00:00.000Z");
    let first = true;
    const fake: PerpsDispatcher = {
      async dispatch(intent) {
        if (intent.record.action === "notify") return { status: "NOTIFIED" };
        if (intent.record.account !== A) return { status: "CONFIRMED", txHash: keccak256(toHex(intent.record.key)) };
        if (first) {
          first = false;
          await intent.persistBeforeSend!({ nonce: 0, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
          return { status: "SENT", txHash: "0xdeadbeef" as Hex };
        }
        return { status: "FAILED", waiting: false, error: "a send may already be out under nonce 0 and its fate cannot be read (fail closed)" };
      },
      async confirm(rec) {
        return { status: "CONFIRMED", txHash: rec.txHash! };
      },
      async sendSettled() {
        return false; // stuck pending
      },
    };
    const escalations: { account: string; reasons: string[] }[] = [];
    const r = perpsMonitor(fake, escalations, 1, { now: () => new Date(clock), waitingEscalateS: 600 });
    await r.store.open();
    r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    try {
      for (let i = 0; i < 12; i++) {
        clock += 400_000; // 400 s a tick
        r.evm.advance();
        await r.tick();
      }
      const rec = r.store.listDispatches().find((d) => d.account === A && d.rung === "repay")!;
      assert.notEqual(rec.status, "ABANDONED", "never abandoned while its nonce is unsettled");
      const capTells = escalations.filter((e) => e.account === A && e.reasons.some((x) => /reached its attempt cap with a send still out/.test(x)));
      assert.ok(capTells.length >= 2, `re-told on the waitingEscalateS cadence (${capTells.length} tells)`);
    } finally {
      await r.store.close();
    }
  });
});

describe("review of dc8c5f5: the inline cap check never abandons a record whose own cap attempt just broadcast", () => {
  it("the cap attempt persists a nonce and its broadcast times out: held until that nonce settles, and no deeper rung sends beside it", async () => {
    const SETTLE_T = 3;
    class TimedOutBroadcast implements PerpsDispatcher {
      tick = 0;
      next = 0;
      first?: string;
      calls = new Map<string, number>();
      sentAt = new Map<number, number>();
      sends: { tick: number; key: string; nonce: number; unsettledOthers: number[] }[] = [];
      unsettled(): number[] {
        return [...this.sentAt.entries()].filter(([, t]) => this.tick - t < SETTLE_T).map(([n]) => n);
      }
      async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
        const r = intent.record;
        if (r.action === "notify") return { status: "NOTIFIED" };
        this.first ??= r.key;
        const c = (this.calls.get(r.key) ?? 0) + 1;
        this.calls.set(r.key, c);
        if (r.sentNonce !== undefined && this.unsettled().includes(r.sentNonce)) return { status: "FAILED", waiting: true, error: "nonce unsettled" };
        if (r.key === this.first && c < 3) return { status: "FAILED", error: "simulation failed: rpc" };
        const nonce = this.next++;
        await intent.persistBeforeSend!({ nonce, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
        this.sends.push({ tick: this.tick, key: r.key, nonce, unsettledOthers: this.unsettled() });
        this.sentAt.set(nonce, this.tick);
        if (r.key === this.first) return { status: "FAILED", error: "send failed: DeadlineError: writeContract execAsKeeper: no answer within 15000ms" };
        return { status: "SENT", txHash: keccak256(toHex(`s${nonce}`)) };
      }
      async confirm(rec: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
        // as the real confirm: CONFIRMED only once the receipt is in and the CoreWriter delay has passed
        if (rec.sentNonce !== undefined && this.unsettled().includes(rec.sentNonce)) return { status: "SENT", txHash: rec.txHash! };
        return { status: "CONFIRMED", txHash: rec.txHash! };
      }
      async sendSettled(rec: PerpsDispatchRecord): Promise<boolean> {
        const n = rec.sentNonce;
        if (n === undefined) return true;
        if (this.sentAt.get(n) === this.tick) return true; // the tick of the timed-out broadcast: the node does not show it yet
        return !this.unsettled().includes(n);
      }
    }
    const fake = new TimedOutBroadcast();
    const r = perpsMonitor(fake, [], 1);
    await r.store.open();
    r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    try {
      for (let i = 0; i < 8; i++) {
        fake.tick = i;
        if (i === 3) r.evm.scene(PERP_ACCOUNT_A, 20);
        r.evm.advance();
        await r.tick();
      }
      const beside = fake.sends.filter((s) => s.unsettledOthers.length > 0);
      assert.deepEqual(beside, [], "a second protect was sent while the first nonce was unsettled");
    } finally {
      await r.store.close();
    }
  });
});

describe("the inline cap check: a replay pinned to the SAME nonce is a send too", () => {
  it("each attempt re-sends under nonce 0 (never reached the node), the cap attempt's broadcast times out: held, and no deeper rung sends beside it", async () => {
    const SETTLE_P = 3;
    class Pinned implements PerpsDispatcher {
      tick = 0;
      next = 1; // nonce 0 is the pinned one
      first?: string;
      calls = new Map<string, number>();
      sentAt = new Map<number, number>();
      sends: { tick: number; key: string; nonce: number; unsettledOthers: number[] }[] = [];
      unsettled(): number[] {
        return [...this.sentAt.entries()].filter(([, t]) => this.tick - t < SETTLE_P).map(([n]) => n);
      }
      async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
        const r = intent.record;
        if (r.action === "notify") return { status: "NOTIFIED" };
        this.first ??= r.key;
        if (r.sentNonce !== undefined && this.unsettled().includes(r.sentNonce)) return { status: "FAILED", waiting: true, error: "nonce unsettled" };
        if (r.key === this.first) {
          const c = (this.calls.get(r.key) ?? 0) + 1;
          this.calls.set(r.key, c);
          await intent.persistBeforeSend!({ nonce: 0, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
          if (c >= 3) {
            // the cap attempt's broadcast does reach the node, but times out answering; it lands next tick
            this.sends.push({ tick: this.tick, key: r.key, nonce: 0, unsettledOthers: this.unsettled() });
            this.sentAt.set(0, this.tick);
          }
          return { status: "FAILED", error: "send failed: DeadlineError: writeContract execAsKeeper: no answer within 15000ms" };
        }
        const nonce = this.next++;
        await intent.persistBeforeSend!({ nonce, perp: { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" }, plan: {} } as never);
        this.sends.push({ tick: this.tick, key: r.key, nonce, unsettledOthers: this.unsettled() });
        this.sentAt.set(nonce, this.tick);
        return { status: "SENT", txHash: keccak256(toHex(`p${nonce}`)) };
      }
      async confirm(rec: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
        if (rec.sentNonce !== undefined && this.unsettled().includes(rec.sentNonce)) return { status: "SENT", txHash: rec.txHash! };
        return { status: "CONFIRMED", txHash: rec.txHash! };
      }
      async sendSettled(rec: PerpsDispatchRecord): Promise<boolean> {
        const n = rec.sentNonce;
        if (n === undefined || !this.sentAt.has(n)) return true; // never reached the node
        if (this.sentAt.get(n) === this.tick) return true; // the tick of the timed-out broadcast: not visible yet
        return !this.unsettled().includes(n);
      }
    }
    const fake = new Pinned();
    const r = perpsMonitor(fake, [], 1);
    await r.store.open();
    r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    try {
      for (let i = 0; i < 8; i++) {
        fake.tick = i;
        if (i === 3) r.evm.scene(PERP_ACCOUNT_A, 20);
        r.evm.advance();
        await r.tick();
      }
      assert.ok(fake.sends.some((x) => x.nonce === 0), "harness: the pinned send went out");
      const beside = fake.sends.filter((x) => x.unsettledOthers.length > 0);
      assert.deepEqual(beside, [], "a second protect was sent while the pinned nonce was unsettled");
    } finally {
      await r.store.close();
    }
  });
});
