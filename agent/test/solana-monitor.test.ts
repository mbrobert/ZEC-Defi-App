/**
 * The Solana monitor against a fake Kamino world (no RPC): discovery, the shared ladder on Kamino-shaped
 * snapshots, fail-closed UNKNOWN streaks, and the store's idempotency record around every dispatch. The twin of
 * healthMonitor.test.ts. The dispatcher here is a scripted fake — the real one signs and sends on localnet in
 * solana/tests/keeper.spec.ts.
 */
import { describe, it, before, after } from "node:test";
import { OBSERVE_ONLY_LEFT_FOR_KEEPER, OBSERVE_ONLY_SENT_NOTE } from "../src/dispatch/observeOnly.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET, LOAN_DUST_UNITS, rungById } from "@zyo/shared";
import type { PersistSentVersions } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { MultiNotifier, type Delivery, type KeeperEvent, type Notifier } from "../src/notify/notifier.js";
import { SolanaObserveOnlyDispatcher, type SolanaDispatchIntent, type SolanaDispatchRecord, type SolanaDispatchResult, type SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-solana-monitor-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const freshPath = () => join(dir, `m${++n}.json`);

const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const R = { warn: rungById("warn"), repay: rungById("repay"), derisk: rungById("derisk"), emergency: rungById("emergency") };
/** Midway between two adjacent rungs' thresholds: inside the milder rung's band, above the more severe one. */
const between = (mild: typeof R.warn, severe: typeof R.warn) => (mild.hf + severe.hf) / 2;
/** The price that puts the fixture (10 ZEC, 3,990 USDC of debt) at `hf`. */
const priceAt = (hf: number) => (hf * 3_990) / (10 * LT);
/** Inside the repay band of the floor's ladder: under repay (1.16), above de-risk (1.09) → HF 1.125, ≈ $690.58 (−31 %). */
const P_REPAY = priceAt(between(R.repay, R.derisk));
/** After a repay: above repay's disarm level (1.18) but under warn's (1.25) → HF 1.215. */
const HF_REPAY_CLEARED = (R.repay.disarmHf + R.warn.disarmHf) / 2;
/** USD → Kamino scaled fraction (2^60). */
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
/** The debt (USDC base units) that puts a position at `hf` — the same arithmetic the valuation recomputes. */
const debtForHf = (collateralZec: bigint, zecUsd: number, hf: number): bigint => BigInt(Math.floor(((Number(collateralZec) / 1e8) * zecUsd * LT * 1e6) / hf));
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A distinct, well-formed base58 signature per call. */
const SIG = (i: number) => B58[i % 58].repeat(88);

interface Position {
  view: UserAccountView;
  collateralZec: bigint;
  debtUsdc: bigint;
  idleUsdc: bigint;
  idleZec: bigint;
}

/** A market of one reserve pair whose refreshed numbers follow the Scope price, like klend's after refresh. */
class FakeWorld {
  slot = 447_000_000n;
  nowS = 1_789_000_000n;
  zecUsd = 1000;
  /** The reserves' farms (RT-20261124-27): default = none, as on mainnet today. */
  farmCollateral = PublicKey.default;
  farmDebt = PublicKey.default;
  /** The reserves' klend status (RT-20261126-38): 0 Active, 1 Obsolete, 2 Hidden. */
  zecStatus = 0;
  usdcStatus = 0;
  /** Age of the Scope stamp at read time (S3 refuses > 180 s). */
  scopeAgeS = 0;
  readFailures = new Set<string>();
  /** RT-20261126-39: Kamino's deleveraging inputs — the obligation's mark, the USDC debt's maturity. 0 = none. */
  deleverageMarkedAtS = 0n;
  debtMaturityTimestamp = 0n;
  /** Triage of RT-20261126-39: the USDC reserve's debt term (0 = open term) and the borrow's last-borrowed time (0 = untracked). */
  debtTermSeconds = 0n;
  usdcLastBorrowedAtS = 0n;
  positions = new Map<string, Position>();

  add(collateralZec: bigint, debtUsdc: bigint, idleUsdc = 0n): string {
    const account = Keypair.generate().publicKey;
    const view: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: Keypair.generate().publicKey, createdSlot: this.slot, entryHfBps: 0n, baseAccount: new Uint8Array(32) };
    this.positions.set(account.toBase58(), { view, collateralZec, debtUsdc, idleUsdc, idleZec: 0n });
    return account.toBase58();
  }
  advance(): void {
    this.slot += 5n;
    this.nowS += 2n;
  }
  hf(id: string): number {
    const p = this.positions.get(id)!;
    return ((Number(p.collateralZec) / 1e8) * this.zecUsd * LT) / (Number(p.debtUsdc) / 1e6);
  }
  private reserve(zec: boolean): ReserveView {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return {
      slot: this.slot,
      stale: false,
      priceStatus: 63,
      status: zec ? this.zecStatus : this.usdcStatus,
      debtMaturityTimestamp: zec ? 0n : this.debtMaturityTimestamp,
      debtTermSeconds: zec ? 0n : this.debtTermSeconds,
      loanToValuePct: 40,
      liquidationThresholdPct: 65,
      borrowFactorPct: 100n,
      liquidityMint: zec ? PK.zecMint : PK.usdcMint,
      liquidityAvailable: supply,
      liquidityBorrowedSf: 0n,
      marketPriceSf: usdSf(zec ? this.zecUsd : 1),
      mintDecimals: zec ? 8 : 6,
      collateralTotalSupply: supply, // 1:1 cToken exchange rate
      maxAgePriceSeconds: 180n,
      scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices),
      scopePriceChain0: zec ? 430 : 13,
      scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535],
      pythPrice: NULL_ORACLE,
      switchboardPrice: NULL_ORACLE,
      switchboardTwap: NULL_ORACLE,
      farmCollateral: zec ? this.farmCollateral : PublicKey.default,
      farmDebt: zec ? PublicKey.default : this.farmDebt,
    };
  }
  snapshot(id: string): SolanaSnapshot {
    const p = this.positions.get(id);
    if (!p) throw new Error(`no such account ${id}`);
    if (this.readFailures.has(id)) throw new Error("rpc: simulateTransaction timed out");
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
      deleverageMarkedAtS: this.deleverageMarkedAtS,
      deleverageTargetLtvPct: this.deleverageMarkedAtS > 0n ? 30 : 0,
      usdcLastBorrowedAtS: this.usdcLastBorrowedAtS,
    };
    const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: this.slot, unixTimestamp: this.nowS - BigInt(this.scopeAgeS), priceUsd });
    return { slot: this.slot, nowS: this.nowS, obligation, zecReserve: this.reserve(true), usdcReserve: this.reserve(false), scopeZec: scope(430, this.zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: p.idleUsdc, accountZec: p.idleZec };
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

/** Recording dispatcher whose behaviour is scripted per call; it also snapshots the store ON DISK at dispatch time. */
class FakeDispatcher implements SolanaDispatcher {
  mode: "keeper" | "observe-only" | undefined = undefined;
  calls: { intent: SolanaDispatchIntent; storeOnDisk: { dispatches: { key: string; status: string }[] } }[] = [];
  confirms: SolanaDispatchRecord[] = [];
  script: ((intent: SolanaDispatchIntent) => Promise<SolanaDispatchResult> | SolanaDispatchResult)[] = [];
  default: (intent: SolanaDispatchIntent) => SolanaDispatchResult = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", signature: SIG(this.calls.length - 1) });
  constructor(private readonly storePath: string) {}
  async dispatch(intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    const storeOnDisk = JSON.parse(await readFile(this.storePath, "utf8"));
    this.calls.push({ intent, storeOnDisk });
    const fn = this.script.shift();
    return fn ? fn(intent) : this.default(intent);
  }
  /** Scripted answers for `confirm`, in order; empty = CONFIRMED with the record's signature. */
  confirmScript: ((record: SolanaDispatchRecord, opts?: { persistBaseVersions?: PersistSentVersions }) => Promise<SolanaDispatchResult> | SolanaDispatchResult)[] = [];
  async confirm(record: SolanaDispatchRecord, _signal?: AbortSignal, opts?: { persistBaseVersions?: PersistSentVersions }): Promise<SolanaDispatchResult> {
    this.confirms.push(record);
    const fn = this.confirmScript.shift();
    if (fn) return fn(record, opts);
    return { status: "CONFIRMED", signature: record.txHash! };
  }
}

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  failures = 0;
  personReached = false;
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return this.personReached;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: this.personReached };
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

async function rig(makeDispatcher?: (path: string, log: Logger, notifier: RecordingNotifier) => SolanaDispatcher, configOver: Partial<SolanaMonitorConfig> = {}, opts: { now?: () => Date } = {}) {
  const world = new FakeWorld();
  const path = freshPath();
  const store = new KeeperStore<string, string>(path, { idCodec: BASE58_ID_CODEC });
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "test" });
  const notifier = new RecordingNotifier();
  const fake = new FakeDispatcher(path);
  const dispatcher: SolanaDispatcher = makeDispatcher ? makeDispatcher(path, log, notifier) : fake;
  const escalations: { account: string; reasons: string[]; streak: number }[] = [];
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher, log, config: { ...CONFIG, ...configOver }, valuationParams: PARAMS, simPayer: Keypair.generate().publicKey, notifier, onEscalate: (e) => escalations.push(e), ...(opts.now ? { now: opts.now } : {}) });
  const tick = async () => {
    world.advance();
    return monitor.tick(watchdog.beginTick());
  };
  return { world, path, store, fake, dispatcher, sink, notifier, escalations, monitor, watchdog, tick, close: () => store.close() };
}

describe("Solana monitor: discovery and a healthy position", () => {
  it("registers every Account the program owns (owner from the account bytes) and records the HF Kamino reports; nothing fires", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC); // Kamino's 40 % cap at $1,000 → HF 1.629
    const first = await r.tick();
    assert.equal(first.discovered, 1);
    assert.equal(first.evaluated, 1);
    assert.equal(first.outcomes[0].valuation, "OK");
    assert.ok(Math.abs(first.outcomes[0].hf! - 1.6291) < 0.001, `hf ${first.outcomes[0].hf}`);
    assert.equal(first.outcomes[0].fired, null);
    const acct = r.store.getAccount(id)!;
    assert.equal(acct.owner, r.world.positions.get(id)!.view.owner.toBase58());
    assert.equal(acct.lastValuation, "OK");
    assert.deepEqual(acct.ladder.fired, []);
    assert.equal(acct.episode, null);
    assert.equal(r.fake.calls.length, 0);
    const second = await r.tick();
    assert.equal(second.discovered, 0, "already registered");
    assert.equal(r.store.listAccounts().length, 1);
    assert.equal(JSON.parse(await readFile(r.path, "utf8")).idCodec, "base58");
    await r.close();
  });

  it("no debt, and debt at or under LOAN_DUST_UNITS, is NO_DEBT — not a rung, not an HF", async () => {
    const r = await rig();
    r.world.add(10n * ONE_ZEC, 0n);
    r.world.add(10n * ONE_ZEC, BigInt(LOAN_DUST_UNITS));
    const rep = await r.tick();
    assert.deepEqual(rep.outcomes.map((o) => o.valuation).sort(), ["NO_DEBT", "NO_DEBT"]);
    assert.ok(rep.outcomes.every((o) => o.hf === null && o.fired === null));
    assert.equal(r.fake.calls.length, 0);
    await r.close();
  });
});

