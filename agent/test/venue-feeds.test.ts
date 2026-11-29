import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, type Hex } from "viem";
import { BASE_TOKENS, CHAINLINK_FEEDS, CHAINS, ladderFor, collateralAssetsFor, resolveTokens } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { buildFeedPolicies } from "../src/engine/feeds.js";
import { FEED_AGE_FLOORS_S } from "../src/keeper.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { readTickContexts, valueAccount } from "../src/services/accountValuer.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared, venueFeedSpecsFor, venueFeedSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { VenueReader } from "../src/services/venues.js";
import { KeeperStore, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, ACCOUNT_B, CBBTC, FACTORY, OWNER_A, OWNER_B, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";
/** The 1.25 floor's ladder (1.23 / 1.16 / 1.09 / 1.05) these fixtures were written for; the shared default is the 1.13 floor's since Next up 89. */
const LADDER_125 = ladderFor(1.25);

/**
 * Next up 2 (D22), part A — the Base keeper values cbZEC.
 *
 * cbZEC is not an Aave reserve, so before this the keeper had no price for it: a cbZEC position on the
 * Morpho venue failed V2 ("no independent price feed wired") and the account sat UNKNOWN, protection
 * off. cbZEC's price source in @zyo/shared is Chainlink ZEC/USD (18 decimals, VERIFIED-BASE-FACTS
 * Addendum 21); the keeper now reads it as a FEED-ONLY price, with its own probed staleness bound, and
 * every V1–V4 rule applies unchanged.
 */

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const CBZEC = BASE_TOKENS.cbZEC.address as Address;
const ZEC_FEED = CHAINLINK_FEEDS.ZEC_USD.address as Address;
const TEN_ZEC = 10n * 10n ** 8n; // cbZEC has 8 decimals
const ZEC_USD = 700; // a test price, not a fact
const LLTV_BPS = 6_250n; // the cbZEC Morpho market's LLTV, 62.5 % (VERIFIED-BASE-FACTS Addendum 20)
const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };
/** USDC debt (raw, 6 dp) that puts 10 cbZEC at exactly `hf` on the Morpho mock. */
const zecDebtForHf = (hf: number) => BigInt(Math.round(((10 * ZEC_USD * 0.625) / hf) * 1e6));

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "venue-feeds-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const freshPath = () => join(dir, `f${++n}.json`);

/** A ZEC/USD round with 18 decimals, like the live proxy. */
function zecRound(chain: MockChain, price: number, ageS = 60n) {
  return { roundId: 500n, answer: BigInt(price) * 10n ** 18n, updatedAt: chain.nowS - ageS, answeredInRound: 500n, decimals: 18 };
}

/** cbZEC enabled on the Morpho venue, 10 cbZEC against debt at `hf`, the ZEC/USD feed served. */
function zecWorld(hf: number, setup?: (oil: MockOilskin, chain: MockChain) => void) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  oil.setEnabled(CBZEC, true);
  oil.setVenue(CBZEC, MORPHO_VENUE_ADDR);
  oil.tokenDecimals.set(CBZEC.toLowerCase(), 8);
  oil.setMorphoLltv(CBZEC, LLTV_BPS);
  oil.setMorphoPrice(CBZEC, BigInt(ZEC_USD) * 10n ** 8n);
  oil.setMorphoPosition(ACCOUNT_A, CBZEC, { collateral: TEN_ZEC, debt: zecDebtForHf(hf) });
  chain.feedOnly.set(CBZEC.toLowerCase(), {
    symbol: "cbZEC",
    asset: CBZEC,
    decimals: 8,
    liquidationThresholdBps: 0n,
    isActive: false,
    aavePrice: 0n,
    feed: ZEC_FEED,
    heartbeatS: 86_400n,
    chainlink: zecRound(chain, ZEC_USD),
  });
  setup?.(oil, chain);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 }, venueFeedSpecsFromShared());
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  const value = async (account: Address = ACCOUNT_A, params: Partial<typeof PARAMS> & { priceMaxAgeBySymbol?: Map<string, number> } = {}) => {
    const ctx = await readTickContexts({ reader, venues });
    return valueAccount({ reader, venues }, account, ctx, chain.blockNumber, { nowS: chain.nowS, ...PARAMS, ...params });
  };
  return { chain, oil, client, reader, venues, value };
}

const reasonsOf = (v: { kind: string; reasons?: string[] }) => (v.kind === "UNKNOWN" ? (v.reasons ?? []).join("; ") : "");

