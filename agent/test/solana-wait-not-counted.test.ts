/**
 * RT-20261203-2 regression: the Solana keeper's own pre-send waits are not attempts.
 *
 * `planProtect` answers a sale that only WAITS — klend's TWAP price bits clear, Kamino's ZEC withdrawal cap full, the
 * sell budget's period — with `waitOrSpendIdle`, which used to return `{ kind: "refused", permanent: false }` with no
 * wait marker. The dispatcher passed it on as a bare REFUSED, and the monitor counts every REFUSED that is not
 * `waiting` (monitor.ts recordResult): a de-risk rung was ABANDONED after `maxDispatchAttempts` ticks (5 x 30 s by
 * default) of a wait and was never re-armed this episode (`reArmIneffective` re-arms only CONFIRMED records). The
 * rung's protection was lost until HF recovered to its disarm level.
 *
 * The fix marks `waitOrSpendIdle`'s refusal `waiting: true`; the dispatcher carries it, and the monitor neither counts
 * it nor abandons the record, which is resumed every tick and acts once the state clears. A refusal that is a REAL
 * failure (`refuseOrSpendIdle`, e.g. an Obsolete USDC reserve makes every sale impossible) is still counted and the
 * record is still ABANDONED at the attempt budget — both sides of the line are pinned here.
 *
 * Real SolanaMonitor + real KeeperSolanaDispatcher + real store, over a fake Kamino world.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { HF_LADDER, KAMINO_ZCASH_MARKET, rungById } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import { KeeperSolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER, rungIndexOf } from "../src/solana/keeper.js";
import { NULL_ORACLE, OILSKIN_ERRORS, PK, RESERVE_LEN, SF_ONE, ata, type GrantView, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor, type SolanaMonitorConfig } from "../src/solana/monitor.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot, SolanaValuationParams } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), ".solana-wait-not-counted");
before(async () => {
  await mkdir(DIR, { recursive: true });
});
after(async () => {
  await rm(DIR, { recursive: true, force: true });
});
let n = 0;

const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const DEBT = 3_990n * ONE_USDC;
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const derisk = rungById("derisk");
const emergency = rungById("emergency");
/** A ZEC price that puts 10 ZEC against 3,990 USDC between the de-risk and emergency rungs (floor ladder). */
const P_DERISK = (((derisk.hf + emergency.hf) / 2) * 3_990) / (10 * LT);
const CAP = 3_000n * ONE_ZEC; // VERIFIED-SOLANA-FACTS Addendum 12: 3,000 ZEC per 86,400 s
const INTERVAL = 86_400n;

