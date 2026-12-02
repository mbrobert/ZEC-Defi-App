/**
 * Red team RT-20261126-9: K-7 (the standing grant check) was never ported from the perps keeper to the
 * Base and Solana keepers. Each reads the user's protection grant only inside a dispatch, after an acting
 * rung has fired. So while the position is healthy, nobody is told that a grant is about to lapse, or that
 * no live grant names this keeper. The first word reaches the owner at the repay rung, as a refusal. That
 * contradicts web/lib/keeper.ts:53-58 ("The keeper warns and notifies inside this window").
 *
 * Attacker: none is needed. A 30-day grant lapses on its own. Variant: a build hands out grants to a key
 * the keeper does not hold.
 *
 * Every assertion states the SAFE outcome (the keeper tells a person before any rung fires).
 * Passing = the attack fails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { Keypair, PublicKey } from "@solana/web3.js";
import { KAMINO_ZCASH_MARKET, ladderFor } from "@zyo/shared";
/** Pinned by the founder's choice (2026-12-01, Next up 39): the 1.25 floor's ladder this proof was written for (Next up 89 moved the default to 1.13). */
const HF_LADDER = ladderFor(1.25);
import { GRANT_SELECTORS, accountCreatedEvent } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { VenueReader } from "../src/services/venues.js";
import type { SolanaDispatcher } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { NULL_ORACLE, PK, SF_ONE, type GrantView, type UserAccountView } from "../src/solana/layouts.js";
import { SolanaMonitor } from "../src/solana/monitor.js";
import type { SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot } from "../src/solana/valuation.js";
import { BASE58_ID_CODEC, KeeperStore, emptyState, type KeeperStoreOptions } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEY = ("0x" + "42".repeat(32)) as Hex; // the dispatcher.test.ts test key; the mock chain is the only transport
const KEEPER = privateKeyToAccount(KEY).address;
const OTHER_KEEPER = getAddress("0x00000000000000000000000000000000000beef1") as Address;
const POOL_A = ("0x" + "aa".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const DAY = 86_400;

/** The real KeeperStore with its disk I/O stubbed out (the test writes no files). */
type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore<Id extends string = Address, Tx extends string = Hex> extends KeeperStore<Id, Tx> {
  constructor(opts: KeeperStoreOptions = {}) {
    super("/redteam-grant-standing-in-memory/store.json", opts);
    const self = this as unknown as StoreInternals;
    self.assertLockOurs = async () => {};
    self.persist = async () => {};
  }
  override async open(): Promise<void> {
    const self = this as unknown as StoreInternals;
    self.state = emptyState(this.codec);
    self.locked = true;
  }
  override async close(): Promise<void> {
    (this as unknown as StoreInternals).locked = false;
  }
}

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  failures = 0;
  readonly channels: readonly string[] = ["recording"];
  readonly hasPersonChannel = true;
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}

const MONITOR_CONFIG: MonitorConfig = {
  concurrency: 2, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, discoveryFromBlock: 0n,
  unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000,
  maxRecordStalls: 3, maxRungRefires: 2, clockDriftMaxS: 120,
};
const DISPATCH_CONFIG = {
  deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * DAY,
};