describe("which collateral gets a feed-only price", () => {
  it("on Base mainnet: cbZEC alone, priced by Chainlink ZEC/USD (18 decimals) — not an Aave reserve", () => {
    const specs = venueFeedSpecsFromShared();
    assert.deepEqual(
      specs.map((s) => [s.symbol, s.asset, s.feed, s.decimals]),
      [["cbZEC", CBZEC, ZEC_FEED, 8]],
    );
    for (const s of specs) assert.ok(!CHAINS[8453].aaveReserves.includes(s.symbol), `${s.symbol} is not an Aave reserve`);
  });

  it("on Base Sepolia: none — cbZEC is priced by Pyth there, which the keeper does not read, so it stays UNKNOWN", () => {
    const chain = CHAINS[84532];
    const tokens = resolveTokens(chain, { cbZEC: "0x1000000000000000000000000000000000000001", AERO: "0x1000000000000000000000000000000000000002" }, (s) => s);
    assert.deepEqual(venueFeedSpecsFor(chain, collateralAssetsFor(chain, tokens)), []);
  });
});

describe("a cbZEC position on the Morpho venue is valued", () => {
  it("OK at the feed-implied health factor (it was UNKNOWN: V2, no feed wired), from an 18-decimal feed and the 8-decimal token", async () => {
    const w = zecWorld(1.5);
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", reasonsOf(av.valuation));
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.5) < 0.01, `hf ${av.valuation.hf}`);
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    assert.ok(!ctx.reserves.has("cbZEC"), "the feed-only price does not pose as an Aave reserve context");
    assert.equal(ctx.venueFeeds.get("cbZEC")?.ok, true);
  });

  it("a stale ZEC/USD round makes the account UNKNOWN against the bound for cbZEC, and an override for cbZEC moves only cbZEC", async () => {
    const w = zecWorld(1.5, (_, chain) => {
      chain.feedOnly.get(CBZEC.toLowerCase())!.chainlink = zecRound(chain, ZEC_USD, 4n * 3600n);
    });
    const stale = await w.value();
    assert.equal(stale.valuation.kind, "UNKNOWN");
    assert.match(reasonsOf(stale.valuation), /cbZEC: feed stale/);
    const widened = await w.value(ACCOUNT_A, { priceMaxAgeBySymbol: new Map([["cbZEC", 90_000]]) });
    assert.equal(widened.valuation.kind, "OK", reasonsOf(widened.valuation));
  });

  it("a ZEC/USD feed that does not answer: the cbZEC account is UNKNOWN, a cbBTC account in the same tick is still OK", async () => {
    const w = zecWorld(1.5, (_, chain) => {
      chain.feedOnly.get(CBZEC.toLowerCase())!.chainlink = null; // the feed reverts
      cbBtcPosition(chain, ACCOUNT_B, debtForHf(2.0));
    });
    const zec = await w.value(ACCOUNT_A);
    assert.equal(zec.valuation.kind, "UNKNOWN");
    assert.match(reasonsOf(zec.valuation), /cbZEC: no independent price feed/);
    const btc = await w.value(ACCOUNT_B);
    assert.equal(btc.valuation.kind, "OK", reasonsOf(btc.valuation));
  });

  it("a ZEC/USD price far below the market oracle's is acted on at the pessimist's figure (the V4 band, unchanged)", async () => {
    const w = zecWorld(1.72, (_, chain) => {
      chain.feedOnly.get(CBZEC.toLowerCase())!.chainlink = zecRound(chain, 440); // the keeper's feed says 440, the venue still 700
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", reasonsOf(av.valuation));
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.72 * (440 / 700)) < 0.01, `hf ${av.valuation.hf}`);
  });
});