describe("Solana monitor: Kamino farms (RT-20261124-27)", () => {
  it("a farm switched on for the ZCASH reserves is announced once, by name; a later change is announced again; a quiet tick says nothing", async () => {
    const r = await rig();
    r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    const farmNotes = () => r.notifier.events.filter((e) => e.kind === "notify" && (e.reasons ?? []).some((x) => /Kamino switched a farm on/.test(x)));
    assert.equal(farmNotes().length, 0, "no farm, nothing said");
    const debtFarm = Keypair.generate().publicKey;
    r.world.farmDebt = debtFarm;
    await r.tick();
    assert.equal(farmNotes().length, 1, "the debt farm is announced");
    assert.match(farmNotes()[0]!.reasons!.join(" "), new RegExp(debtFarm.toBase58()));
    await r.tick();
    assert.equal(farmNotes().length, 1, "once per change, not every tick");
    r.world.farmCollateral = Keypair.generate().publicKey;
    await r.tick();
    assert.equal(farmNotes().length, 2, "a second farm is a change");
    await r.close();
  });
});

describe("Solana monitor: an account discovery did not list (RT-20261127-9)", () => {
  it("is read by its own address: missing on chain stays 'not found', a failed read says so, a found one is valued", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    const reader = r.world.reader() as unknown as Record<string, unknown>;
    // Discovery stops listing it (a partial or failed scan); the store still holds it.
    const monitor = r.monitor as unknown as { d: { reader: Record<string, unknown> }; views: Map<string, unknown> };
    monitor.d.reader = { ...reader, discover: async () => [], readAccount: async () => null };
    monitor.views.clear();
    const gone = await r.tick();
    assert.equal(gone.outcomes[0]!.valuation, "UNKNOWN");
    assert.deepEqual(r.store.getAccount(id)!.lastReasons, ["account not found on chain this tick"]);
    monitor.d.reader = { ...reader, discover: async () => [], readAccount: async () => { throw new Error("rpc: getAccountInfo timed out"); } };
    await r.tick();
    assert.match(r.store.getAccount(id)!.lastReasons!.join(" "), /could not be read by its address.*getAccountInfo timed out/);
    monitor.d.reader = { ...reader, discover: async () => { throw new Error("rpc: getProgramAccounts refused"); }, readAccount: async () => r.world.positions.get(id)!.view };
    const back = await r.tick();
    assert.equal(back.outcomes[0]!.valuation, "OK", "valued from its own reads while the scan fails");
    await r.close();
  });
});

describe("Solana monitor: Kamino's deleveraging (RT-20261126-39)", () => {
  it("an obligation Kamino marked for auto-deleveraging, and USDC debt near or past maturity, are told to the owner once each — while HF is healthy and the ladder is quiet", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC); // HF 1.63: nothing fires
    await r.tick();
    const told = () => r.escalations.filter((e) => e.account === id && e.reasons.some((x) => /whatever (its|the) health factor/.test(x)));
    assert.equal(told().length, 0, "nothing marked: nothing said");
    r.world.deleverageMarkedAtS = r.world.nowS;
    const rep = await r.tick();
    assert.equal(rep.outcomes[0]!.valuation, "OK");
    assert.equal(rep.outcomes[0]!.fired, null, "the ladder is unchanged");
    assert.equal(told().length, 1);
    assert.match(told()[0]!.reasons.join(" "), /auto-deleveraging.*target LTV 30 %/);
    await r.tick();
    assert.equal(told().length, 1, "once per state, not every tick");
    r.world.debtMaturityTimestamp = r.world.nowS + 3_600n * 10n;
    await r.tick();
    assert.equal(told().length, 2);
    assert.match(told()[1]!.reasons.join(" "), /matures at .* in 10\.0 h|matures at .* in 9\.9 h/);
    r.world.debtMaturityTimestamp = r.world.nowS - 1n;
    await r.tick();
    assert.equal(told().length, 3, "past maturity is a new state");
    assert.match(told()[2]!.reasons.join(" "), /reached its maturity/);
    assert.ok(r.notifier.events.some((e) => e.kind === "escalation" && e.severity === "critical" && e.owner === r.store.getAccount(id)!.owner));
    await r.close();
  });

  it("triage: a USDC borrow near or past the end of its reserve's debt term (last borrowed + debtTermSeconds) is told once per state; an open term or an untracked borrow is not", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC); // HF 1.63: nothing fires
    await r.tick();
    const told = () => r.escalations.filter((e) => e.account === id && e.reasons.some((x) => /debt term/.test(x)));
    r.world.usdcLastBorrowedAtS = r.world.nowS - 1_000n;
    await r.tick();
    assert.equal(told().length, 0, "an open-term reserve (debtTermSeconds 0): nothing said");
    r.world.debtTermSeconds = 1_000n + 3_600n * 10n; // ends in 10 h
    r.world.usdcLastBorrowedAtS = 0n;
    await r.tick();
    assert.equal(told().length, 0, "an untracked borrow (last borrowed 0), which klend ignores: nothing said");
    r.world.usdcLastBorrowedAtS = r.world.nowS - 1_000n;
    const rep = await r.tick();
    assert.equal(rep.outcomes[0]!.fired, null, "the ladder is unchanged");
    assert.equal(told().length, 1);
    assert.match(told()[0]!.reasons.join(" "), /debt term ends at .* in (10\.0|9\.9) h/);
    await r.tick();
    assert.equal(told().length, 1, "once per state");
    r.world.usdcLastBorrowedAtS = r.world.nowS - r.world.debtTermSeconds - 1n;
    await r.tick();
    assert.equal(told().length, 2, "past the term is a new state");
    assert.match(told()[1]!.reasons.join(" "), /debt term ended at .*whatever the health factor/);
    await r.close();
  });
});

describe("Solana monitor: Kamino reserve status (RT-20261126-38)", () => {
  it("an Obsolete or Hidden reserve keeps the account valued and its rung firing; the change is announced once, by name; a status klend does not define is UNKNOWN", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    const notes = () => r.notifier.events.filter((e) => e.kind === "notify" && (e.reasons ?? []).some((x) => /ZCASH market's reserves to/.test(x)));
    assert.equal(notes().length, 0, "both Active: nothing said");
    r.world.usdcStatus = 1;
    r.world.zecUsd = P_REPAY;
    const rep = await r.tick();
    assert.equal(rep.outcomes[0].valuation, "OK");
    assert.equal(rep.outcomes[0].fired, "repay", "a wind-down does not switch the keeper off");
    assert.equal(notes().length, 1);
    assert.match(notes()[0]!.reasons!.join(" "), /USDC Obsolete/);
    assert.match(notes()[0]!.reasons!.join(" "), /cannot sell ZEC/, "the sale klend refuses is named");
    await r.tick();
    assert.equal(notes().length, 1, "once per change");
    r.world.usdcStatus = 0;
    r.world.zecStatus = 2;
    await r.tick();
    assert.equal(notes().length, 2, "Hidden is a change, said");
    assert.doesNotMatch(notes()[1]!.reasons!.join(" "), /cannot sell ZEC/);
    r.world.zecStatus = 7;
    const odd = await r.tick();
    assert.equal(odd.outcomes[0].valuation, "UNKNOWN", "a byte klend has no status for is still refused");
    void id;
    await r.close();
  });
});

describe("Solana monitor: the ladder", () => {
  it("price into the repay band (HF 1.125, −31 %) crosses warn and repay: the most severe rung fires once, its record is on disk as PENDING before the dispatcher runs, then CONFIRMED with the signature; re-arms at the disarm level; the episode ends when the account is healthy again", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    const hfNow = between(R.repay, R.derisk);
    assert.ok(Math.abs(r.world.hf(id) - hfNow) < 0.001);
    assert.ok(r.world.hf(id) < R.repay.hf && r.world.hf(id) > R.derisk.hf);
    const rep = await r.tick();
    assert.equal(rep.outcomes[0].fired, "repay");
    assert.equal(r.fake.calls.length, 1);
    const call = r.fake.calls[0];
    assert.equal(call.intent.record.rung, "repay");
    assert.equal(call.intent.record.action, "repay");
    assert.ok(Math.abs(call.intent.record.hf - hfNow) < 0.001);
    // idempotency: the record existed on disk, PENDING, before the dispatcher was invoked
    const onDisk = call.storeOnDisk.dispatches.find((d) => d.key === call.intent.record.key);
    assert.ok(onDisk, "dispatch record persisted before dispatch");
    assert.equal(onDisk!.status, "PENDING");
    const rec = r.store.listDispatches()[0];
    assert.equal(rec.status, "CONFIRMED");
    assert.equal(rec.txHash, SIG(0));
    assert.equal(rec.attempts, 1);
    assert.equal(rec.episode, 1);
    const acct = r.store.getAccount(id)!;
    assert.deepEqual([...acct.ladder.fired].sort(), ["repay", "warn"], "the rungs crossed on the way down are marked fired so warn does not fire late");
    assert.equal(acct.episode, 1);
    const kinds = r.notifier.events.map((e) => e.kind);
    assert.ok(kinds.includes("rung-fired") && kinds.includes("dispatch"));
    assert.ok(r.notifier.events.every((e) => e.detail?.chain === "solana"));

    // The repay took effect: HF 1.215 clears repay's disarm level (1.18) but not warn's (1.25).
    r.world.positions.get(id)!.debtUsdc = debtForHf(10n * ONE_ZEC, P_REPAY, HF_REPAY_CLEARED);
    const after = await r.tick();
    assert.equal(after.outcomes[0].fired, null);
    assert.equal(r.fake.calls.length, 1, "nothing new dispatched");
    assert.deepEqual(r.store.getAccount(id)!.ladder.fired, ["warn"]);
    assert.equal(r.store.getAccount(id)!.episode, 1, "episode continues while a rung is fired");

    // Fully healthy again → warn re-arms, the episode ends.
    r.world.zecUsd = 1000;
    assert.ok(r.world.hf(id) >= R.warn.disarmHf);
    await r.tick();
    assert.deepEqual(r.store.getAccount(id)!.ladder.fired, []);
    assert.equal(r.store.getAccount(id)!.episode, null);
    // and a second fall starts a NEW episode with a new key
    r.world.zecUsd = P_REPAY;
    r.world.positions.get(id)!.debtUsdc = 3_990n * ONE_USDC;
    await r.tick();
    assert.equal(r.fake.calls.length, 2);
    assert.equal(r.fake.calls[1].intent.record.episode, 2);
    assert.notEqual(r.fake.calls[1].intent.record.key, r.fake.calls[0].intent.record.key);
    await r.close();
  });

  it("an aborted tick returns aborted:true and writes no dispatch record", async () => {
    const r = await rig();
    r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    const h = r.watchdog.beginTick();
    const ac = new AbortController();
    ac.abort(new Error("shutdown: SIGTERM"));
    const rep = await r.monitor.tick({ signal: ac.signal, bump: h.bump, end: h.end });
    assert.equal(rep.aborted, true);
    assert.equal(r.fake.calls.length, 0);
    assert.equal(r.store.listDispatches().length, 0);
    await r.close();
  });
});