/** HealthMonitor in front of the REAL KeeperDispatcher, on MockOilskin. */
async function baseRig(hf: number, grant: (oil: MockOilskin, nowS: number) => void) {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(hf));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL_A, SQRT_P);
  oil.setPositions(ACCOUNT_A, [{ id: 1n, poolId: POOL_A }]);
  grant(oil, Number(chain.nowS));
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  const log = new Logger(memorySink().sink, "debug");
  const notifier = new RecordingNotifier();
  const now = () => new Date(Number(chain.nowS) * 1000);
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const dispatcher = new KeeperDispatcher({
    client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: null, usdc: USDC, reader, venues,
    ladder: HF_LADDER, log, config: DISPATCH_CONFIG, now, notifier,
  });
  const escalations: { account: Address; reasons: string[] }[] = [];
  const store = new MemoryStore();
  await store.open();
  const monitor = new HealthMonitor({
    reader, venues, store, ladder: HF_LADDER, dispatcher, log, config: MONITOR_CONFIG, now, notifier,
    discovery: new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
    onEscalate: (e) => escalations.push(e),
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { chain, oil, store, notifier, escalations, tick: () => monitor.tick(watchdog.beginTick()) };
}

const UNWIND = GRANT_SELECTORS["StrategyRouter.unwind"];
const aboutGrant = (r: { notifier: RecordingNotifier; escalations: { reasons: string[] }[] }) =>
  r.notifier.events.filter((e) => /grant/i.test(e.kind) || (e.reasons ?? []).some((s) => /grant/i.test(s))).length +
  r.escalations.filter((e) => e.reasons.some((s) => /grant/i.test(s))).length;
const kinds = (n: RecordingNotifier) => n.events.map((e) => e.kind).join(",") || "(nothing)";

describe("RT-20261126-9 — the Base and Solana keepers must check the grant while the position is healthy (K-7)", () => {
  it("control: at HF 1.15 the repay rung fires, the dispatch reads the grant, and 'grant-expiring' reaches a person", async () => {
    const r = await baseRig(1.15, (oil, nowS) => oil.grant(KEEPER, ROUTER, UNWIND, { expiry: nowS + 2 * DAY, allowCallback: true }));
    const rep = await r.tick();
    assert.equal(rep.outcomes[0]?.fired, "repay");
    assert.ok(r.notifier.events.some((e) => e.kind === "grant-expiring" && e.account?.toLowerCase() === ACCOUNT_A.toLowerCase()), `events: ${kinds(r.notifier)}`);
    await r.store.close();
  });

  it("(a) Base, HF 2.0, grant lapses in 2 days: the owner is warned before any rung fires", async () => {
    const r = await baseRig(2.0, (oil, nowS) => oil.grant(KEEPER, ROUTER, UNWIND, { expiry: nowS + 2 * DAY, allowCallback: true }));
    for (let i = 0; i < 2; i++) {
      const rep = await r.tick();
      assert.equal(rep.outcomes[0]?.valuation, "OK");
      assert.equal(rep.outcomes[0]?.fired, null, "precondition: no rung fires at HF 2.0");
      r.chain.nowS += 3600n;
      r.chain.blockNumber += 1800n;
    }
    assert.ok(
      r.notifier.events.some((e) => e.kind === "grant-expiring" && e.account?.toLowerCase() === ACCOUNT_A.toLowerCase()),
      `the grant lapses in 2 days and nobody was told: the keeper only reads the grant inside a dispatch (events: ${kinds(r.notifier)})`
    );
    await r.store.close();
  });

  it("(b) Base, HF 2.0, no live grant names this keeper (revoked, re-granted to another key): flagged on the first tick", async () => {
    const r = await baseRig(2.0, (oil, nowS) => {
      oil.grant(KEEPER, ROUTER, UNWIND, { expiry: nowS + 30 * DAY, allowCallback: true });
      oil.revoke(KEEPER, ROUTER, UNWIND);
      oil.grant(OTHER_KEEPER, ROUTER, UNWIND, { expiry: nowS + 30 * DAY, allowCallback: true });
    });
    const rep = await r.tick();
    assert.equal(rep.outcomes[0]?.fired, null, "precondition: no rung fires at HF 2.0");
    assert.ok(
      aboutGrant(r) > 0,
      `the account has no protection from this keeper and nobody was told until the repay rung (events: ${kinds(r.notifier)}; escalations: ${r.escalations.length})`
    );
    await r.store.close();
  });

  it("(c) Solana, HF 1.63, grant expires 60 s from now: the owner is told before any rung fires", async () => {
    const nowS = { v: 1_789_000_000n };
    const slot = { v: 447_000_000n };
    const account = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const view: UserAccountView = { owner, bump: 255, version: 1, grantEpoch: 0n, obligation: Keypair.generate().publicKey, createdSlot: slot.v, entryHfBps: 0n, baseAccount: new Uint8Array(32) };
    const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
    const zecUsd = 1000;
    const coll = 10n * 100_000_000n; // 10 ZEC
    const debt = 3_990n * 1_000_000n; // HF = 10 × 1000 × 0.65 / 3990 ≈ 1.629
    const reserve = (zec: boolean) => {
      const supply = 1_000_000n * (zec ? 100_000_000n : 1_000_000n);
      return {
        slot: slot.v, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n,
        liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? zecUsd : 1),
        mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default,
      };
    };
    const snapshot = (): SolanaSnapshot => {
      const scope = (index: number, priceUsd: number) => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: slot.v, unixTimestamp: nowS.v, priceUsd });
      return {
        slot: slot.v, nowS: nowS.v, independent: null, accountUsdc: 0n, accountZec: 0n, zecReserve: reserve(true), usdcReserve: reserve(false),
        scopeZec: scope(430, zecUsd), scopeUsdc: scope(13, 1),
        obligation: {
          slot: slot.v, stale: false, priceStatus: 63, owner: account, lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve],
          zecDepositedCtokens: coll, usdcBorrowedAmountSf: debt * SF_ONE, depositedValueSf: usdSf(10 * zecUsd), borrowFactorAdjustedDebtValueSf: usdSf(3990),
          borrowedAssetsMarketValueSf: usdSf(3990), allowedBorrowValueSf: usdSf(10 * zecUsd * 0.4), unhealthyBorrowValueSf: usdSf(10 * zecUsd * 0.65), hasDebt: true,
        },
      };
    };
    // The grant a lying RPC (RT-20261124-24) or a short signing window leaves: live, but 60 s from expiry.
    const grant: GrantView = {
      account, keeper: Keypair.generate().publicKey, version: 1, epoch: 0n, expiryTs: nowS.v + 60n, periodSecs: 86_400n, periodStartTs: nowS.v,
      repayUsdcPerPeriod: 1_000n * 1_000_000n, repayUsdcSpent: 0n, sellZecPerPeriod: 100_000_000n, sellZecSpent: 0n, maxSellSlippageBps: 100, allowedRungs: 0x0f,
    };
    let grantReads = 0;
    const reader = {
      slot: async () => slot.v,
      blockTime: async () => nowS.v,
      discover: async () => [{ account, view }],
      snapshot: async () => snapshot(),
      readUserAccount: async () => view,
      readGrant: async () => (grantReads++, grant),
    } as unknown as SolanaReader;
    const dispatched: unknown[] = [];
    const dispatcher: SolanaDispatcher = {
      dispatch: async (i) => (dispatched.push(i), { status: "FAILED", error: "the test dispatcher acts on nothing" }),
      confirm: async () => ({ status: "FAILED", error: "unused" }),
    };
    const store = new MemoryStore<string, string>({ idCodec: BASE58_ID_CODEC });
    await store.open();
    const notifier = new RecordingNotifier();
    const escalations: { reasons: string[] }[] = [];
    const monitor = new SolanaMonitor({
      reader, store, ladder: SOLANA_LADDER, dispatcher, log: new Logger(memorySink().sink, "debug", { svc: "test" }),
      config: { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2 },
      valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
      simPayer: Keypair.generate().publicKey, notifier, onEscalate: (e) => escalations.push(e),
    });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    for (let i = 0; i < 2; i++) {
      slot.v += 5n;
      nowS.v += 2n;
      const rep = await monitor.tick(watchdog.beginTick());
      assert.equal(rep.outcomes[0]?.valuation, "OK", "precondition: the Solana position values OK");
      assert.equal(rep.outcomes[0]?.fired, null, "precondition: no rung fires at HF 1.63");
    }
    assert.equal(dispatched.length, 0, "precondition: nothing was dispatched");
    assert.ok(
      aboutGrant({ notifier, escalations }) > 0,
      `the Solana grant dies in ~60 s and nobody was told: the keeper read it ${grantReads} time(s) while the position was healthy (events: ${kinds(notifier)})`
    );
    await store.close();
  });
});