class World {
  slot = 447_000_000n;
  nowS = 1_789_000_000n;
  /** ZEC withdrawn from the reserve this interval (klend `current_total`). */
  capUsed = 0n;
  capStart = this.nowS - 100n;
  /** 63 = every check; 63 - 4 - 8 = the two TWAP bits clear (a lagging TWAP). */
  zecPriceStatus = 63;
  /** klend reserve status: 0 Active, 1 Obsolete. Obsolete USDC beside Active ZEC refuses every sale (a real failure). */
  usdcStatus = 0;
  /** RT-20261203-15: USDC spent from the grant's repay budget this period. */
  repaySpent = 0n;
  /** RT-20261203-15: the grant period's start; `grantRemaining` resets the budgets once `nowS >= start + periodSecs`. */
  periodStartTs = this.nowS;
  /** RT-20261203-15: when set, the protect transaction's simulation refuses with this IDL error name. */
  simulateRefusal: string | null = null;
  readonly account = Keypair.generate().publicKey;
  readonly keeper = Keypair.generate();
  readonly view: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: Keypair.generate().publicKey, createdSlot: this.slot, entryHfBps: 0n, baseAccount: new Uint8Array(32) };
  advance(): void {
    this.slot += 75n;
    this.nowS += 30n; // one health poll (config.ts healthPollMs 30,000)
  }
  private reserve(zec: boolean): ReserveView {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return {
      slot: this.slot, stale: false, priceStatus: zec ? this.zecPriceStatus : 63, status: zec ? 0 : this.usdcStatus, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n,
      liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? P_DERISK : 1),
      mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices),
      scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE,
      farmCollateral: PublicKey.default, farmDebt: PublicKey.default,
      ...(zec ? { depositWithdrawalCap: { configCapacity: CAP, currentTotal: this.capUsed, lastIntervalStartTimestamp: this.capStart, configIntervalLengthSeconds: INTERVAL } } : {}),
    };
  }
  snapshot(): SolanaSnapshot {
    const collateralZec = 10n * ONE_ZEC;
    const collateralUsd = 10 * P_DERISK;
    const debtUsd = Number(DEBT) / 1e6;
    const obligation: ObligationView = {
      slot: this.slot, stale: false, priceStatus: 63, owner: this.account, lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve],
      zecDepositedCtokens: collateralZec, usdcBorrowedAmountSf: DEBT * SF_ONE, depositedValueSf: usdSf(collateralUsd), borrowFactorAdjustedDebtValueSf: usdSf(debtUsd),
      borrowedAssetsMarketValueSf: usdSf(debtUsd), allowedBorrowValueSf: usdSf(collateralUsd * 0.4), unhealthyBorrowValueSf: usdSf(collateralUsd * LT), hasDebt: true,
    };
    const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: this.slot, unixTimestamp: this.nowS, priceUsd });
    return { slot: this.slot, nowS: this.nowS, obligation, zecReserve: this.reserve(true), usdcReserve: this.reserve(false), scopeZec: scope(430, P_DERISK), scopeUsdc: scope(13, 1), independent: null, accountUsdc: 0n, accountZec: 0n };
  }
  reader(): SolanaReader {
    // Built per call, so a test can spend the budget (RT-20261203-15) or roll the period between ticks.
    const grant = (): GrantView => ({ account: this.account, keeper: this.keeper.publicKey, version: 1, epoch: 0n, expiryTs: this.nowS + 30n * 86_400n, periodSecs: 86_400n, periodStartTs: this.periodStartTs, repayUsdcPerPeriod: 10_000n * ONE_USDC, repayUsdcSpent: this.repaySpent, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs: 0b1111 });
    return {
      slot: async () => this.slot,
      blockTime: async () => this.nowS,
      discover: async (): Promise<DiscoveredSolanaAccount[]> => [{ account: this.account, view: this.view }],
      readAccount: async () => this.view,
      snapshot: async () => this.snapshot(),
      readGrant: async () => grant(),
      tokenBalance: async () => 5_000n * ONE_USDC,
    } as unknown as SolanaReader;
  }
}

const CONFIG: SolanaMonitorConfig = { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 5, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 };
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