describe("Solana monitor: fail closed", () => {
  it("UNKNOWN (a stale Scope price, then a failed read) never fires a rung: a streak, escalation at the configured streak, reset on the next OK read", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY; // would cross repay if the read were trusted
    r.world.scopeAgeS = 600; // S3: older than the 180 s the reserve allows
    const t1 = await r.tick();
    assert.equal(t1.outcomes[0].valuation, "UNKNOWN");
    assert.equal(r.fake.calls.length, 0);
    assert.equal(r.store.getAccount(id)!.unknownStreak, 1);
    assert.equal(r.escalations.length, 0);
    await r.tick();
    assert.equal(r.store.getAccount(id)!.unknownStreak, 2);
    assert.equal(r.escalations.length, 1);
    assert.ok(r.escalations[0].reasons.some((x) => x.startsWith("S3")), r.escalations[0].reasons.join("; "));
    // 2026-11-23: the escalation event carries the account's owner, so a webhook receiver can route it
    const esc = r.notifier.events.find((e) => e.kind === "escalation");
    assert.ok(esc, "the escalation was delivered as an event");
    assert.equal(esc!.owner, r.store.getAccount(id)!.owner);
    r.world.scopeAgeS = 0;
    r.world.readFailures.add(id);
    await r.tick();
    assert.equal(r.store.getAccount(id)!.unknownStreak, 3);
    assert.ok(r.store.getAccount(id)!.lastReasons?.some((x) => x.startsWith("read failed")));
    assert.equal(r.fake.calls.length, 0, "still nothing dispatched");
    r.world.readFailures.delete(id);
    const ok = await r.tick();
    assert.equal(ok.outcomes[0].fired, "repay");
    assert.equal(r.store.getAccount(id)!.unknownStreak, 0);
    assert.equal(r.fake.calls.length, 1);
    await r.close();
  });

  it("a permanent refusal is recorded REFUSED and escalated as grant-misconfigured, then ABANDONED on the next tick instead of retried; a transient FAILED is retried under the SAME key and ABANDONED after maxDispatchAttempts", async () => {
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    r.fake.script.push(() => ({ status: "REFUSED", reason: "GrantNotLive", permanent: true }));
    await r.tick();
    let rec = r.store.listDispatches({ account: a })[0];
    assert.equal(rec.status, "REFUSED");
    assert.equal(rec.error, "permanent: GrantNotLive");
    assert.equal(r.escalations.length, 1);
    assert.ok(r.notifier.events.some((e) => e.kind === "grant-misconfigured"));
    await r.tick();
    rec = r.store.listDispatches({ account: a })[0];
    assert.equal(rec.status, "ABANDONED");
    assert.equal(r.fake.calls.length, 1, "a permanent refusal is not retried");
    assert.equal(r.escalations.length, 2);

    // transient failures: same key three times, then abandoned
    const r2 = await rig();
    const b = r2.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r2.tick();
    r2.world.zecUsd = P_REPAY;
    r2.fake.script.push(() => ({ status: "FAILED", error: "blockhash not found" }), () => ({ status: "FAILED", error: "blockhash not found" }), () => ({ status: "FAILED", error: "blockhash not found" }));
    await r2.tick();
    assert.equal(r2.store.listDispatches({ account: b })[0].status, "FAILED");
    assert.equal(r2.store.listDispatches({ account: b })[0].attempts, 1);
    const t2 = await r2.tick();
    assert.equal(t2.resumed, 1, "the FAILED record is resumed, not re-fired");
    assert.equal(r2.store.listDispatches({ account: b }).length, 1, "no second record while the first is open");
    assert.equal(r2.store.listDispatches({ account: b })[0].attempts, 2);
    await r2.tick();
    const final = r2.store.listDispatches({ account: b })[0];
    assert.equal(final.status, "ABANDONED");
    assert.equal(final.attempts, 3);
    assert.equal(r2.fake.calls.length, 3);
    assert.ok(new Set(r2.fake.calls.map((c) => c.intent.record.key)).size === 1, "one key for the whole episode");
    assert.ok(r2.escalations.some((e) => e.reasons.some((x) => x.includes("abandoned"))));
    await r.close();
    await r2.close();
  });

  it("a PERMANENT failure is ABANDONED on the first tick and never retried — the O-5 fix, and the contrast with the transient one above", async () => {
    // AUDIT-2026-09-13.md O-5: a mismatched Circle message failed the rung correctly, but the record was
    // then resumed and the identical error re-logged each tick until maxDispatchAttempts. The answer
    // cannot change — Circle returns the same message for the same nonce — so every one of those ticks
    // was noise in front of the single line a person has to act on.
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    r.fake.script.push(() => ({ status: "FAILED", error: "Circle's message is not the burn we made: amount 1 is not the burned 4000000000", permanent: true }));
    await r.tick();

    const rec = r.store.listDispatches({ account: a })[0];
    assert.equal(rec.status, "ABANDONED", "straight to ABANDONED, not FAILED-then-retried");
    assert.equal(rec.attempts, 1, "one attempt, not maxDispatchAttempts of them");
    assert.match(rec.error!, /^permanent: Circle's message is not the burn we made/);
    assert.equal(r.escalations.length, 1, "escalated on the first tick, when it happened");
    assert.ok(r.escalations.some((e) => e.reasons.some((x) => x.includes("retrying cannot fix this"))));

    // and it stays abandoned: two more ticks call the dispatcher zero more times.
    await r.tick();
    await r.tick();
    assert.equal(r.store.listDispatches({ account: a })[0].status, "ABANDONED");
    assert.equal(r.fake.calls.length, 1, "a permanent failure is never re-dispatched");
    await r.close();
  });

  it("SENT: the signature is persisted before the broadcast; the resume path confirms it on the next tick without dispatching again", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    let persistedBeforeReturn = false;
    r.fake.script.push(async (i) => {
      await i.persistBeforeSend!({ signature: SIG(9), plan: {} as never });
      persistedBeforeReturn = JSON.parse(await readFile(r.path, "utf8")).dispatches[0].txHash === SIG(9);
      return { status: "SENT", signature: SIG(9) };
    });
    await r.tick();
    assert.ok(persistedBeforeReturn, "the signature was on disk before the dispatcher returned");
    let rec = r.store.listDispatches({ account: id })[0];
    assert.equal(rec.status, "SENT");
    assert.equal(rec.txHash, SIG(9));
    // the sent repay took effect on chain before the next tick (else the confirmed-but-ineffective rule re-arms it, by design)
    r.world.positions.get(id)!.debtUsdc = debtForHf(10n * ONE_ZEC, P_REPAY, HF_REPAY_CLEARED);
    const t = await r.tick();
    assert.equal(t.resumed, 1);
    assert.equal(r.fake.confirms.length, 1);
    assert.equal(r.fake.calls.length, 1, "confirm, not a second dispatch");
    rec = r.store.listDispatches({ account: id })[0];
    assert.equal(rec.status, "CONFIRMED");
    assert.equal(rec.txHash, SIG(9));
    await r.close();
  });
});

describe("Solana monitor: observe-only", () => {
  it("warn is LOGGED_ONLY until a channel reaches a person, then NOTIFIED; a repay rung is REFUSED by name and never sent", async () => {
    const r = await rig((_p, log, notifier) => new SolanaObserveOnlyDispatcher(log, notifier));
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.positions.get(id)!.debtUsdc = debtForHf(10n * ONE_ZEC, 1000, between(R.warn, R.repay)); // crosses warn (1.23) only: HF 1.195
    await r.tick();
    let rec = r.store.listDispatches({ account: id })[0];
    assert.equal(rec.action, "notify");
    assert.equal(rec.status, "LOGGED_ONLY");
    r.notifier.personReached = true;
    await r.tick();
    rec = r.store.listDispatches({ account: id })[0];
    assert.equal(rec.status, "NOTIFIED", "the resume path re-delivers and upgrades the record");
    r.world.positions.get(id)!.debtUsdc = debtForHf(10n * ONE_ZEC, 1000, between(R.repay, R.derisk)); // crosses repay (1.16), not derisk (1.09): HF 1.125
    await r.tick();
    const repay = r.store.listDispatches({ account: id }).find((d) => d.rung === "repay")!;
    assert.equal(repay.status, "REFUSED");
    assert.match(repay.error!, /^permanent: observe-only/);
    assert.equal(repay.txHash, undefined);
    assert.ok(r.escalations.length >= 1);
    await r.close();
  });
});