describe("the staleness bound for ZEC/USD has a floor", () => {
  // ZEC/USD publishes on 0.5 % moves only and has never shown a heartbeat (VERIFIED-BASE-FACTS): a busy day
  // of ~15-minute gaps would probe to a bound under an hour, and a quiet afternoon would then make every
  // cbZEC account UNKNOWN. The founder's floor (2026-11-26) is D21's 90,000 s.
  const OPTS = { fallbackMaxAgeS: 3 * 3600, minMaxAgeS: 300, slack: 2, rounds: 120, minWindowS: 24 * 3600, floorsS: FEED_AGE_FLOORS_S };
  const busyDay = (w: ReturnType<typeof zecWorld>) => {
    const r = w.chain.feedOnly.get(CBZEC.toLowerCase())!;
    r.heartbeatS = 900n; // a deviation-driven gap every 15 minutes, all day
  };

  it("a busy day probes to under an hour; the floor holds the bound at 90,000 s", async () => {
    const w = zecWorld(1.5, (_, chain) => busyDay({ chain } as ReturnType<typeof zecWorld>));
    const unfloored = await buildFeedPolicies(w.reader, venueFeedSpecsFromShared(), w.chain.nowS, { ...OPTS, floorsS: undefined });
    assert.equal(unfloored[0].source, "probe");
    assert.ok(unfloored[0].maxAgeS < 3600, `probed ${unfloored[0].maxAgeS}`);
    const rows = await buildFeedPolicies(w.reader, venueFeedSpecsFromShared(), w.chain.nowS, OPTS);
    assert.equal(FEED_AGE_FLOORS_S.cbZEC, 90_000);
    assert.equal(rows[0].symbol, "cbZEC");
    assert.equal(rows[0].source, "floor");
    assert.equal(rows[0].maxAgeS, 90_000);
  });

  it("a quiet 5-hour stretch after that busy day leaves the cbZEC account valued, not UNKNOWN", async () => {
    const w = zecWorld(1.5);
    const stale5h = await w.value(ACCOUNT_A, { priceMaxAgeBySymbol: new Map([["cbZEC", 90_000]]) });
    assert.equal(stale5h.valuation.kind, "OK");
    w.chain.feedOnly.get(CBZEC.toLowerCase())!.chainlink = zecRound(w.chain, ZEC_USD, 5n * 3600n);
    const quiet = await w.value(ACCOUNT_A, { priceMaxAgeBySymbol: new Map([["cbZEC", 90_000]]) });
    assert.equal(quiet.valuation.kind, "OK", reasonsOf(quiet.valuation));
  });

  it("an operator override still wins over the floor; the floor touches no other feed", async () => {
    const w = zecWorld(1.5);
    const rows = await buildFeedPolicies(w.reader, [...reserveSpecsFromShared(), ...venueFeedSpecsFromShared()], w.chain.nowS, { ...OPTS, overrides: { cbZEC: 7200 } });
    assert.equal(rows.find((r) => r.symbol === "cbZEC")?.maxAgeS, 7200);
    assert.equal(rows.find((r) => r.symbol === "cbZEC")?.source, "override");
    for (const r of rows.filter((r) => r.symbol !== "cbZEC")) assert.notEqual(r.source, "floor", r.symbol);
  });
});

// ---------------------------------------------------------------------------
// The ladder runs for a cbZEC account.
// ---------------------------------------------------------------------------

class FakeDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as Hex };
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

export const MONITOR_CONFIG: MonitorConfig = {
  concurrency: 2,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: 0n,
  unknownEscalationStreak: 2,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 5_000,
  maxRecordStalls: 3,
  maxRungRefires: 2,
  clockDriftMaxS: 120,
};

describe("rungs fire on a cbZEC Morpho position", () => {
  it("HF 1.15 fires `repay` against the cbZEC valuation; nothing is escalated as UNKNOWN", async () => {
    const w = zecWorld(1.15);
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    w.chain.emitAccountCreated(OWNER_B, ACCOUNT_B, 2n);
    const store = new KeeperStore(freshPath());
    await store.open();
    const dispatcher = new FakeDispatcher();
    const escalations: unknown[] = [];
    const monitor = new HealthMonitor({
      reader: w.reader,
      venues: w.venues,
      discovery: new AccountDiscovery(w.client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
      store,
      ladder: LADDER_125,
      dispatcher,
      log: new Logger(memorySink().sink, "debug"),
      config: MONITOR_CONFIG,
      now: () => new Date(Number(w.chain.nowS) * 1000),
      onEscalate: (e) => escalations.push(e),
    });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    const rep = await monitor.tick(watchdog.beginTick());
    const a = rep.outcomes.find((o) => o.account.toLowerCase() === ACCOUNT_A.toLowerCase());
    assert.equal(a?.valuation, "OK");
    assert.equal(a?.fired, "repay");
    assert.equal(dispatcher.calls[0]?.record.action, "repay");
    assert.equal(dispatcher.calls[0]?.valuation?.dominantCollateral.symbol, "cbZEC");
    assert.equal(dispatcher.calls[0]?.valuation?.dominantCollateral.liquidationThresholdBps, LLTV_BPS);
    assert.equal(escalations.length, 0);
    await store.close();
  });
});