async function rig() {
  const world = new World();
  const store = new KeeperStore<string, string>(join(DIR, `s${++n}.json`), { idCodec: BASE58_ID_CODEC });
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug", { svc: "rt" });
  const connection = {
    // readReserveOracles: both reserves owned by klend, every oracle field empty (Scope only)
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(() => ({ owner: PK.klend, data: new Uint8Array(RESERVE_LEN) })),
    // The keeper's own token accounts exist: a protect names them, and a missing one makes the dispatcher create it in
    // its own transaction (before the protect simulation these tests need to reach).
    getAccountInfo: async (address: PublicKey) => {
      for (const mint of [PK.usdcMint, PK.zecMint]) {
        if (!address.equals(ata(world.keeper.publicKey, mint))) continue;
        const data = new Uint8Array(165);
        data.set(new PublicKey(mint).toBuffer().subarray(0, 32), 0);
        data.set(world.keeper.publicKey.toBuffer().subarray(0, 32), 32);
        return { owner: PK.tokenProgram, data, lamports: 1, executable: false };
      }
      return null;
    },
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    // RT-20261203-15: the second half of the budget wait — a plan that sized correctly still loses a race on chain and
    // klend's budget counter refuses it. `simulateRefusal` names the IDL error the program returns.
    simulateTransaction: async () =>
      world.simulateRefusal
        ? { value: { err: { InstructionError: [0, { Custom: 6018 }] }, logs: [`Program log: Error Code: ${world.simulateRefusal}. Error Number: 6018.`] } }
        : { value: { err: null, logs: [] } },
  } as never;
  const dispatcher = new KeeperSolanaDispatcher({
    connection, reader: world.reader(), programId: Keypair.generate().publicKey, keeper: world.keeper,
    rungs: HF_LADDER.map((r, id) => ({ id, disarmHf: r.disarmHf })), rungIndex: rungIndexOf, valuationParams: PARAMS,
    saleDiscountBps: 0, keeperMaxSaleUsdc: 5_000n * ONE_USDC, planMarginBps: 50, confirmTimeoutMs: 2_000, idlErrors: OILSKIN_ERRORS, log,
    pair: null, baseBurner: null, attestation: null,
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new SolanaMonitor({ reader: world.reader(), store, ladder: SOLANA_LADDER, dispatcher, log, config: CONFIG, valuationParams: PARAMS, simPayer: world.keeper.publicKey, keeper: world.keeper.publicKey, now: () => new Date(Number(world.nowS) * 1000) });
  const tick = async () => {
    world.advance();
    return monitor.tick(watchdog.beginTick());
  };
  const deriskRecords = () => store.listDispatches().filter((d) => d.rung === "derisk");
  const salePlanned = () => (sink.lines as string[]).some((l) => /"msg":"plan"/.test(l) && /"kind":"sale"/.test(l));
  const only = () => {
    const recs = deriskRecords();
    assert.equal(recs.length, 1, `exactly one de-risk record, not ${recs.length}`);
    return recs[0]!;
  };
  return { world, store, tick, deriskRecords, only, salePlanned, lines: sink.lines as string[], close: () => store.close() };
}

describe("RT-20261203-2: a rung that only waits for state is not charged an attempt", () => {
  it("CONTROL: with every check whole the de-risk rung fires and the keeper plans its sale", async () => {
    const r = await rig();
    try {
      await r.tick();
      assert.equal(r.deriskRecords().length, 1, "the de-risk rung fired");
      assert.ok(r.salePlanned(), "with no check clear the keeper plans a sale");
    } finally {
      await r.close();
    }
  });

  it("a TWAP that lags spot for the default 5 x 30 s windows leaves the rung waiting, and it sells once the TWAP catches up", async () => {
    const r = await rig();
    try {
      r.world.zecPriceStatus = 63 - 4 - 8; // RT-20261126-21's trigger: the two TWAP bits clear, the price still liquidates
      // The default attempt budget (maxDispatchAttempts = 5) of 30 s polls: before the fix, tick 5 ABANDONS the record.
      for (let i = 0; i < 5; i++) await r.tick();
      let rec = r.only();
      assert.notEqual(rec.status, "ABANDONED", `a wait must not abandon the de-risk rung (${rec.status} attempts=${rec.attempts})`);
      assert.equal(rec.status, "REFUSED", "the rung is held as a refusal while the checks are clear");
      assert.equal(rec.attempts, 0, "the keeper's own wait is not a failed attempt");
      // Two ticks past the old threshold: still waiting, still uncounted, the same one record.
      for (let i = 0; i < 2; i++) await r.tick();
      rec = r.only();
      assert.equal(rec.status, "REFUSED", "still waiting after the old abandon threshold");
      assert.equal(rec.attempts, 0, "still uncounted");
      assert.ok(!r.salePlanned(), "no sale while a klend check is clear");
      // The TWAP catches up: the same record plans the sale it was waiting to make.
      r.world.zecPriceStatus = 63;
      await r.tick();
      assert.ok(r.salePlanned(), "the de-risk sale goes once every klend check is whole again");
      assert.notEqual(r.only().status, "REFUSED", "the record moved on to act instead of sitting as a wait");
    } finally {
      await r.close();
    }
  });

  it("Kamino's ZEC withdrawal cap being full is the same wait — held, uncounted, and sold when the interval resets", async () => {
    const r = await rig();
    try {
      r.world.capUsed = CAP; // an outsider's (net) withdrawals fill this interval; deposits subtract, so it returns
      for (let i = 0; i < 7; i++) await r.tick();
      let rec = r.only();
      assert.equal(rec.status, "REFUSED", `the cap is a wait, not a failure (${rec.status})`);
      assert.equal(rec.attempts, 0, "the cap wait is not a failed attempt");
      r.world.capUsed = 0n;
      r.world.capStart = r.world.nowS + 1n;
      r.world.nowS += INTERVAL;
      await r.tick();
      assert.ok(r.salePlanned(), "the sale goes once the interval resets");
      assert.notEqual(r.only().status, "REFUSED", "the record acts instead of waiting");
    } finally {
      await r.close();
    }
  });

  it("both sides of the line: a genuinely failing rung is STILL abandoned after its real attempt budget", async () => {
    const r = await rig();
    try {
      // klend marked the USDC reserve Obsolete beside an Active ZEC reserve: every sale is impossible and a repay is
      // the only route — a real failure, not a state that time clears. With no idle USDC the rung cannot act.
      r.world.usdcStatus = 1;
      for (let i = 0; i < 5; i++) await r.tick();
      const rec = r.only();
      assert.equal(rec.status, "ABANDONED", `a genuine repeated failure is still abandoned (${rec.status} attempts=${rec.attempts})`);
      assert.equal(rec.attempts, CONFIG.maxDispatchAttempts, "abandoned at the real attempt budget");
      assert.ok(!r.salePlanned(), "no sale was possible");
    } finally {
      await r.close();
    }
  });
});

describe("RT-20261203-15: an exhausted grant budget is a period-reset wait, not an attempt", () => {
  it("planProtect's exhausted repay budget holds the rung through the old abandon threshold, and it acts when the period rolls", async () => {
    const r = await rig();
    try {
      r.world.repaySpent = 10_000n * ONE_USDC; // the grant's whole repay budget is spent this period
      // The default attempt budget (maxDispatchAttempts = 5) of 30 s polls: before the fix, tick 5 ABANDONS the record.
      for (let i = 0; i < 5; i++) await r.tick();
      let rec = r.only();
      assert.notEqual(rec.status, "ABANDONED", `a period-reset wait must not abandon the de-risk rung (${rec.status} attempts=${rec.attempts})`);
      assert.equal(rec.status, "REFUSED", "the rung is held as a refusal while the budget is spent");
      assert.equal(rec.attempts, 0, "the budget wait is not a failed attempt");
      // Two ticks past the old threshold: still waiting, still uncounted.
      for (let i = 0; i < 2; i++) await r.tick();
      rec = r.only();
      assert.equal(rec.status, "REFUSED", "still waiting after the old abandon threshold");
      assert.equal(rec.attempts, 0, "still uncounted");
      // The grant's period rolls: its spend resets, and the same record plans the protection it was waiting to make.
      r.world.repaySpent = 0n;
      await r.tick();
      assert.ok(r.salePlanned(), "the de-risk sale goes once the repay budget is back");
      assert.notEqual(r.only().status, "REFUSED", "the record moved on to act instead of sitting as a wait");
    } finally {
      await r.close();
    }
  });

  it("klend's RepayBudgetExceeded at simulation is the same wait — held, not charged, not abandoned", async () => {
    const r = await rig();
    try {
      // The plan sizes within the budget the keeper read; the program's own counter refuses it at run time (a race with
      // another spender, or a floor/rounding difference). The budget clears when the grant's period rolls.
      r.world.simulateRefusal = "RepayBudgetExceeded";
      for (let i = 0; i < 6; i++) await r.tick();
      const rec = r.only();
      assert.notEqual(rec.status, "ABANDONED", `a program budget wait must not abandon the de-risk rung (${rec.status} attempts=${rec.attempts})`);
      assert.equal(rec.status, "REFUSED", "the rung is held as a refusal while the program's budget is spent");
      assert.equal(rec.attempts, 0, "the program budget wait is not a failed attempt");
    } finally {
      await r.close();
    }
  });
});