describe("the cross-chain pair on the Solana monitor (D6 / A5.2)", () => {
  const BASE_HASH = "0x" + "ab".repeat(32);
  const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };

  it("a rung answered on Base: the record keeps the Base hash and the bridge stage; the pair the dispatcher read lands on the account; the next firing carries the burn's age so the dispatcher can wait", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      assert.equal(intent.inFlightAgeS, null, "nothing in flight before the first burn");
      return { status: "CONFIRMED", signature: BASE_HASH, note: "burned 1000000000 USDC to Solana", bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: BASE_HASH, amountUsdc: "1000000000", recipient: linked.expectedRecipient } };
    });
    const t = await r.tick();
    const mine = t.outcomes.find((o) => o.account === id)!;
    assert.equal(mine.fired, "derisk", JSON.stringify(mine));
    assert.equal(mine.dispatch?.status, "CONFIRMED");
    const s = JSON.parse(await readFile(r.path, "utf8"));
    const d = s.dispatches.find((x: { account: string }) => x.account === id);
    assert.equal(d.txHash, undefined, "a Base hash is not a Solana signature: it lives on the bridge record");
    assert.deepEqual(d.bridge, { chain: "base", stage: "burn-confirmed", burnTxHash: BASE_HASH, amountUsdc: "1000000000", recipient: linked.expectedRecipient });
    const a = s.accounts.find((x: { account: string }) => x.account === id);
    assert.equal(a.crossChain.status, "linked");
    assert.equal(a.crossChain.baseAccount, linked.baseAccount);
    // the position has not moved (delivery is Stream C's): the rung re-arms and fires again; the intent now says a burn is in flight
    r.fake.script.push((intent) => {
      assert.ok(typeof intent.inFlightAgeS === "number" && intent.inFlightAgeS >= 0, `in flight: ${intent.inFlightAgeS}`);
      return { status: "REFUSED", reason: "a Base burn is in flight — waiting for delivery" };
    });
    const t2 = await r.tick();
    const again = t2.outcomes.find((o) => o.account === id)!;
    assert.equal(again.fired, "derisk");
    assert.equal(again.dispatch?.status, "REFUSED");
    await r.close();
  });

  it("a rung answered on Base persists the Base keeper's nonce and the closed ids BEFORE the burn's result is recorded, and the bridge keeps the Base account and the finality it was sent with (2026-09-25)", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    let onDiskAtSend: { sentNonce?: number; closeIds?: string[]; status: string } | undefined;
    r.fake.script.push(async (intent) => {
      intent.onPairRead?.(linked);
      // what the Base dispatcher does right before it broadcasts
      await intent.persistBeforeBurn?.({ nonce: 7, closeIds: [1n, 3n] });
      const s = JSON.parse(await readFile(r.path, "utf8"));
      onDiskAtSend = s.dispatches.find((x: { account: string }) => x.account === id);
      return { status: "SENT", signature: BASE_HASH, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount, minFinalityThreshold: 1000, maxFeeBps: 2 } };
    });
    const t = await r.tick();
    const mine = t.outcomes.find((o) => o.account === id)!;
    assert.equal(mine.dispatch?.status, "SENT", JSON.stringify(mine));
    assert.ok(onDiskAtSend, "the hook ran");
    assert.equal(onDiskAtSend!.sentNonce, 7, "the Base nonce was on disk before the dispatcher returned");
    assert.deepEqual(onDiskAtSend!.closeIds, ["1", "3"]);
    assert.equal(onDiskAtSend!.status, "PENDING", "still pending at that moment: the result had not been recorded");
    const s = JSON.parse(await readFile(r.path, "utf8"));
    const d = s.dispatches.find((x: { account: string }) => x.account === id);
    assert.equal(d.status, "SENT");
    assert.equal(d.sentNonce, 7);
    assert.deepEqual(d.bridge, { chain: "base", stage: "burn-sent", burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount, minFinalityThreshold: 1000, maxFeeBps: 2 });
    // the store validates the new fields by name
    await assert.rejects(r.store.mutate((st) => { st.dispatches.find((x) => x.account === id)!.bridge!.baseAccount = "nope"; }), /bridge\.baseAccount malformed/);
    await assert.rejects(r.store.mutate((st) => { st.dispatches.find((x) => x.account === id)!.bridge!.minFinalityThreshold = 1500; }), /bridge\.minFinalityThreshold malformed/);
    await assert.rejects(r.store.mutate((st) => { st.dispatches.find((x) => x.account === id)!.bridge!.maxFeeBps = -1; }), /bridge\.maxFeeBps malformed/);
    await r.close();
  });

  it("RT-20261126-30 (triage bypass): a confirmed burn that kept a leg unsold — its note is stored on the crossing and reaches the owner's event once", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount } };
    });
    await r.tick();
    const kept = "burned 1000.000000 USDC to Solana; the router KEPT 5000000000000000000 of 0xc6c6 unsold (KeeperLegKept)";
    r.fake.confirmScript.push(() => ({ status: "SENT", signature: BASE_HASH, note: kept, bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: BASE_HASH, amountUsdc: "1000000000", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount } }));
    r.fake.confirmScript.push(() => ({ status: "SENT", signature: BASE_HASH, bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: BASE_HASH, amountUsdc: "1000000000", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount } }));
    await r.tick();
    await r.tick();
    const told = r.notifier.events.filter((e) => e.kind === "dispatch" && (e.reasons ?? []).some((x) => x.includes("KeeperLegKept")));
    assert.equal(told.length, 1, "told once, on the transition to burn-confirmed");
    assert.equal(told[0]!.owner, r.store.getAccount(id)!.owner, "the event names the owner");
    assert.equal(r.store.listDispatches({ account: id })[0]!.bridge?.stage, "burn-confirmed");
    await r.close();
  });

  it("RT-20261126-35 (triage bypass): another record whose Base burn may be out (nonce persisted, no bridge) counts as a burn in flight for the next firing", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push(async (intent) => {
      await intent.persistBeforeBurn?.({ nonce: 9, closeIds: [1n] });
      return { status: "FAILED", error: "the send's answer was lost" };
    });
    await r.tick();
    const lost = r.store.listDispatches({ account: id })[0]!;
    assert.equal(lost.sentNonce, 9);
    assert.equal(lost.bridge, undefined);
    // a more severe rung fires: the lost record is still resumable, so the new one must see a burn in flight
    r.world.zecUsd = priceAt(R.emergency.hf - 0.01);
    let seen: number | null | undefined;
    r.fake.script.push((intent) => {
      if (intent.record.key !== lost.key) seen = intent.inFlightAgeS;
      return { status: "REFUSED", waiting: true, reason: "a Base burn is in flight — waiting" };
    });
    r.fake.script.push((intent) => {
      if (intent.record.key !== lost.key) seen = intent.inFlightAgeS;
      return { status: "REFUSED", waiting: true, reason: "a Base burn is in flight — waiting" };
    });
    await r.tick();
    assert.equal(typeof seen, "number", `the new firing saw no burn in flight (${String(seen)})`);
    await r.close();
  });

  it("AUDIT-2026-09-25 CC-2: a rung refused while a burn is in flight is RESUMED with the in-flight age, the pair hook and the pre-burn write — the resume path builds the same intent the fire path does", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    // first firing: answered on Base; the burn is confirmed but not yet delivered, so it is IN FLIGHT
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "CONFIRMED", signature: BASE_HASH, bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: BASE_HASH, amountUsdc: "1000000000", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount } };
    });
    await r.tick();
    // the rung re-arms (confirmed, not cleared) and fires again; the dispatcher says WAIT
    r.fake.script.push((intent) => {
      assert.ok(typeof intent.inFlightAgeS === "number", "the fire path always carried the age");
      return { status: "REFUSED", reason: "a Base burn is in flight (5 s old; stall window 1800 s) — waiting for delivery" };
    });
    await r.tick();
    const refused = r.store.listDispatches({ account: id }).find((d) => d.status === "REFUSED");
    assert.ok(refused, "the wait is recorded as a non-permanent refusal, which the resume path retries");
    // next tick the RESUME path re-dispatches that record: before the fix it was handed the record and the
    // pre-send write only — no in-flight age — and bridgeDecision would have said "bridge" a second time
    let resumed: SolanaDispatchIntent | undefined;
    r.fake.script.push((intent) => {
      resumed = intent;
      return { status: "REFUSED", reason: "still waiting" };
    });
    const t = await r.tick();
    assert.equal(t.resumed, 1, "the refused record was resumed, not re-fired");
    assert.ok(resumed, "the dispatcher was asked");
    assert.ok(typeof resumed!.inFlightAgeS === "number" && resumed!.inFlightAgeS >= 0, `the resumed intent carries the in-flight age, got ${String(resumed!.inFlightAgeS)}`);
    assert.equal(typeof resumed!.persistBeforeBurn, "function", "and the pre-burn write");
    assert.equal(typeof resumed!.onPairRead, "function", "and the pair hook");
    assert.equal(typeof resumed!.onGrantRead, "function", "and the grant hook");
    await r.close();
  });

  it("the store refuses a malformed bridge or pair record", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    await assert.rejects(
      r.store.mutate((s) => {
        const a = s.accounts.find((x) => x.account === id)!;
        (a as { crossChain?: unknown }).crossChain = { baseAccount: 1, recipientOnBase: null, status: "sideways", checkedAt: "now" };
      }),
      /crossChain malformed/
    );
    await r.close();
  });

  it("AUDIT-2026-09-13 S-1: a burn in flight ages from when the rung FIRED, not from the last tick — the stall window has to be able to expire", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: BASE_HASH, amountUsdc: "1000000000", recipient: linked.expectedRecipient } };
    });
    await r.tick();

    // Two hours pass with the keeper re-entering the record every tick, which rewrites `updatedAt`. Before the
    // fix the age was measured from THAT, so it read ~0 for ever and the fallback to the single-chain path
    // could never trigger, however long Circle was down.
    const firedAt = new Date(Date.now() - 7200_000).toISOString();
    await r.store.mutate((s) => {
      const d = s.dispatches.find((x) => x.account === id && x.bridge)!;
      d.createdAt = firedAt;
      d.updatedAt = new Date().toISOString();
    });
    const seen: (number | null | undefined)[] = [];
    r.fake.script.push((intent) => {
      seen.push(intent.inFlightAgeS);
      return { status: "SENT", signature: BASE_HASH, bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: BASE_HASH, amountUsdc: "1000000000", recipient: linked.expectedRecipient } };
    });
    await r.tick();
    assert.equal(seen.length, 1, "the rung fired again and the dispatcher was asked");
    assert.ok(typeof seen[0] === "number" && seen[0]! >= 7100, `the burn should read about two hours old, got ${seen[0]}`);
    await r.close();
  });
});

describe("a crossing in flight is never forgotten (AUDIT 2026-11-16 H-1, M-3, L-2)", () => {
  const BASE_HASH = "0x" + "ab".repeat(32);
  const OTHER_HASH = "0x" + "cd".repeat(32);
  const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
  const sent = { chain: "base" as const, stage: "burn-sent" as const, burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount };
  const confirmed = { ...sent, stage: "burn-confirmed" as const, amountUsdc: "1000000000", nonce: "0x" + "11".repeat(32) };
  const wait = (): SolanaDispatchResult => ({ status: "SENT", signature: BASE_HASH, bridge: confirmed });

  /** One account; derisk fires and is answered on Base: the record is SENT at `burn-sent`. */
  async function openBurn(r: Awaited<ReturnType<typeof rig>>, id?: string): Promise<{ id: string; key: string }> {
    const acct = id ?? r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: sent };
    });
    await r.tick();
    const rec = r.store.listDispatches({ account: acct }).find((d) => d.bridge)!;
    assert.equal(rec.status, "SENT");
    return { id: acct, key: rec.key };
  }

  it("H-1: a bridge record that comes back FAILED mid-crossing goes back to the stage machine (confirm), never to a fresh dispatch that could burn a second time", async () => {
    const r = await rig();
    const { id, key } = await openBurn(r);
    r.fake.confirmScript.push(() => ({ status: "FAILED", error: "Base burn: rpc: eth_getTransactionReceipt timed out" }));
    await r.tick();
    let rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(rec.status, "FAILED");
    assert.equal(rec.bridge?.stage, "burn-sent", "the bridge is still on the record");
    r.fake.confirmScript.push(() => ({ status: "SENT", signature: BASE_HASH, bridge: confirmed }));
    await r.tick();
    assert.equal(r.fake.calls.length, 1, "no second dispatch — only the burn that is already out");
    assert.equal(r.fake.confirms.length, 2, "the FAILED bridge record was confirmed again");
    rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(rec.status, "SENT");
    assert.equal(rec.bridge?.stage, "burn-confirmed", "and it advanced");
    await r.close();
  });

  it("H-1: a FAILED crossing still counts as in flight, and a more severe rung neither supersedes it nor starts a second burn", async () => {
    const r = await rig();
    const { id, key } = await openBurn(r);
    r.fake.confirmScript.push(() => ({ status: "FAILED", error: "the delivery would fail: simulation blockhash not found" }));
    await r.tick();
    r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
    r.fake.confirmScript.push(() => ({ status: "FAILED", error: "Circle: 503" }));
    const seen: (number | null | undefined)[] = [];
    r.fake.script.push((intent) => {
      seen.push(intent.inFlightAgeS);
      return { status: "REFUSED", reason: "a Base burn is in flight — waiting for delivery" };
    });
    const t = await r.tick();
    assert.equal(t.outcomes.find((o) => o.account === id)!.fired, "emergency");
    assert.equal(seen.length, 1);
    assert.ok(typeof seen[0] === "number", `the emergency rung is told a burn is in flight, got ${String(seen[0])}`);
    const rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.notEqual(rec.status, "SUPERSEDED", "the crossing is not superseded by the more severe rung");
    assert.equal(rec.bridge?.burnTxHash, BASE_HASH);
    await r.close();
  });

  it("H-1: waiting on Circle does not burn the attempt budget — a long wait then one transient failure is retried, not abandoned", async () => {
    const r = await rig();
    const { id, key } = await openBurn(r);
    r.fake.confirmScript.push(wait, wait, wait, wait, wait, () => ({ status: "FAILED", error: "Circle: fetch failed" }));
    for (let i = 0; i < 6; i++) await r.tick();
    let rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(rec.status, "FAILED", `not abandoned: ${rec.error}`);
    assert.equal(rec.attempts, 2, "the send and the one failure; the five waits are not attempts");
    assert.ok(!r.escalations.some((e) => e.reasons.some((x) => x.includes("abandoned"))));
    r.fake.confirmScript.push(wait);
    await r.tick();
    rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(rec.status, "SENT", "and the next tick picks the crossing back up");
    assert.equal(r.fake.calls.length, 1);
    await r.close();
  });

  it("H-1: repeated transient failures escalate once at the attempt cap and the crossing stays open; a permanent failure is ABANDONED, escalated, and still holds the account's bridge", async () => {
    const r = await rig();
    const { id, key } = await openBurn(r);
    const fail = (): SolanaDispatchResult => ({ status: "FAILED", error: "Base burn: rpc down" });
    r.fake.confirmScript.push(fail, fail, fail, fail);
    for (let i = 0; i < 4; i++) await r.tick();
    let rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(rec.status, "FAILED", "not abandoned: the burned USDC still has to be delivered");
    assert.equal(r.fake.confirms.length, 4);
    assert.equal(r.fake.calls.length, 1);
    const crossing = r.escalations.filter((e) => e.reasons.some((x) => x.includes(key)));
    assert.equal(crossing.length, 1, `one escalation at the cap, got ${JSON.stringify(r.escalations)}`);
    assert.match(crossing[0].reasons[0], /crossing/);

    r.fake.confirmScript.push(() => ({ status: "FAILED", error: "Circle's message is not the burn we made: amount", permanent: true }));
    await r.tick();
    rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(rec.status, "ABANDONED");
    assert.ok(r.escalations.some((e) => e.reasons.some((x) => x.includes("retrying cannot fix this"))));
    const confirmsBefore = r.fake.confirms.length;
    r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
    const seen: (number | null | undefined)[] = [];
    r.fake.script.push((intent) => {
      seen.push(intent.inFlightAgeS);
      return { status: "REFUSED", reason: "waiting" };
    });
    await r.tick();
    assert.equal(r.fake.confirms.length, confirmsBefore, "an abandoned crossing is not re-entered");
    assert.ok(typeof seen[0] === "number", "but the account still waits on it rather than burning again inside the stall window");
    await r.close();
  });

  it("H-1: a result carrying a DIFFERENT burn never overwrites the crossing already on the record", async () => {
    const r = await rig();
    const { id, key } = await openBurn(r);
    r.fake.confirmScript.push(() => ({ status: "SENT", signature: OTHER_HASH, bridge: { ...sent, burnTxHash: OTHER_HASH } }));
    await r.tick();
    const rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(rec.bridge?.burnTxHash, BASE_HASH, "the first burn is still the one tracked");
    assert.ok(r.escalations.some((e) => e.reasons.some((x) => x.includes(OTHER_HASH))), "and the second is escalated by hash");
    await r.close();
  });

  it("RT-20261126-34 (triage): a re-priced burn whose OLDER or NEWER version mines is the same crossing — it advances to burn-confirmed and is delivered, never escalated as a second burn", async () => {
    for (const mined of ["older", "newer"] as const) {
      const r = await rig();
      const { id, key } = await openBurn(r);
      const NEWER = ("0x" + "9c".repeat(32)) as `0x${string}`;
      const v = (hash: string, fee: string) => ({ hash: hash as `0x${string}`, maxFeePerGas: fee, maxPriorityFeePerGas: "1" });
      // the confirm re-prices the burn at its nonce: the new version is written before its broadcast, and SENT names it
      r.fake.confirmScript.push(async (_rec, opts) => {
        await opts!.persistBaseVersions!({ nonce: 7, txHash: NEWER, versions: [v(BASE_HASH, "100"), v(NEWER, "330")] });
        return { status: "SENT", signature: NEWER, bridge: { ...sent, burnTxHash: NEWER } };
      });
      await r.tick();
      let rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
      assert.equal(rec.bridge?.burnTxHash, NEWER, `${mined}: the crossing follows the re-priced version`);
      const minedHash = mined === "older" ? BASE_HASH : NEWER;
      r.fake.confirmScript.push(() => ({ status: "SENT", signature: minedHash, bridge: { ...confirmed, burnTxHash: minedHash } }));
      await r.tick();
      rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
      assert.equal(rec.bridge?.stage, "burn-confirmed", `${mined}: the crossing advanced`);
      assert.equal(rec.bridge?.burnTxHash, minedHash, `${mined}: it names the version that mined`);
      r.fake.confirmScript.push(() => ({ status: "CONFIRMED", signature: SIG(3), note: "delivered", bridge: { ...confirmed, burnTxHash: minedHash, stage: "delivered", deliveryTx: SIG(3) } }));
      await r.tick();
      rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
      assert.equal(rec.status, "CONFIRMED", mined);
      assert.equal(rec.bridge?.stage, "delivered", `${mined}: delivered`);
      assert.ok(!r.escalations.some((e) => e.reasons.some((x) => /second burn/.test(x))), `${mined}: no second-burn escalation`);
      await r.close();
    }
  });

  it("M-3: health recovering while a burn awaits attestation does not supersede the crossing — the USDC is still delivered", async () => {
    const r = await rig();
    const { id, key } = await openBurn(r);
    r.world.zecUsd = 1000; // healthy again: this tick ends the episode
    r.fake.confirmScript.push(wait);
    await r.tick();
    assert.equal(r.store.getAccount(id)!.episode, null, "the episode ended");
    r.fake.confirmScript.push(() => ({ status: "CONFIRMED", signature: SIG(3), note: "delivered", bridge: { ...confirmed, stage: "delivered", deliveryTx: SIG(3) } }));
    await r.tick();
    const rec = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(r.fake.confirms.length, 2, "the crossing was resumed after the episode ended");
    assert.equal(rec.status, "CONFIRMED");
    assert.equal(rec.bridge?.stage, "delivered");
    await r.close();
  });

  it("L-2: the resume budget rotates — a record waiting at the head does not starve the ones behind it", async () => {
    const r = await rig(undefined, { maxResumePerTick: 1 });
    const a = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    const b = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    const burn = (intent: SolanaDispatchIntent): SolanaDispatchResult => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: sent };
    };
    r.fake.script.push(burn, burn);
    await r.tick();
    assert.equal(r.store.listDispatches().filter((d) => d.bridge).length, 2);
    for (let i = 0; i < 4; i++) r.fake.confirmScript.push((rec) => ({ status: "SENT", signature: BASE_HASH, bridge: rec.bridge! }));
    await r.tick();
    await r.tick();
    const resumed = new Set(r.fake.confirms.map((c) => c.account));
    assert.deepEqual([...resumed].sort(), [a, b].sort(), "both crossings were resumed across two ticks");
    await r.close();
  });
});

// ---- Next up 0 (found beside RT-20261126-32): a permanent refusal on an open crossing is undelivered USDC ----

describe("Solana monitor: a crossing the keeper cannot finish is routed as undelivered USDC, not a grant problem", () => {
  const BURN = "0x" + "ab".repeat(32);
  const NO_BASE_ACCOUNT = "the bridge record carries no Base account — the receipt cannot be judged, and no retry changes that; deliver by hand from the burn hash (CROSSCHAIN-RUNBOOK §3)";

  async function crossingThenPermanent(bridged: boolean) {
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    r.fake.script.push(() =>
      bridged
        ? { status: "SENT", signature: BURN, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN, amountUsdc: "1500000000", recipient: "0x" + "22".repeat(32) } }
        : { status: "SENT", signature: SIG(1) }
    );
    await r.tick(); // fires; the record is SENT (a crossing, when bridged)
    const refuse = (): SolanaDispatchResult => ({ status: "REFUSED", permanent: true, reason: NO_BASE_ACCOUNT });
    r.fake.confirmScript.push(refuse, refuse);
    await r.tick(); // the confirm refuses permanently
    await r.tick(); // a plain record is ended here; an open crossing is confirmed again (and refused again)
    return { r, a };
  }

  it("the crossing stays open and is confirmed again; a person is told once, naming the burn, the amount and the runbook; never as a grant problem", async () => {
    const { r, a } = await crossingThenPermanent(true);
    const rec = r.store.listDispatches({ account: a })[0];
    assert.notEqual(rec.status, "ABANDONED", "an undelivered crossing is not ended: a configuration fix lets it finish");
    assert.equal(rec.bridge?.burnTxHash, BURN, "it still tracks the burn, so the account is still waiting on it");
    assert.match(rec.error ?? "", new RegExp(BURN));
    const confirms = r.fake.confirms.length;
    r.fake.confirmScript.push(() => ({ status: "REFUSED", permanent: true, reason: NO_BASE_ACCOUNT }));
    await r.tick();
    assert.equal(r.fake.confirms.length, confirms + 1, "confirmed again on the next tick");
    // The alerts a person is sent (the per-dispatch record line is not one of them).
    const said = r.notifier.events.filter((e) => e.account === a && (e.kind === "escalation" || e.kind === "grant-misconfigured"));
    assert.equal(said.length, 1, `told once, not every tick: ${said.map((e) => e.reasons?.[0]).join(" | ")}`);
    assert.equal(said[0].kind, "escalation");
    const text = said[0].reasons!.join("\n");
    assert.match(text, new RegExp(BURN));
    assert.match(text, /1500\.000000 USDC/);
    assert.match(text, /is NOT delivered/);
    assert.match(text, /CROSSCHAIN-RUNBOOK §3/);
    assert.doesNotMatch(text, /needs the owner/);
    await r.close();
  });

  it("observe-only (no key): an open crossing is not ended either — it waits for a keeper that can finish it", async () => {
    const { r, a } = await crossingThenPermanent(true);
    // crossingThenPermanent's permanent refusal is the observe-only shape too ("nothing was ever sent"): same rule.
    assert.equal(r.store.listDispatches({ account: a })[0].bridge?.stage, "burn-sent");
    await r.close();
  });

  it("Next up 50: a Base burn that burned nothing (reverted, or no BurnedToSolana) ends the crossing and closes its bridge — nothing to deliver", async () => {
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    r.fake.script.push(() => ({ status: "SENT", signature: BURN, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN, amountUsdc: "0", recipient: "0x" + "22".repeat(32) } }));
    await r.tick();
    r.fake.confirmScript.push(() => ({ status: "FAILED", permanent: true, error: "Base burn: burn transaction reverted on chain — nothing left the account" }));
    await r.tick();
    const rec = r.store.listDispatches({ account: a })[0];
    assert.equal(rec.status, "ABANDONED");
    assert.equal(rec.bridge, undefined, "the crossing is closed: nothing was burned, so nothing is in flight and the next rung may route again");
    assert.match(rec.error ?? "", new RegExp(BURN), "the burn hash is kept where a person reads it");
    const said = r.notifier.events.filter((e) => e.account === a && e.kind === "escalation").map((e) => e.reasons!.join("\n")).join("\n");
    assert.match(said, /burned nothing/);
    assert.doesNotMatch(said, /deliver by hand|is NOT delivered/);
    const confirms = r.fake.confirms.length;
    await r.tick();
    assert.equal(r.fake.confirms.length, confirms, "never confirmed again");
    await r.close();
  });

  it("review of Next up 54: an observe-only process holding a keeper's crossing tells a person ONCE (burn hash, amount, runbook) and leaves the record as it was", async () => {
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = P_REPAY;
    r.fake.script.push(() => ({ status: "SENT", signature: BURN, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN, amountUsdc: "1500000000", recipient: "0x" + "22".repeat(32) } }));
    await r.tick();
    const before = r.store.listDispatches({ account: a })[0];
    const held = () => ({ status: "SENT" as const, signature: BURN, note: OBSERVE_ONLY_SENT_NOTE });
    r.fake.confirmScript.push(held, held, held);
    for (let i = 0; i < 3; i++) await r.tick();
    const after = r.store.listDispatches({ account: a })[0];
    assert.equal(after.status, before.status);
    assert.equal(after.error, before.error);
    assert.equal(after.attempts, before.attempts);
    const said = r.notifier.events.filter((e) => e.account === a && (e.reasons ?? []).some((x) => x.includes("KEEPER_SOLANA_KEYPAIR")));
    assert.equal(said.length, 1, "told once, not every tick");
    const text = said[0]!.reasons!.join("\n");
    assert.match(text, new RegExp(BURN));
    assert.match(text, /1500\.000000 USDC/);
    assert.match(text, /CROSSCHAIN-RUNBOOK §3/);
    assert.doesNotMatch(after.error ?? "", /is NOT delivered/);
    await r.close();
  });

  it("review of Next up 54: in an observe-only process a keeper's record whose send may be out is not superseded by a more severe rung", async () => {
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push((i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "FAILED", error: "the node dropped the answer" }));
    await r.tick();
    const derisk = r.store.listDispatches({ account: a }).find((d) => d.rung === "derisk")!;
    assert.ok(derisk, "setup: derisk fired");
    await r.store.updateDispatch(derisk.key, { sentNonce: 7 }, new Date());
    r.fake.mode = "observe-only";
    r.fake.default = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : i.record.sentNonce !== undefined ? { status: "FAILED", waiting: true, error: OBSERVE_ONLY_LEFT_FOR_KEEPER } : { status: "REFUSED", permanent: true, reason: "observe-only mode: no KEEPER_SOLANA_KEYPAIR configured" });
    r.world.zecUsd = priceAt(R.emergency.hf - 0.03);
    await r.tick();
    assert.ok(r.store.listDispatches({ account: a }).some((d) => d.rung === "emergency"), "setup: the last resort fired");
    assert.notEqual(r.store.listDispatches({ account: a }).find((d) => d.key === derisk.key)!.status, "SUPERSEDED");
    await r.close();
  });

  it("a permanent refusal on a plain record is unchanged: it is the owner's grant problem", async () => {
    const { r, a } = await crossingThenPermanent(false);
    const kinds = r.notifier.events.filter((e) => e.severity === "critical" && e.account === a).map((e) => e.kind);
    assert.ok(kinds.includes("grant-misconfigured"), `kinds: ${kinds.join(",")}`);
    assert.equal(r.store.listDispatches({ account: a })[0].status, "ABANDONED");
    await r.close();
  });
});

describe("Solana monitor: a capped Base burn does not spend a refire (Next up 107)", () => {
  it("a derisk whose Base close left ids over re-arms uncounted while the leftover falls; then the budget applies", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency)); // held under derisk, above the last resort
    let i = 0;
    // a Base burn that went out, crossed and was delivered: the record carries its bridge
    const capped = (leftOver: number) => async (intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> => {
      await intent.persistBeforeBurn?.({ nonce: 1, closeIds: [1n], leftOver });
      const n = ++i;
      const hash = "0x" + n.toString(16).padStart(64, "0");
      return { status: "CONFIRMED", signature: hash, bridge: { chain: "base", stage: "delivered", burnTxHash: hash, amountUsdc: "1000000", recipient: "0x" + "22".repeat(32), deliveryTx: SIG(n) } };
    };
    r.fake.script.push(capped(50), capped(32), capped(14), capped(0));
    for (let k = 0; k < 4; k++) await r.tick();
    const derisks = () => r.fake.calls.filter((c) => c.intent.record.rung === "derisk").length;
    assert.equal(derisks(), 4, "every capped send re-armed the rung");
    assert.equal(r.store.getAccount(id)!.rungRefires?.derisk ?? 0, 0, "none was counted");
    assert.deepEqual(r.store.listDispatches().filter((d) => d.rung === "derisk").sort((a, b) => a.seq - b.seq).map((d) => d.closeLeftOver), [50, 32, 14, 0]);
    // nothing left over: the ordinary budget (2) runs, then the rung latches
    for (let k = 0; k < 4; k++) await r.tick();
    assert.equal(derisks(), 6);
    assert.equal(r.store.getAccount(id)!.rungRefires?.derisk, 2);
    await r.close();
  });

  it("a leftover written before a burn that was refused, the rung then answered on Solana, is not this record's: counted (review M2)", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    let i = 0;
    const burnRefusedThenSolana = async (intent: SolanaDispatchIntent): Promise<SolanaDispatchResult> => {
      await intent.persistBeforeBurn?.({ nonce: 1, closeIds: [1n], leftOver: 40 }); // the Base send then reverted
      return { status: "CONFIRMED", signature: SIG(i++) }; // answered by the single-chain path: no bridge
    };
    r.fake.script.push(burnRefusedThenSolana, burnRefusedThenSolana, burnRefusedThenSolana, burnRefusedThenSolana);
    for (let k = 0; k < 4; k++) await r.tick();
    assert.equal(r.fake.calls.filter((c) => c.intent.record.rung === "derisk").length, 3, "one send and the two counted refires, as before 107");
    assert.equal(r.store.getAccount(id)!.rungRefires?.derisk, 2);
    await r.close();
  });

  it("a capped burn a resume confirmed in this very tick is never re-armed free: the snapshot may predate it (review L4)", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    const hash = "0x" + "cd".repeat(32);
    r.fake.script.push(async (intent) => {
      await intent.persistBeforeBurn?.({ nonce: 1, closeIds: [1n], leftOver: 30 });
      return { status: "SENT", signature: hash, bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: hash, amountUsdc: "1000000", recipient: "0x" + "22".repeat(32) } };
    });
    await r.tick(); // sent
    await r.tick(); // the resume confirms it, then the rung is judged in the same tick
    assert.equal(r.fake.confirms.length, 1);
    assert.equal(r.store.getAccount(id)!.rungRefires?.derisk, 1, "counted, not free");
    await r.close();
  });
});

// ---- Next up 34 (RT-20261126-11): the resume order — a record the keeper can still act on goes before stuck last resorts ----

describe("Solana monitor: resume order (RT-20261126-11)", () => {
  it("a last resort under the attempts cap is resumed before one stuck past it, though that one waited longer", async () => {
    const r = await rig(undefined, { maxResumePerTick: 2 });
    const stuck = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    const victim = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
    const refuse = (): SolanaDispatchResult => ({ status: "REFUSED", reason: "nothing the keeper can act on" });
    r.fake.script.push(refuse, refuse);
    await r.tick(); // both last resorts fire and are refused
    const recs = r.store.listDispatches().filter((d) => d.status === "REFUSED");
    assert.equal(recs.length, 2);
    const stuckRec = recs.find((d) => d.account === stuck)!;
    // The stuck one is past the cap and was touched FIRST (least recently tried): only the tiers put the victim ahead.
    await r.store.updateDispatch(stuckRec.key, { attempts: 9 }, new Date(Date.parse(recs.find((d) => d.account === victim)!.updatedAt) - 60_000));
    const before = r.fake.calls.length;
    r.fake.script.push(refuse);
    await r.tick();
    const resumed = r.fake.calls.slice(before).map((c) => c.intent.record.account);
    assert.equal(resumed[0], victim, `the victim's retry went first: ${JSON.stringify(resumed)}`);
    await r.close();
  });
});

// ---- Next up 38 (PK-1, RT-20261126-1): the last resort is never abandoned, escalates on a cadence, and a wait is free ----

describe("Solana monitor: the last resort at the attempts cap (PK-1)", () => {
  it("stays open through refusals past the cap and tells a person once per maxDispatchAttempts counted attempts", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
    for (let i = 0; i < 10; i++) r.fake.script.push(() => ({ status: "REFUSED", reason: "repay budget for this period is exhausted", permanent: false }));
    for (let i = 0; i < 8; i++) await r.tick();
    const em = r.store.listDispatches({ account: id }).filter((d) => d.rung === "emergency");
    assert.ok(em.length >= 1 && em.every((d) => d.status !== "ABANDONED"), JSON.stringify(em.map((d) => [d.status, d.attempts])));
    const attempts = Math.max(...em.map((d) => d.attempts));
    const still = r.escalations.filter((e) => e.account === id && e.reasons.some((x) => x.includes("still retrying"))).length;
    assert.ok(attempts > CONFIG.maxDispatchAttempts, `attempts ${attempts}`);
    assert.ok(still >= 1 && still <= Math.ceil((attempts - CONFIG.maxDispatchAttempts + 1) / CONFIG.maxDispatchAttempts), `escalations ${still} for ${attempts} attempts`);
    await r.close();
  });

  it("a refusal flagged waiting is not counted as an attempt", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    for (let i = 0; i < 6; i++) r.fake.script.push(() => ({ status: "REFUSED", waiting: true, reason: "a Base burn is in flight — waiting for delivery" }));
    for (let i = 0; i < 5; i++) await r.tick();
    const derisk = r.store.listDispatches({ account: id }).filter((d) => d.rung === "derisk");
    assert.equal(derisk.length, 1);
    assert.equal(derisk[0].attempts, 0, "waits never count");
    assert.notEqual(derisk[0].status, "ABANDONED");
    await r.close();
  });
});

describe("Solana monitor: review of Next up 38", () => {
  const BASE_HASH = "0x" + "ab".repeat(32);
  const linked = { baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const, recipientOnBase: ("0x" + "22".repeat(32)) as `0x${string}`, expectedRecipient: ("0x" + "22".repeat(32)) as `0x${string}`, status: "linked" as const };
  const sent = { chain: "base" as const, stage: "burn-sent" as const, burnTxHash: BASE_HASH, amountUsdc: "0", recipient: linked.expectedRecipient, baseAccount: linked.baseAccount };
  it("F1: an abandoned crossing on the account does not make later refusals free", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push((intent) => {
      intent.onPairRead?.(linked);
      return { status: "SENT", signature: BASE_HASH, bridge: sent };
    });
    await r.tick();
    const crossing = r.store.listDispatches({ account: id }).find((d) => d.bridge)!;
    await r.store.updateDispatch(crossing.key, { status: "ABANDONED", error: "permanent: Circle returned a message that is not our burn" }, new Date());
    r.world.zecUsd = priceAt(R.emergency.hf - 0.02);
    for (let i = 0; i < 4; i++) r.fake.script.push(() => ({ status: "REFUSED", reason: "keeper capital is short of what a sale needs", permanent: false }));
    for (let i = 0; i < 3; i++) await r.tick();
    const em = r.store.listDispatches({ account: id }).filter((d) => d.rung === "emergency");
    assert.ok(em.length >= 1 && Math.max(...em.map((d) => d.attempts)) >= 2, `refusals are counted: ${JSON.stringify(em.map((d) => [d.status, d.attempts]))}`);
    await r.close();
  });

  it("F2: a SUPERSEDED from the keeper's own arithmetic never re-arms; RungNotCrossed re-arms only once HF falls past the tolerance", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = priceAt(R.emergency.hf - 0.005);
    r.fake.script.push(() => ({ status: "SUPERSEDED", reason: "nothing is needed to reach the disarm level" }));
    await r.tick();
    r.world.zecUsd = priceAt(R.emergency.hf - 0.06);
    await r.tick();
    await r.tick();
    const sends = () => r.fake.calls.filter((c) => c.intent.record.account === id && c.intent.record.rung === "emergency").length;
    assert.equal(sends(), 1, "keeper arithmetic is not the world moving: latched as before");
    await r.close();

    const q = await rig();
    const id2 = q.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC, 3_990n * ONE_USDC);
    await q.tick();
    q.world.zecUsd = priceAt(R.emergency.hf - 0.005);
    const notCrossed = (): SolanaDispatchResult => ({ status: "SUPERSEDED", reason: "RungNotCrossed: Error Code: RungNotCrossed. Error Number: 6016." });
    q.fake.script.push(notCrossed, notCrossed);
    await q.tick();
    q.world.zecUsd = priceAt(R.emergency.hf - 0.007); // a hair lower: inside the keeper/Kamino tolerance
    await q.tick();
    const sends2 = () => q.fake.calls.filter((c) => c.intent.record.account === id2 && c.intent.record.rung === "emergency").length;
    assert.equal(sends2(), 1, "no re-send for a move inside the tolerance (no fire → simulate → superseded loop)");
    q.world.zecUsd = priceAt(R.emergency.hf - 0.05);
    await q.tick();
    assert.equal(sends2(), 2, "a real further fall re-arms and sends again");
    await q.close();
  });
});

describe("Next up 145 (L1) — a resume that always times out counts an attempt", () => {
  it("a derisk whose dispatch never answers climbs to the attempts cap and is abandoned, instead of sitting first in the resume order for ever", async () => {
    const r = await rig(undefined, { dispatchDeadlineMs: 50 });
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    for (let i = 0; i < 8; i++) r.fake.script.push(() => new Promise<SolanaDispatchResult>(() => {}));
    await r.tick(); // fires; the dispatch never answers — left PENDING for the resume path
    const key = r.store.listDispatches({ account: id }).find((d) => d.rung === "derisk")!.key;
    assert.equal(r.store.getDispatch(key)!.status, "PENDING");
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      await r.tick();
      seen.push(r.store.getDispatch(key)!.attempts);
    }
    // Since RT-20261127-6 (Next up 67) every stall — the fire's included — is also counted, and at maxRecordStalls (3)
    // the record is quarantined and its rung re-armed: it leaves the resume order sooner than the attempt cap.
    assert.deepEqual(seen.slice(0, 2), [1, 2], "each timed-out resume is an attempt");
    const d = r.store.getDispatch(key)!;
    assert.equal(d.status, "ABANDONED", "the wedged record is given up, and told");
    assert.equal(d.stalls, 3);
    assert.match(d.error ?? "", /quarantined after 3 stalls/);
    await r.close();
  });
});

/**
 * Review of RT-20261126-35 (3433d80, Medium) and RT-20261127-6 (61fda43, Medium) on the monitor: a record whose Base burn
 * answer was lost (`sentNonce`, no `bridge`) is never abandoned or ended, inside the hold window, before its search has
 * resolved it, and it counts as a burn in flight whatever its status; and a dispatch the deadline gave up on can no longer
 * persist a nonce or a signature onto a record that was quarantined meanwhile, nor broadcast past its deadline.
 */
describe("review of RT-20261126-35 / RT-20261127-6: a lost burn is tracked, and an orphaned dispatch cannot send", () => {
  /** A derisk record whose burn answer was lost, at nonce 9; the clock is the test's. */
  async function lostDerisk(clock: { ms: number }) {
    const r = await rig(undefined, {}, { now: () => new Date(clock.ms) });
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push(async (intent) => {
      await intent.persistBeforeBurn?.({ nonce: 9, closeIds: [1n] });
      return { status: "FAILED", error: "the send's answer was lost" };
    });
    await r.tick();
    const lost = r.store.listDispatches({ account: id })[0]!;
    assert.equal(lost.sentNonce, 9);
    assert.equal(lost.sentNonceAt, new Date(clock.ms).toISOString(), "the moment the nonce was persisted");
    return { r, id, lost };
  }

  it("the reviewer's case: fail-closed failures to the attempt cap do not ABANDON it inside the hold window, and the next rung sees a burn in flight", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const { r, id, lost } = await lostDerisk(clock);
    for (let i = 0; i < 4; i++) {
      r.fake.script.push(() => ({ status: "FAILED", error: "valuation UNKNOWN before send: an RPC read timed out" }));
      clock.ms += 10_000;
      await r.tick();
    }
    const after = r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!;
    assert.notEqual(after.status, "ABANDONED", `kept while its burn may be out (attempts ${after.attempts}, ${after.error})`);
    assert.ok(after.attempts >= CONFIG.maxDispatchAttempts);
    r.world.zecUsd = priceAt(R.emergency.hf - 0.01);
    const seen: (number | null | undefined)[] = [];
    for (let i = 0; i < 2; i++) r.fake.script.push((intent) => (intent.record.key !== lost.key && seen.push(intent.inFlightAgeS), { status: "REFUSED", waiting: true, reason: "a Base burn is in flight — waiting" }));
    clock.ms += 10_000;
    await r.tick();
    assert.ok(seen.length > 0 && typeof seen[0] === "number", `the emergency firing saw no burn in flight (${JSON.stringify(seen)})`);
    await r.close();
  });

  it("a hold is a wait, not an attempt; past the window the cap applies again, and an ABANDONED lost record past it no longer switches the account's bridge off", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const { r, id, lost } = await lostDerisk(clock);
    const attempts0 = lost.attempts;
    for (let i = 0; i < 3; i++) {
      r.fake.script.push(() => ({ status: "REFUSED", waiting: true, reason: "a Base burn of this record may be out under nonce 9 … held" }));
      clock.ms += 10_000;
      await r.tick();
    }
    assert.equal(r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!.attempts, attempts0, "waits are not counted");
    clock.ms += 1_801_000; // past the window
    for (let i = 0; i < 6 && r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!.status !== "ABANDONED"; i++) {
      r.fake.script.push(() => ({ status: "FAILED", error: "valuation UNKNOWN before send" }));
      clock.ms += 10_000;
      await r.tick();
    }
    const after = r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!;
    assert.equal(after.status, "ABANDONED", "an ordinary record again past the window");
    assert.equal(after.sentNonce, 9, "its nonce is kept: the search never resolved it");
    r.world.zecUsd = priceAt(R.emergency.hf - 0.01);
    const seen: (number | null | undefined)[] = [];
    for (let i = 0; i < 3; i++) r.fake.script.push((intent) => (intent.record.key !== lost.key && seen.push(intent.inFlightAgeS), { status: "REFUSED", waiting: true, reason: "x" }));
    clock.ms += 10_000;
    await r.tick();
    assert.ok(seen.length > 0 && seen.every((a) => a === null), `a terminal lost record past its window, searched by nobody, does not hold the next rung (${JSON.stringify(seen)})`);
    await r.close();
  });

  it("a search that proves the burn was not sent clears the record's nonce, ids and time — it stops counting as a burn in flight", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const { r, id, lost } = await lostDerisk(clock);
    r.fake.script.push(async (intent) => {
      await intent.onLostBurnResolved?.("nonce 9 mined at the safe head without a burn");
      return { status: "REFUSED", reason: "no LP left to close" };
    });
    clock.ms += 10_000;
    await r.tick();
    const after = r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!;
    assert.equal(after.sentNonce, undefined);
    assert.equal(after.sentNonceAt, undefined);
    assert.equal(after.closeIds, undefined);
    await r.close();
  });

  it("an episode that ended does not SUPERSEDE a lost record inside the window — it is resumed so its burn is searched for", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const { r, id, lost } = await lostDerisk(clock);
    r.world.zecUsd = 1000; // healthy again: the episode ends
    r.fake.script.push(() => ({ status: "REFUSED", waiting: true, reason: "held: the burn may yet be found" }));
    clock.ms += 10_000;
    await r.tick();
    const after = r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!;
    assert.notEqual(after.status, "SUPERSEDED", after.error);
    assert.ok(r.fake.calls.some((c) => c.intent.record.key === lost.key && c.intent.record.attempts === lost.attempts), "resumed and dispatched");
    await r.close();
  });

  it("RT-20261127-6 review: a dispatch still running when its deadline retired it cannot persist its Base nonce or send; the quarantined record carries none, and the intent carries the deadline", async () => {
    const r = await rig(undefined, { dispatchDeadlineMs: 40 });
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    const hang = (ms: number) => new Promise((res) => setTimeout(res, ms));
    let orphanSent = false;
    let orphanRefused = "";
    let sendByMs: number | undefined;
    const t0 = Date.now();
    r.fake.script.push(async () => (await hang(80), { status: "FAILED", error: "late" }));
    r.fake.script.push(async () => (await hang(80), { status: "FAILED", error: "late" }));
    r.fake.script.push(async (intent) => {
      sendByMs = intent.sendByMs;
      await hang(80);
      try {
        await intent.persistBeforeBurn?.({ nonce: 7, closeIds: [1n] });
      } catch (e) {
        orphanRefused = e instanceof Error ? e.message : String(e);
        return { status: "REFUSED", reason: `could not persist pre-send state (fail closed): ${orphanRefused}` };
      }
      orphanSent = true;
      return { status: "SENT", signature: "0x" + "ab".repeat(32), bridge: { chain: "base", stage: "burn-sent", burnTxHash: "0x" + "ab".repeat(32), amountUsdc: "0", baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" } };
    });
    await r.tick();
    await r.tick();
    await r.tick();
    await hang(150);
    assert.equal(orphanSent, false, "the orphaned attempt did not get past its pre-send write");
    assert.match(orphanRefused, /attempt retired|ABANDONED/);
    assert.ok(sendByMs !== undefined && sendByMs >= t0 && sendByMs <= Date.now() + 40, `sendByMs ${sendByMs}`);
    const first = r.store.listDispatches({ account: id }).find((d) => d.rung === "derisk")!;
    assert.equal(first.status, "ABANDONED");
    assert.equal(first.sentNonce, undefined, "no nonce written onto the quarantined record");
    await r.close();
  });

  it("RT-20261127-6 review: a Solana signature from an attempt a newer one replaced is refused too", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.repay, R.derisk));
    let stale: SolanaDispatchIntent | undefined;
    r.fake.script.push((intent) => ((stale = intent), { status: "FAILED", error: "transient" }));
    await r.tick();
    r.fake.script.push(() => ({ status: "FAILED", error: "transient again" }));
    await r.tick();
    await assert.rejects(stale!.persistBeforeSend!({ signature: SIG(3), plan: {} as never }), /attempt retired/);
    const rec = r.store.listDispatches({ account: id })[0]!;
    assert.notEqual(rec.status, "SENT");
    await r.close();
  });
});

describe("fresh-eyes review of the lost-burn hold (H2, M1, M2)", () => {
  async function lostDerisk(clock: { ms: number }) {
    const r = await rig(undefined, {}, { now: () => new Date(clock.ms) });
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    r.fake.script.push(async (intent) => (await intent.persistBeforeBurn?.({ nonce: 9, closeIds: [1n] }), { status: "FAILED", error: "the send's answer was lost" }));
    await r.tick();
    const lost = r.store.listDispatches({ account: id })[0]!;
    return { r, id, lost };
  }

  it("an ABANDONED lost record inside its window counts as a burn in flight (whatever its status)", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const { r, id, lost } = await lostDerisk(clock);
    await r.store.mutate((s) => {
      const d = s.dispatches.find((x) => x.key === lost.key)!;
      d.status = "ABANDONED";
    });
    r.world.zecUsd = priceAt(R.emergency.hf - 0.01);
    const seen: (number | null | undefined)[] = [];
    for (let i = 0; i < 2; i++) r.fake.script.push((intent) => (seen.push(intent.inFlightAgeS), { status: "REFUSED", waiting: true, reason: "x" }));
    clock.ms += 10_000;
    await r.tick();
    assert.ok(seen.length > 0 && seen.every((a) => typeof a === "number"), JSON.stringify(seen));
    void id;
    await r.close();
  });

  it("M2: a permanent refusal does not ABANDON a lost record inside its window; a person hears it with the burn named", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const { r, id, lost } = await lostDerisk(clock);
    r.fake.script.push(() => ({ status: "REFUSED", permanent: true, reason: "grant is not live (expired, revoked, or an older epoch)" }));
    clock.ms += 10_000;
    await r.tick();
    r.fake.script.push(() => ({ status: "REFUSED", waiting: true, reason: "held" }));
    clock.ms += 10_000;
    await r.tick();
    const after = r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!;
    assert.notEqual(after.status, "ABANDONED", after.error);
    assert.ok(r.escalations.some((e) => e.reasons.some((x) => /may be out under the keeper's Base nonce/.test(x))), JSON.stringify(r.escalations));
    // past the window it is an ordinary permanent refusal again
    clock.ms += 1_801_000;
    r.fake.script.push(() => ({ status: "REFUSED", permanent: true, reason: "grant is not live" }));
    await r.tick();
    await r.tick();
    assert.equal(r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!.status, "ABANDONED");
    await r.close();
  });

  it("M1: a timed-out attempt's late 'not sent' answer cannot clear the nonce a newer attempt persisted", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const { r, id, lost } = await lostDerisk(clock);
    let stale: SolanaDispatchIntent | undefined;
    r.fake.script.push((intent) => ((stale = intent), { status: "FAILED", error: "transient" }));
    clock.ms += 10_000;
    await r.tick();
    r.fake.script.push(async (intent) => (await intent.persistBeforeBurn?.({ nonce: 11, closeIds: [2n] }), { status: "FAILED", error: "the send's answer was lost again" }));
    clock.ms += 10_000;
    await r.tick();
    await assert.rejects(stale!.onLostBurnResolved!("nonce 9 mined without a burn"), /attempt retired/);
    const after = r.store.listDispatches({ account: id }).find((d) => d.key === lost.key)!;
    assert.equal(after.sentNonce, 11, "the newer burn's nonce is kept");
    assert.deepEqual(after.closeIds, ["2"]);
    await r.close();
  });

  it("H2: a crossing closed because its burn never left Base clears the record's nonce — it is no lost burn afterwards", async () => {
    const clock = { ms: Date.parse("2026-12-03T10:00:00.000Z") };
    const r = await rig(undefined, {}, { now: () => new Date(clock.ms) });
    const id = r.world.add(10n * ONE_ZEC, debtForHf(10n * ONE_ZEC, 1000, 1.63), 0n);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.derisk, R.emergency));
    const HASH = "0x" + "ab".repeat(32);
    r.fake.script.push(async (intent) => (await intent.persistBeforeBurn?.({ nonce: 9, closeIds: [1n] }), { status: "SENT", signature: HASH, bridge: { chain: "base", stage: "burn-sent", burnTxHash: HASH, amountUsdc: "0", baseAccount: "0x1646587E543bC2f63137bAa86F8598E1274aED78" } }));
    clock.ms += 10_000;
    await r.tick();
    const key = r.store.listDispatches({ account: id }).find((d) => d.bridge)!.key;
    r.fake.confirmScript.push(() => ({ status: "FAILED", endCrossing: true, error: "Base burn: dropped — the node holds nothing under the keeper's nonce 9" }));
    clock.ms += 10_000;
    await r.tick();
    const after = r.store.listDispatches({ account: id }).find((d) => d.key === key)!;
    assert.equal(after.bridge, undefined);
    assert.equal(after.sentNonce, undefined, "the closed crossing's nonce is not a lost burn");
    assert.equal(after.closeIds, undefined);
    await r.close();
  });
});

describe("review W9-R4: a deleveraging warning a person received is told, though another channel refused it", () => {
  it("a broken webhook beside a person-facing channel that delivered: the critical page goes out once, not every tick", async () => {
    const r = await rig();
    r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC); // HF 1.63
    await r.tick();
    const paged: KeeperEvent[] = [];
    const multi = new MultiNotifier(new Logger(memorySink().sink, "debug"), [
      { name: "pager", reachesAPerson: true, send: async (e) => void paged.push(e) },
      { name: "webhook", reachesAPerson: true, send: async () => { throw new Error("webhook returned 500"); } },
    ], 1_000);
    r.notifier.personReached = true;
    r.notifier.deliver = (e: KeeperEvent) => multi.deliver(e);
    r.world.deleverageMarkedAtS = r.world.nowS;
    for (let i = 0; i < 6; i++) await r.tick();
    const told = paged.filter((e) => e.kind === "escalation" && (e.reasons ?? []).some((x) => /auto-deleveraging/.test(x)));
    assert.equal(told.length, 1, `paged ${told.length} times`);
    await r.close();
  });
});

describe("VERIFIER RT-20261126-39 (triage): probes", () => {
  it("control: a reserve's borrow limit crossed with auto-deleveraging on is told once, at a healthy HF", async () => {
    const r = await rig();
    const id = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    const orig = r.world.snapshot.bind(r.world);
    const crossedAt = r.world.nowS - 10n;
    r.world.snapshot = (a: string) => {
      const s = orig(a);
      return { ...s, usdcReserve: { ...s.usdcReserve, autodeleverageEnabled: 1, borrowLimitCrossedAtS: crossedAt } };
    };
    const rep = await r.tick();
    assert.equal(rep.outcomes[0]!.valuation, "OK");
    assert.equal(rep.outcomes[0]!.fired, null);
    const told = r.notifier.events.filter((e) => e.kind === "escalation" && (e.reasons ?? []).some((x) => /USDC borrow limit was crossed/.test(x)));
    assert.equal(told.length, 1);
    await r.tick();
    assert.equal(r.notifier.events.filter((e) => e.kind === "escalation" && (e.reasons ?? []).some((x) => /USDC borrow limit was crossed/.test(x))).length, 1);
    void id;
    await r.close();
  });

  it("bypass probe: the one delivery of a deleveraging mark fails (webhook timeout) — is the owner ever told on a later tick?", async () => {
    const r = await rig();
    r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC); // HF 1.63
    await r.tick();
    let failNext = true;
    const delivered: KeeperEvent[] = [];
    const inner = r.notifier.deliver.bind(r.notifier);
    r.notifier.deliver = async (e: KeeperEvent) => {
      if (failNext && e.kind === "escalation") {
        failNext = false;
        throw new Error("notification not delivered (webhook: deadline)");
      }
      delivered.push(e);
      return inner(e);
    };
    r.world.deleverageMarkedAtS = r.world.nowS;
    for (let i = 0; i < 20; i++) await r.tick();
    const toldOwner = delivered.filter((e) => e.kind === "escalation" && (e.reasons ?? []).some((x) => /auto-deleveraging/.test(x)));
    // A fix that keeps the told mark only after a delivery would make this 1.
    // Triage fix: the probe's observation (0, the bypass) inverted to the outcome its own comment names — told exactly once.
    assert.equal(toldOwner.length, 1, "the owner is told on a later tick, once");
    await r.close();
  });

  it("probe: a marked obligation whose valuation is UNKNOWN is not reported OK — the UNKNOWN streak escalates instead", async () => {
    const r = await rig();
    r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.deleverageMarkedAtS = r.world.nowS;
    r.world.scopeAgeS = 10_000;
    const a = await r.tick();
    const b = await r.tick();
    assert.equal(a.outcomes[0]!.valuation, "UNKNOWN");
    assert.equal(b.outcomes[0]!.valuation, "UNKNOWN");
    assert.ok(r.escalations.length >= 1);
    r.world.scopeAgeS = 0;
    await r.tick();
    assert.ok(r.notifier.events.some((e) => e.kind === "escalation" && (e.reasons ?? []).some((x) => /auto-deleveraging/.test(x))), "told once valuable again");
    await r.close();
  });
});

describe("Next up 147 — Solana: a rung an observe-only process refused re-arms for a keeper; a keeper's interrupted record is left for one", () => {
  const refuseByName = (i: SolanaDispatchIntent): SolanaDispatchResult => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "REFUSED", permanent: true, reason: "observe-only mode: no KEEPER_SOLANA_KEYPAIR configured" });
  const repays = (r: Awaited<ReturnType<typeof rig>>, a: string) => r.store.listDispatches({ account: a }).filter((d) => d.rung === "repay");

  it("a repay refused in a keyless window re-arms, uncounted, once a keeper runs and the account is still under it — and never loops in the keyless process", async () => {
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    const keeperDefault = r.fake.default;
    r.fake.mode = "observe-only";
    r.fake.default = refuseByName;
    r.world.zecUsd = priceAt(between(R.repay, R.derisk));
    for (let k = 0; k < 4; k++) await r.tick();
    assert.equal(repays(r, a).length, 1, "keyless: one refusal, no re-arm loop");
    assert.match(repays(r, a)[0]!.error ?? "", /^permanent: observe-only/);
    r.fake.mode = "keeper";
    r.fake.default = keeperDefault;
    await r.tick();
    const after = repays(r, a);
    assert.equal(after.length, 2, "the keeper re-armed the rung and fired it again");
    assert.equal(after.sort((x, y) => y.seq - x.seq)[0]!.status, "CONFIRMED");
    assert.equal(r.store.getAccount(a)?.rungRefires?.repay ?? 0, 0, "uncounted: nothing was sent the first time");
    await r.close();
  });

  it("not re-armed for a keeper once the account is back above the rung", async () => {
    const r = await rig();
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    const keeperDefault = r.fake.default;
    r.fake.mode = "observe-only";
    r.fake.default = refuseByName;
    r.world.zecUsd = priceAt(between(R.repay, R.derisk));
    await r.tick();
    await r.tick();
    r.world.zecUsd = priceAt(between(R.warn, R.repay)); // above repay, inside its hysteresis
    r.fake.mode = "keeper";
    r.fake.default = keeperDefault;
    await r.tick();
    assert.equal(repays(r, a).length, 1);
    // A re-arm here would only take repay off the fired list (nothing fires above a rung), so pin the ladder itself.
    assert.ok(r.store.getAccount(a)!.ladder.fired.includes("repay"), "still fired: the re-arm waits for the account to be under the rung");
    await r.close();
  });

  it("a keeper's PENDING record that never sent (the process died first) is left for a keeper by a keyless restart — not refused, not abandoned — and a keeper then resumes it", async () => {
    const r = await rig(undefined, { dispatchDeadlineMs: 50 });
    const a = r.world.add(10n * ONE_ZEC, 3_990n * ONE_USDC);
    await r.tick();
    r.world.zecUsd = priceAt(between(R.repay, R.derisk));
    r.fake.script.push((i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : new Promise<SolanaDispatchResult>(() => {})));
    await r.tick(); // the keeper fires; its dispatch never returns (stands in for a process that died before sending)
    const rec = repays(r, a)[0]!;
    assert.equal(rec.status, "PENDING");
    assert.equal(rec.attempts, 0);
    assert.equal(rec.txHash, undefined);
    const keeperDefault = r.fake.default;
    r.fake.mode = "observe-only";
    r.fake.default = refuseByName;
    const from = r.fake.calls.length;
    for (let k = 0; k < 3; k++) await r.tick();
    assert.equal(r.fake.calls.slice(from).filter((c) => c.intent.record.key === rec.key).length, 0, "the keyless process does not ask its dispatcher to refuse it");
    const held = r.store.getDispatch(rec.key)!;
    assert.equal(held.status, "PENDING", "left as the keeper wrote it");
    assert.equal(held.attempts, 0);
    assert.equal(r.escalations.filter((e) => e.reasons.some((x) => x.includes(rec.key) && /held for one/.test(x))).length, 1, "a person is told once");
    r.fake.mode = "keeper";
    r.fake.default = keeperDefault;
    await r.tick();
    assert.ok(r.fake.calls.some((c) => c.intent.record.key === rec.key), "a keeper resumes it");
    assert.equal(r.store.getDispatch(rec.key)!.status, "CONFIRMED");
    await r.close();
  });
});
