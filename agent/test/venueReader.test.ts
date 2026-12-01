import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { COLLATERAL_ASSETS, ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS, accountCreatedEvent } from "../src/abi/oilskin.js";
import { KeeperDispatcher, usdcNeededFor } from "../src/dispatch/keeperDispatcher.js";
import { valuationForWithdraw } from "../src/engine/venueValuation.js";
import type { KeeperEvent } from "../src/notify/notifier.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { readTickContexts, valueAccount } from "../src/services/accountValuer.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { VenueReader } from "../src/services/venues.js";
import { KeeperStore, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, ACCOUNT_B, CBBTC, FACTORY, OWNER_A, USDC, WETH, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { AAVE_VENUE_ADDR, DEAD_VENUE_ADDR, MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";
/** The 1.25 floor's ladder (1.23 / 1.16 / 1.09 / 1.05) these fixtures were written for; the shared default is the 1.13 floor's since Next up 89. */
const LADDER_125 = ladderFor(1.25);

/**
 * Audit wave 2, M-HIGH-2 — the venue-aware reader and valuation, end to end over the mock chain.
 *
 * Before this the keeper valued every account through the Aave pool only: a position on the
 * Morpho venue after `acceptVenue` was NO_DEBT, no rung fired, and the dashboard said "active".
 * Every test here pins one of the brief's requirements:
 *   • the Aave path is unchanged (NO_DEBT / OK exactly as before, now with a venue cross-check);
 *   • a Morpho venue position is read through ICollateralVenue, is NOT NO_DEBT, and rungs fire;
 *   • the venue's health factor is accepted only when the keeper's own Chainlink feeds agree —
 *     a PRICE disagreement beyond ORACLE_DEVIATION_BPS is acted on at the PESSIMISTIC health and
 *     never trusted at the optimist's figure; a withdraw treats it as UNKNOWN (RISKS §8 residual (b),
 *     policy 2026-09-10);
 *   • Aave debt behind a Morpho pointer (previousVenues, the M-HIGH-1 class) is still seen;
 *   • anything unreadable fails closed.
 */

const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const ONE_BTC = 100_000_000n;
const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };
/** USDC debt (raw, 6 dp) that puts 1 cbBTC at exactly `hf` on the Morpho mock (price 79,600, LLTV 86 %). */
const morphoDebtForHf = (hf: number) => BigInt(Math.round(((79_600 * 0.86) / hf) * 1e6));

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "venue-reader-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const freshPath = () => join(dir, `v${++n}.json`);

function world(setup?: (oil: MockOilskin, chain: MockChain) => void) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  setup?.(oil, chain);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  const value = async (account: Address = ACCOUNT_A) => {
    const ctx = await readTickContexts({ reader, venues });
    return valueAccount({ reader, venues }, account, ctx, chain.blockNumber, { nowS: chain.nowS, ...PARAMS });
  };
  return { chain, oil, client, reader, venues, value };
}

/** Puts cbBTC on the Morpho venue (Aave remembered as previous) with 1 cbBTC against `debt` USDC there. */
function morphoWorld(hf: number, setup?: (oil: MockOilskin, chain: MockChain) => void) {
  return world((oil, chain) => {
    oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
    oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(hf) });
    setup?.(oil, chain);
  });
}

describe("venue-aware valuation — the Aave path is unchanged", () => {
  it("an empty account is NO_DEBT, and the Aave venue's own answers agree with the pool (the cross-check)", async () => {
    const w = world();
    const av = await w.value(ACCOUNT_B);
    assert.equal(av.valuation.kind, "NO_DEBT");
    assert.equal(av.aave.kind, "NO_DEBT");
    assert.ok(av.venues);
    assert.equal(av.venues!.length, 1);
    assert.equal(av.venues![0].kind, "aave");
    assert.equal(av.venues![0].venue.toLowerCase(), AAVE_VENUE_ADDR.toLowerCase());
    assert.equal(av.venues![0].valuation.kind, "NO_DEBT");
  });

  it("slice C: a Morpho venue left with one unit of USDC (rounding) is NO_DEBT, not a book to protect; 101 units is a book", async () => {
    const w = morphoWorld(1.72, (oil) => oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: 1n }));
    const av = await w.value();
    assert.equal(av.valuation.kind, "NO_DEBT", `kind ${av.valuation.kind}${av.valuation.kind === "UNKNOWN" ? `: ${av.valuation.reasons.join("; ")}` : ""}`);
    const morpho = av.venues!.find((v) => v.kind !== "aave")!;
    assert.equal(morpho.valuation.kind, "NO_DEBT");
    const w2 = morphoWorld(1.72, (oil) => oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: 101n }));
    const av2 = await w2.value();
    assert.equal(av2.valuation.kind, "OK", "one unit above the threshold is a (very healthy) book");
  });

  it("1 cbBTC against USDC on Aave is OK at the same health factor as before", async () => {
    const w = world((_, chain) => cbBtcPosition(chain, ACCOUNT_A, debtForHf(2.0)));
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind !== "OK") return;
    assert.ok(Math.abs(av.valuation.hf - 2.0) < 1e-6, String(av.valuation.hf));
    assert.equal(av.valuation.dominantCollateral.symbol, "cbBTC");
    assert.equal(av.venues![0].valuation.kind, "OK");
  });

  it("V3: an 'Aave' venue whose healthFactor does not reproduce the pool's is UNKNOWN — it is not reading the pool this keeper reads", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.3));
      oil.overrideVenueAnswer(AAVE_VENUE_ADDR, "healthFactor", 5n * 10n ** 18n);
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "UNKNOWN");
    assert.equal(av.aave.kind, "OK", "the pool itself is fine — the venue is the liar");
    if (av.valuation.kind === "UNKNOWN") assert.match(av.valuation.reasons.join("\n"), /V3 aave venue .* healthFactor .* ≠ pool HF/);
  });

  it("no VenueReader (no router configured) → the Aave verdict alone, venues null, exactly the old behaviour", async () => {
    const w = world((_, chain) => cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.3)));
    const ctx = await readTickContexts({ reader: w.reader, venues: null });
    assert.equal(ctx.venues, null);
    const av = await valueAccount({ reader: w.reader, venues: null }, ACCOUNT_A, ctx, w.chain.blockNumber, { nowS: w.chain.nowS, ...PARAMS });
    assert.equal(av.venues, null);
    assert.equal(av.valuation.kind, "OK");
  });
});

describe("M-HIGH-2 — a Morpho venue position is read through ICollateralVenue", () => {
  it("1 cbBTC against USDC on the Morpho venue is OK at LLTV / LTV = 1.72, NOT NO_DEBT; the Aave pool alone says NO_DEBT", async () => {
    const w = morphoWorld(1.72);
    const av = await w.value();
    assert.equal(av.aave.kind, "NO_DEBT", "this is the blind spot: the pool sees nothing");
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind !== "OK") return;
    assert.ok(Math.abs(av.valuation.hf - 1.72) < 1e-4, String(av.valuation.hf));
    assert.equal(av.valuation.dominantCollateral.symbol, "cbBTC");
    assert.equal(av.valuation.dominantCollateral.liquidationThresholdBps, 8600n, "the venue's LLTV, read live");
    assert.equal(av.valuation.debt.length, 1);
    assert.equal(av.valuation.debt[0].asset.toLowerCase(), USDC.toLowerCase());
    assert.equal(av.valuation.debt[0].amount, morphoDebtForHf(1.72), "the venue's own debt(account, USDC), in USDC units");
    const morpho = av.venues!.find((v) => v.kind === "other")!;
    assert.equal(morpho.venue.toLowerCase(), MORPHO_VENUE_ADDR.toLowerCase());
    assert.deepEqual(morpho.assets, ["cbBTC"]);
    assert.equal(morpho.valuation.kind, "OK");
    const aave = av.venues!.find((v) => v.kind === "aave")!;
    assert.deepEqual(aave.assets, ["cbBTC", "WETH", "cbZEC"], "the Aave venue stays on cbBTC's list as a previous venue");
    assert.equal(aave.valuation.kind, "NO_DEBT");
  });

  it("the worst venue wins: Aave HF 2.0 and Morpho HF 1.3 → 1.3 with Morpho's shares; the other way round → Aave's 1.3", async () => {
    const w1 = morphoWorld(1.3, (_, chain) => cbBtcPosition(chain, ACCOUNT_A, debtForHf(2.0)));
    const a1 = await w1.value();
    assert.equal(a1.valuation.kind, "OK");
    if (a1.valuation.kind === "OK") {
      assert.ok(Math.abs(a1.valuation.hf - 1.3) < 1e-4, String(a1.valuation.hf));
      assert.equal(a1.valuation.dominantCollateral.liquidationThresholdBps, 8600n, "sized against the Morpho market");
    }
    const w2 = morphoWorld(2.0, (_, chain) => cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.3)));
    const a2 = await w2.value();
    assert.equal(a2.valuation.kind, "OK");
    if (a2.valuation.kind === "OK") {
      assert.ok(Math.abs(a2.valuation.hf - 1.3) < 1e-6, String(a2.valuation.hf));
      assert.equal(a2.valuation.dominantCollateral.liquidationThresholdBps, 7800n, "sized against Aave");
    }
  });

  it("two Morpho markets: the venue's worst-market HF sits inside the feed-implied band [min_i a_i/D, Σa_i/D] and is accepted", async () => {
    const w = world((oil) => {
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(1.3) }); // HF 1.30
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 10n * 10n ** 18n, debt: 5_000_000_000n }); // 24,534 × 0.86 / 5,000 = 4.22
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind === "OK") {
      assert.ok(Math.abs(av.valuation.hf - 1.3) < 1e-4, `worst market ${av.valuation.hf}`);
      assert.equal(av.valuation.collateral.length, 2);
    }
  });
});

describe("disagreement between the venue and the keeper's feeds — residual (b) policy (2026-09-10)", () => {
  /** 1.72 at the venue's 79,600 becomes this at the feed's 50,000: the pessimistic figure both directions land on. */
  const PESSIMISTIC = 1.72 * (50_000 / 79_600);
  const REPAY_DISARM = LADDER_125.find((r) => r.id === "repay")!.disarmHf;

  it("V4: the venue's oracle says HF 1.72 while the keeper's cbBTC/USD feed implies 1.08 → OK at the PESSIMISTIC 1.08, flagged venue-optimistic; a withdraw is UNKNOWN", async () => {
    const w = morphoWorld(1.72, (_, chain) => {
      // Morpho's cbBTC market prices with BTC/USD; the keeper's independent view is cbBTC/USD. Here
      // they split by far more than ORACLE_DEVIATION_BPS — a depeg the venue cannot see (RISKS.md §8).
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 50_000_00000000n;
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", av.valuation.kind === "UNKNOWN" ? av.valuation.reasons.join("; ") : "");
    if (av.valuation.kind !== "OK") return;
    assert.ok(Math.abs(av.valuation.hf - PESSIMISTIC) < 0.01, `pessimistic HF expected ≈ ${PESSIMISTIC.toFixed(3)}, got ${av.valuation.hf}`);
    assert.equal(av.valuation.oracleDisagreement?.direction, "venue-optimistic");
    assert.match(av.valuation.oracleDisagreement!.reasons.join("\n"), /V4 venue .* above the feed-implied ceiling/);
    assert.equal(av.oracleDisagreements.length, 1);
    // Sized against the pessimistic health: at the venue's own 1.72 nothing would be needed to reach the repay rung's disarm.
    const needed = usdcNeededFor(av.valuation, REPAY_DISARM, USDC);
    assert.ok(needed !== null && needed > 0n, `a real repay is sized, got ${needed}`);
    // Anything that would withdraw collateral sees UNKNOWN.
    const forWithdraw = valuationForWithdraw(av);
    assert.equal(forWithdraw.kind, "UNKNOWN");
    if (forWithdraw.kind === "UNKNOWN") assert.match(forWithdraw.reasons.join("\n"), /withdraw refused/);
  });

  it("V4: the venue's oracle is the pessimist (HF 1.08) while the feed implies 1.72 → OK at the venue's own 1.08, flagged venue-pessimistic; a withdraw is UNKNOWN", async () => {
    const w = morphoWorld(1.72, (oil) => oil.setMorphoPrice(CBBTC, 50_000_00000000n));
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", av.valuation.kind === "UNKNOWN" ? av.valuation.reasons.join("; ") : "");
    if (av.valuation.kind !== "OK") return;
    assert.ok(Math.abs(av.valuation.hf - PESSIMISTIC) < 0.01, `the venue's own HF, got ${av.valuation.hf}`);
    assert.equal(av.valuation.oracleDisagreement?.direction, "venue-pessimistic");
    assert.match(av.valuation.oracleDisagreement!.reasons.join("\n"), /V4 venue .* below the feed-implied floor/);
    const needed = usdcNeededFor(av.valuation, REPAY_DISARM, USDC);
    assert.ok(needed !== null && needed > 0n, `a real repay is sized, got ${needed}`);
    assert.equal(valuationForWithdraw(av).kind, "UNKNOWN");
  });

  it("no disagreement: valuationForWithdraw is the plain verdict, and nothing is flagged", async () => {
    const av = await morphoWorld(1.72).value();
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind === "OK") assert.equal(av.valuation.oracleDisagreement, undefined);
    assert.equal(av.oracleDisagreements.length, 0);
    assert.equal(valuationForWithdraw(av), av.valuation);
  });

  it("a small basis between the venue's oracle and the feed (cbBTC/USD vs BTC/USD) is inside the bound and accepted", async () => {
    // 79,630.89 (cbBTC/USD) vs 79,593.77 (BTC/USD), VERIFIED-BASE-FACTS 2026-09-05: ≈ 4.7 bps apart.
    const w = morphoWorld(1.72, (oil, chain) => {
      oil.setMorphoPrice(CBBTC, 79_593_77000000n);
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 79_630_89000000n;
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
  });

  it("V2: a stale cbBTC feed makes the Morpho position UNKNOWN even though the venue itself answers", async () => {
    const w = morphoWorld(1.72, (_, chain) => {
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.updatedAt = chain.nowS - 100_000n;
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "UNKNOWN");
    if (av.valuation.kind === "UNKNOWN") assert.match(av.valuation.reasons.join("\n"), /V2 venue .* cbBTC: feed stale/);
  });

  it("V4: Morpho's 'my oracle is unreadable' answer (HF 0 with collateral, M-MED-2) is UNKNOWN, not a rung at 0", async () => {
    const w = morphoWorld(1.72, (oil) => oil.overrideVenueAnswer(MORPHO_VENUE_ADDR, "healthFactor", 0n));
    const av = await w.value();
    assert.equal(av.valuation.kind, "UNKNOWN");
    if (av.valuation.kind === "UNKNOWN") assert.match(av.valuation.reasons.join("\n"), /V4 venue .* HF is 0 with collateral/);
  });

  it("V4: debt with MAX_UINT health factor, or debt with no collateral the registry names, is UNKNOWN", async () => {
    const w1 = morphoWorld(1.72, (oil) => oil.overrideVenueAnswer(MORPHO_VENUE_ADDR, "healthFactor", 2n ** 256n - 1n));
    const a1 = await w1.value();
    assert.equal(a1.valuation.kind, "UNKNOWN");
    const w2 = morphoWorld(1.72, (oil) => oil.overrideVenueAnswer(MORPHO_VENUE_ADDR, "collateral", 0n));
    const a2 = await w2.value();
    assert.equal(a2.valuation.kind, "UNKNOWN");
    if (a2.valuation.kind === "UNKNOWN") assert.match(a2.valuation.reasons.join("\n"), /zero collateral in any asset the registry names/);
  });
});

describe("M-HIGH-1 class — the debt sits behind the registry's previous pointer", () => {
  it("Aave debt at HF 1.3 with cbBTC now pointed at Morpho (nothing there) → still OK at 1.3, never NO_DEBT", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.3));
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR); // Aave remembered in previousVenues
    });
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const aaveSpec = ctx.venues!.venues.find((v) => v.kind === "aave")!;
    assert.equal(aaveSpec.assets.find((a) => a.symbol === "cbBTC")?.role, "previous");
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.3) < 1e-6, String(av.valuation.hf));
  });

  it("a registry DEPLOYED pointing at Morpho (no previous venue) still values the Aave pool — the keeper never assumes a single venue", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.3));
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR, false);
      oil.setVenue(WETH, MORPHO_VENUE_ADDR, false);
      oil.setEnabled(CBBTC, true);
    });
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const aaveVenues = ctx.venues!.venues.filter((v) => v.kind === "aave");
    assert.deepEqual(aaveVenues.flatMap((v) => v.assets.map((a) => a.symbol)), ["cbZEC"], "only the disabled cbZEC still names the Aave venue");
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", "the pool verdict is always part of the combination");
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.3) < 1e-6);
  });

  it("V1: a previous venue that cannot be read makes the account UNKNOWN — it may hold the debt", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(2.0));
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
      oil.setPreviousVenues(CBBTC, [AAVE_VENUE_ADDR, DEAD_VENUE_ADDR]);
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "UNKNOWN");
    assert.equal(av.aave.kind, "OK");
    if (av.valuation.kind === "UNKNOWN") assert.match(av.valuation.reasons.join("\n"), /V1 venue .* unreadable/);
  });

  it("a venue with a threshold problem this tick is inert for an account that holds nothing on it", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(2.0));
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
      oil.failVenueCall(MORPHO_VENUE_ADDR, "liquidationThresholdBps");
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
    // …and NOT inert for an account exposed there.
    w.oil.setMorphoPosition(ACCOUNT_B, WETH, { collateral: 10n ** 18n, debt: 1_000_000_000n });
    const b = await w.value(ACCOUNT_B);
    assert.equal(b.valuation.kind, "UNKNOWN");
    if (b.valuation.kind === "UNKNOWN") assert.match(b.valuation.reasons.join("\n"), /V1 venue .* liquidationThresholdBps\(WETH\)/);
  });

  it("V1: a registry pointer that cannot be read this tick makes every account UNKNOWN", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(2.0));
      oil.failRegistryCall("previousVenues", CBBTC);
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "UNKNOWN");
    if (av.valuation.kind === "UNKNOWN") assert.match(av.valuation.reasons.join("\n"), /V1 registry cbBTC/);
  });
});

// ---------------------------------------------------------------------------
// Rungs fire on a Morpho position — through the monitor and through the dispatcher.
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

const MONITOR_CONFIG: MonitorConfig = {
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

async function monitorRig(w: ReturnType<typeof world>) {
  const store = new KeeperStore(freshPath());
  await store.open();
  const sink = memorySink();
  const dispatcher = new FakeDispatcher();
  const escalations: { account: Address; reasons: string[] }[] = [];
  const events: KeeperEvent[] = [];
  const monitor = new HealthMonitor({
    reader: w.reader,
    venues: w.venues,
    discovery: new AccountDiscovery(w.client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
    store,
    ladder: LADDER_125,
    dispatcher,
    log: new Logger(sink.sink, "debug"),
    config: MONITOR_CONFIG,
    now: () => new Date(Number(w.chain.nowS) * 1000),
    onEscalate: (e) => escalations.push(e),
    notifier: {
      failures: 0,
      channels: ["test"],
      hasPersonChannel: true,
      deliver: async (e) => {
        events.push(e);
        return { personReached: true };
      },
    },
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { store, sink, dispatcher, monitor, escalations, events, tick: () => monitor.tick(watchdog.beginTick()) };
}

describe("rungs fire on a Morpho position", () => {
  it("monitor: HF 1.15 on Morpho fires `repay`, a price crash (HF ≈ 0.68) fires `emergency-unwind`; recovery re-arms", async () => {
    const w = morphoWorld(1.15);
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const r = await monitorRig(w);
    let rep = await r.tick();
    assert.equal(rep.outcomes.length, 1);
    assert.equal(rep.outcomes[0].valuation, "OK");
    assert.equal(rep.outcomes[0].fired, "repay");
    assert.equal(r.dispatcher.calls[0].record.action, "repay");
    assert.ok(r.dispatcher.calls[0].valuation, "the intent carries the Morpho valuation the plan is sized from");
    assert.equal(r.dispatcher.calls[0].valuation?.dominantCollateral.liquidationThresholdBps, 8600n);

    w.oil.setMorphoPrice(CBBTC, 47_000_00000000n); // 47,000 × 0.86 / 59,527 = 0.679 at the venue…
    w.chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 47_000_00000000n; // …and the keeper's feed agrees
    rep = await r.tick();
    assert.equal(rep.outcomes[0].fired, "emergency", "the most severe rung's id");
    assert.equal(r.dispatcher.calls.at(-1)?.record.action, "emergency-unwind");

    w.oil.setMorphoPrice(CBBTC, 79_600_00000000n);
    w.chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 79_600_00000000n;
    w.oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(2.0) });
    rep = await r.tick();
    assert.equal(rep.outcomes[0].fired, null);
    assert.equal(r.store.getAccount(ACCOUNT_A)?.episode, null, "episode ended — every rung re-armed");
    await r.store.close();
  });

  it("monitor, venue pessimistic: the feed says the position is fine but the venue says 1.08 → `derisk` fires on the venue's 1.08, the owner is told once, no UNKNOWN escalation", async () => {
    const w = morphoWorld(1.08, (_, chain) => {
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 120_000_00000000n; // the feed says the position is fine; the venue says 1.08
    });
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const r = await monitorRig(w);
    const rep1 = await r.tick();
    assert.equal(rep1.outcomes[0].valuation, "OK");
    assert.ok(Math.abs((rep1.outcomes[0].hf ?? 0) - 1.08) < 0.01, `pessimistic = the venue's own 1.08, got ${rep1.outcomes[0].hf}`);
    assert.equal(rep1.outcomes[0].fired, "derisk", "1.08 is below the derisk rung (1.09) and above emergency (1.05)");
    assert.equal(r.dispatcher.calls.length, 1);
    assert.equal(r.dispatcher.calls[0].valuation?.oracleDisagreement?.direction, "venue-pessimistic", "the dispatcher is handed the flagged verdict");
    assert.equal(r.events.filter((e) => e.kind === "oracle-disagreement").length, 1, "the owner is told");
    await r.tick();
    assert.equal(r.escalations.length, 0, "never UNKNOWN, so no UNKNOWN-streak escalation");
    assert.equal(r.events.filter((e) => e.kind === "oracle-disagreement").length, 1, "told once per episode, not every tick");
    await r.store.close();
  });

  it("monitor, venue optimistic: the venue says 1.72 but the feed implies 1.08 → `derisk` fires on the feed's 1.08 (the keeper acts early instead of waiting UNKNOWN)", async () => {
    const w = morphoWorld(1.72, (_, chain) => {
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 50_000_00000000n; // a cbBTC depeg the venue's BTC/USD oracle cannot see
    });
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const r = await monitorRig(w);
    const rep = await r.tick();
    assert.equal(rep.outcomes[0].valuation, "OK");
    assert.ok(Math.abs((rep.outcomes[0].hf ?? 0) - 1.72 * (50_000 / 79_600)) < 0.01, `got ${rep.outcomes[0].hf}`);
    assert.equal(rep.outcomes[0].fired, "derisk");
    assert.equal(r.dispatcher.calls[0].valuation?.oracleDisagreement?.direction, "venue-optimistic");
    assert.equal(r.events.filter((e) => e.kind === "oracle-disagreement").length, 1);
    assert.equal(r.escalations.length, 0);
    await r.store.close();
  });

  it("monitor: Aave debt behind a Morpho pointer (previousVenues) fires `repay` exactly as it did before the switch", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
    });
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const r = await monitorRig(w);
    const rep = await r.tick();
    assert.equal(rep.outcomes[0].valuation, "OK");
    assert.equal(rep.outcomes[0].fired, "repay");
    assert.equal(r.dispatcher.calls[0].valuation?.dominantCollateral.liquidationThresholdBps, 7800n, "sized against the Aave position");
    await r.store.close();
  });

  function keeperDispatcher(w: ReturnType<typeof world>) {
    const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: w.chain.transport() });
    const sink = memorySink();
    return new KeeperDispatcher({
      client: w.client,
      wallet,
      keeper: KEEPER,
      router: ROUTER,
      lpVenue: LP_VENUE,
      usdc: USDC,
      reader: w.reader,
      venues: w.venues,
      ladder: LADDER_125,
      log: new Logger(sink.sink, "debug"),
      config: { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, ...PARAMS, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 },
      now: () => new Date(Number(w.chain.nowS) * 1000),
      notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
    });
  }
  /** The floor's repay disarm: what a resumed `repay` with no valuation is sized to reach. */
  const REPAY_DISARM = LADDER_125.find((r) => r.id === "repay")!.disarmHf;
  const record = (action: string, rung: string, hf: number): DispatchRecord => {
    const now = "2026-09-08T01:00:00.000Z";
    return { key: `${ACCOUNT_A.toLowerCase()}:1:1:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action, rung, hf, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
  };

  it("dispatcher world check: a resumed repay for a Morpho account is NOT 'SUPERSEDED: no debt' — it reaches the grant read", async () => {
    const w = morphoWorld(1.15);
    const d = keeperDispatcher(w);
    const res = await d.dispatch({ record: record("repay", "repay", 1.15), valuation: null });
    assert.equal(res.status, "REFUSED");
    assert.match((res as { reason: string }).reason, /no active grant/, "the world check saw the Morpho debt and moved on to the grant");
  });

  it("dispatcher end to end: with the signed grant and idle USDC, `repay` on a Morpho position is SENT, the mock repays the Morpho market, and confirm() sees repaid > 0", async () => {
    const w = morphoWorld(1.15, (oil) => {
      oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
      oil.setUsdc(ACCOUNT_A, 20_000_000_000n); // 20,000 USDC idle in the account
    });
    const before = w.oil.morphoPosition(ACCOUNT_A, CBBTC).debt;
    const d = keeperDispatcher(w);
    const res = await d.dispatch({ record: record("repay", "repay", 1.15), valuation: null });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    const after = w.oil.morphoPosition(ACCOUNT_A, CBBTC).debt;
    assert.ok(after < before, `Morpho debt ${before} → ${after}`);
    const c = await d.confirm({ ...record("repay", "repay", 1.15), status: "SENT", txHash: (res as { txHash: Hex }).txHash });
    assert.equal(c.status, "CONFIRMED");
    // The repay was sized to the rung's disarm from the Morpho valuation: HF is now ≥ the repay disarm (1.18).
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind === "OK") assert.ok(av.valuation.hf >= REPAY_DISARM - 1e-6, `HF after repay ${av.valuation.hf}`);
  });

  it("dispatcher end to end under a venue-optimistic disagreement: `repay` is SENT and sized against the PESSIMISTIC health, so the feed-implied HF ends ≥ the disarm (residual (b))", async () => {
    const w = morphoWorld(1.72, (oil, chain) => {
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 50_000_00000000n; // the venue's oracle still says 79,600
      oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
      oil.setUsdc(ACCOUNT_A, 30_000_000_000n);
    });
    const before = w.oil.morphoPosition(ACCOUNT_A, CBBTC).debt;
    const d = keeperDispatcher(w);
    const res = await d.dispatch({ record: record("repay", "repay", 1.08), valuation: null });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    const after = w.oil.morphoPosition(ACCOUNT_A, CBBTC).debt;
    assert.ok(after < before, `Morpho debt ${before} → ${after}`);
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind === "OK") {
      assert.ok(av.valuation.hf >= REPAY_DISARM - 1e-6, `pessimistic HF after repay ${av.valuation.hf}`);
      assert.equal(av.valuation.oracleDisagreement?.direction, "venue-optimistic", "the prices still disagree; the account is protected anyway");
    }
    assert.equal(valuationForWithdraw(av).kind, "UNKNOWN", "and a withdrawal would still be refused");
  });
});

describe("Next up 111 — donated Morpho collateral never keeps a debt-free account UNKNOWN", () => {
  // Morpho's supplyCollateral takes any onBehalf: anyone can donate. With nothing owed there is nothing to protect, so
  // collateral the keeper cannot value is left out of the total instead of failing the account (as valuation.ts G3 does
  // for Aave). With debt, every reason still fails closed.
  const donated = (collateral: bigint, debt: bigint, setup?: (oil: MockOilskin, chain: MockChain) => void, asset: Address = CBBTC) =>
    world((oil, chain) => {
      oil.setVenue(asset, MORPHO_VENUE_ADDR);
      oil.setMorphoPosition(ACCOUNT_A, asset, { collateral, debt });
      setup?.(oil, chain);
    });
  // 1 wei of WETH (18 decimals) values to 0 base units; 1 satoshi of cbBTC (8 decimals) does not.
  const weiOfWeth = (debt: bigint) => donated(1n, debt, undefined, WETH);

  it("1 wei of WETH donated to a debt-free account values to 0 — NO_DEBT, not UNKNOWN", async () => {
    const av = await weiOfWeth(0n).value();
    assert.equal(av.valuation.kind, "NO_DEBT", JSON.stringify(av.valuation, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  });

  it("a debt-free account holding cbBTC while the cbBTC feed is stale is NO_DEBT (a holder who repaid is not escalated)", async () => {
    const av = await donated(ONE_BTC, 0n, (_, chain) => {
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.updatedAt = chain.nowS - 100_000n;
    }).value();
    assert.equal(av.valuation.kind, "NO_DEBT");
  });

  it("through the monitor: the donated account is never UNKNOWN, never escalated, and its record says NO_DEBT", async () => {
    const w = weiOfWeth(0n);
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const r = await monitorRig(w);
    for (let i = 0; i < 4; i++) {
      const rep = await r.tick();
      assert.equal(rep.outcomes[0]?.valuation, "NO_DEBT", `tick ${i}`);
    }
    assert.equal(r.store.getAccount(ACCOUNT_A)?.lastValuation, "NO_DEBT");
    assert.equal(r.store.getAccount(ACCOUNT_A)?.unknownStreak ?? 0, 0);
    assert.deepEqual(r.escalations, []);
    await r.store.close();
  });

  it("fail closed with debt: the same 1 wei, or a stale feed, on an account that owes is still UNKNOWN", async () => {
    const dust = await weiOfWeth(1_000_000_000n).value();
    assert.equal(dust.valuation.kind, "UNKNOWN");
    if (dust.valuation.kind === "UNKNOWN") assert.match(dust.valuation.reasons.join("\n"), /values to 0 base units/);
    const stale = await donated(ONE_BTC, morphoDebtForHf(1.72), (_, chain) => {
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.updatedAt = chain.nowS - 100_000n;
    }).value();
    assert.equal(stale.valuation.kind, "UNKNOWN");
  });

  it("Next up 48 (RT-20261124-10): a venue that cannot read its own threshold no longer exposes a debt-free holder (a donation must not switch the ladder off); a finite HF with nothing owed is still UNKNOWN", async () => {
    const venueFault = await donated(ONE_BTC, 0n, (oil) => oil.failVenueCall(MORPHO_VENUE_ADDR, "liquidationThresholdBps")).value();
    assert.equal(venueFault.valuation.kind, "NO_DEBT", "only debt exposes an account to a venue's own problems: collateral can be donated");
    const finite = await donated(ONE_BTC, 0n, (oil) => oil.overrideVenueAnswer(MORPHO_VENUE_ADDR, "healthFactor", 10n ** 18n)).value();
    assert.equal(finite.valuation.kind, "UNKNOWN");
  });
});

describe("Next up 118 — a donation into a debt-free Morpho market never blinds the keeper to a market that owes", () => {
  // MorphoBlueVenue.debt() sums every market, so the keeper's dust test and its V4 band were per VENUE. Morpho's
  // supplyCollateral takes any onBehalf (VERIFIED-BASE-FACTS Addendum 36): a stranger's 1 wei in a market where the
  // account owes nothing made an account that DOES owe elsewhere UNKNOWN (every rung refused), or dragged the V4 floor
  // to ≈ 0. Now Morpho's own `position(id, account).borrowShares` says which markets owe; a market with none is
  // left out of every number the ladder and the dispatcher use.
  const price = (chain: MockChain, asset: Address) => chain.reserves.get(asset.toLowerCase())!.chainlink!.answer;
  const both = (setup: (oil: MockOilskin, chain: MockChain) => void) =>
    world((oil, chain) => {
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
      setup(oil, chain);
    });
  const owesCbBtc = (hf: number, weth: bigint, more?: (oil: MockOilskin, chain: MockChain) => void) =>
    both((oil, chain) => {
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(hf) });
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: weth, debt: 0n });
      more?.(oil, chain);
    });
  const why = (v: { kind: string }) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

  it("1 wei of WETH donated into the debt-free WETH market: still OK at the cbBTC market's HF 1.10, valued from cbBTC alone", async () => {
    const av = await owesCbBtc(1.1, 1n).value();
    assert.equal(av.valuation.kind, "OK", why(av.valuation));
    if (av.valuation.kind !== "OK") return;
    assert.ok(Math.abs(av.valuation.hf - 1.1) < 1e-4, `hf ${av.valuation.hf}`);
    assert.deepEqual(av.valuation.collateral.map((c) => c.symbol), ["cbBTC"]);
    assert.equal(av.valuation.dominantCollateral.symbol, "cbBTC");
  });

  it("real WETH sitting debt-free while the WETH feed is stale: still OK at 1.10 (the stale feed prices nothing that is owed)", async () => {
    const av = await owesCbBtc(1.1, 10n ** 18n, (_, chain) => {
      chain.reserves.get(WETH.toLowerCase())!.chainlink!.updatedAt = chain.nowS - 100_000n;
    }).value();
    assert.equal(av.valuation.kind, "OK", why(av.valuation));
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.1) < 1e-4, `hf ${av.valuation.hf}`);
  });

  it("through the monitor: HF 1.15 in the cbBTC market with 1 wei of WETH donated fires `repay`, never UNKNOWN, never escalated", async () => {
    const w = owesCbBtc(1.15, 1n);
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const r = await monitorRig(w);
    const rep = await r.tick();
    assert.equal(rep.outcomes[0]?.valuation, "OK");
    assert.equal(rep.outcomes[0]?.fired, "repay");
    assert.equal(r.dispatcher.calls[0]?.valuation?.dominantCollateral.symbol, "cbBTC");
    assert.equal(r.store.getAccount(ACCOUNT_A)?.unknownStreak ?? 0, 0);
    assert.deepEqual(r.escalations, []);
    await r.store.close();
  });

  it("the V4 floor: WETH owes at 1.30, 1 satoshi of cbBTC donated debt-free, and the venue's WETH oracle is the optimist → protected at the WETH market's feed-implied HF, not ≈ 0", async () => {
    let expected = 0;
    const av = await both((oil, chain) => {
      const p0 = price(chain, WETH);
      const value = (10n * p0) / 10n ** 8n; // 10 WETH, whole USD
      const debt = BigInt(Math.round((Number(value) * 0.86 / 1.3) * 1e6));
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 10n * 10n ** 18n, debt });
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: 1n, debt: 0n });
      oil.setMorphoPrice(WETH, p0); // the venue keeps today's price…
      chain.reserves.get(WETH.toLowerCase())!.chainlink!.answer = (p0 * 70n) / 100n; // …the keeper's feed reads 30 % lower
      expected = 1.3 * 0.7;
    }).value();
    assert.equal(av.valuation.kind, "OK", why(av.valuation));
    if (av.valuation.kind !== "OK") return;
    assert.equal(av.valuation.oracleDisagreement?.direction, "venue-optimistic");
    assert.ok(Math.abs(av.valuation.hf - expected) < 0.01, `protected at ${av.valuation.hf}, expected ≈ ${expected}`);
  });

  it("the V4 ceiling: cbBTC owes at the venue's 1.10 while the keeper's feed implies 1.00, with 5 WETH left debt-free → caught as venue-optimistic, protected at ≈ 1.00", async () => {
    const av = await owesCbBtc(1.1, 5n * 10n ** 18n, (_, chain) => {
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = (price(chain, CBBTC) * 1000n) / 1100n;
    }).value();
    assert.equal(av.valuation.kind, "OK", why(av.valuation));
    if (av.valuation.kind !== "OK") return;
    assert.equal(av.valuation.oracleDisagreement?.direction, "venue-optimistic");
    assert.ok(Math.abs(av.valuation.hf - 1.0) < 0.005, `protected at ${av.valuation.hf}`);
  });

  it("a donation worth ten times the owed market's collateral never becomes the dominant collateral the unwind names", async () => {
    const av = await both((oil, chain) => {
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(1.5) });
      const wethFor10x = (10n * 79_600n * 10n ** 8n * 10n ** 18n) / price(chain, WETH);
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: wethFor10x, debt: 0n });
    }).value();
    assert.equal(av.valuation.kind, "OK", why(av.valuation));
    if (av.valuation.kind !== "OK") return;
    assert.equal(av.valuation.dominantCollateral.symbol, "cbBTC");
    assert.ok(Math.abs(av.valuation.hf - 1.5) < 1e-4, `hf ${av.valuation.hf}`);
  });

  it("the venue says it owes but Morpho shows no borrow shares in any of its markets → valued venue-wide, exactly as a venue not proven Morpho-shaped (never a new UNKNOWN)", async () => {
    const real = (more?: (oil: MockOilskin) => void) => owesCbBtc(1.1, 10n ** 18n, more);
    // A venue PROVEN to be another lender (Next up 142: it names a provider) but not Morpho-shaped.
    const shapeless = await real((oil) => {
      oil.setMorphoOfVenue(MORPHO_VENUE_ADDR, null);
      oil.setVenueProvider(MORPHO_VENUE_ADDR, getAddress("0x0000000000000000000000000000000000000abc") as Address);
    }).value();
    const noShares = await real((oil) => oil.overrideMorphoPosition(ACCOUNT_A, CBBTC, { borrowShares: 0n })).value();
    assert.equal(shapeless.valuation.kind, "OK", why(shapeless.valuation));
    assert.deepEqual(why(noShares.valuation), why(shapeless.valuation));
  });

  it("review of 963ddb1, Next up 48: a registry-disabled asset's owing market is read and valued (RT-20261124-17): OK at 1.05, and the repay rung can fire", async () => {
    const av = await both((oil) => {
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(1.05) });
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 40n * 10n ** 18n, debt: 0n });
      oil.setEnabled(CBBTC, false);
    }).value();
    assert.equal(av.valuation.kind, "OK", why(av.valuation));
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.05) < 1e-3, `hf ${av.valuation.hf}`);
  });

  it("review of 963ddb1: debt in one of the venue's markets the registry does not route here (cbZEC) keeps the venue-wide rule too", async () => {
    const w = owesCbBtc(1.1, 1n, (oil) => oil.setMorphoPosition(ACCOUNT_A, COLLATERAL_ASSETS.cbZEC.address as Address, { collateral: 10n ** 8n, debt: 1_000_000n }));
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const snap = await w.venues.readAccount(ACCOUNT_A, ctx.venues!, undefined, { markets: true });
    const read = snap.venues.find((v) => v.venue.toLowerCase() === MORPHO_VENUE_ADDR.toLowerCase())!;
    assert.equal(read.marketsRead, undefined);
    assert.match(read.marketsNote ?? "", /debt in a market the keeper does not value/);
  });

  it("review of 963ddb1: the venue's debt moving between its read and Morpho's (a market repaid in between) → the split is not used this tick; held still → it is", async () => {
    const w = both((oil) => {
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(1.1) });
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 10n * 10n ** 18n, debt: 0n });
    });
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const readOnce = async () =>
      (await w.venues.readAccount(ACCOUNT_A, ctx.venues!, undefined, { markets: true })).venues.find((v) => v.venue.toLowerCase() === MORPHO_VENUE_ADDR.toLowerCase())!;
    const owed = w.oil.morphoDebt(ACCOUNT_A);
    w.oil.queueVenueAnswers(MORPHO_VENUE_ADDR, "debt", [owed + 5_000_000_000n, owed]); // the WETH market's 5,000 USDC was repaid in between
    const moved = await readOnce();
    assert.equal(moved.marketsRead, undefined);
    assert.match(moved.marketsNote ?? "", /debt moved/);
    const still = await readOnce();
    assert.equal(still.marketsRead, true);
    assert.deepEqual(still.collateral.map((c) => [c.symbol, c.marketOwes]), [["WETH", false], ["cbBTC", true]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  });

  it("today's rule wherever the venue is not proven Morpho-shaped: MORPHO() reverts, names another address, or a market id whose params are not that collateral's — the donation with debt is UNKNOWN", async () => {
    const cases: [string, (oil: MockOilskin) => void][] = [
      // Next up 142: a venue answering neither PROVIDER() nor MORPHO() is unproven; this one names another provider.
      ["MORPHO() reverts", (oil) => {
        oil.setMorphoOfVenue(MORPHO_VENUE_ADDR, null);
        oil.setVenueProvider(MORPHO_VENUE_ADDR, getAddress("0x0000000000000000000000000000000000000abc") as Address);
      }],
      ["another Morpho", (oil) => oil.setMorphoOfVenue(MORPHO_VENUE_ADDR, getAddress("0x00000000000000000000000000000000000b0b0b") as Address)],
      ["the WETH id points at the cbBTC market", (oil) => oil.setVenueMarketId(MORPHO_VENUE_ADDR, WETH, oil.pinnedMarketId(CBBTC))],
    ];
    for (const [name, setup] of cases) {
      const av = await owesCbBtc(1.1, 1n, setup).value();
      assert.equal(av.valuation.kind, "UNKNOWN", `${name}: ${why(av.valuation)}`);
      if (av.valuation.kind === "UNKNOWN") assert.match(av.valuation.reasons.join("\n"), /values to 0 base units/, name);
    }
  });
});


describe("Next up 48 (RT-20261124-17) — a disabled asset is still read; its failed threshold read is not the venue's problem", () => {
  // setEnabled(asset, false) closes entries, not the positions already there: the venue still answers for them and the
  // router's exits follow the position (StrategyRouter._exitVenues has no flag check). A DISABLED asset's threshold read
  // failing (a venue that never listed it) is no longer a venue-wide problem: it fails closed only for an account that
  // holds that asset there and owes.
  const disabledWeth = (setup: (oil: MockOilskin) => void) =>
    world((oil) => {
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
      oil.setEnabled(WETH, false);
      setup(oil);
    });
  const why = (v: { kind: string }) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

  it("a disabled asset whose threshold read reverts: an account owing in cbBTC alone stays OK", async () => {
    const av = await disabledWeth((oil) => {
      oil.failVenueCall(MORPHO_VENUE_ADDR, "liquidationThresholdBps", WETH);
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(1.3) });
    }).value();
    assert.equal(av.valuation.kind, "OK", why(av.valuation));
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.3) < 1e-3);
  });

  it("the same, for an account that holds the disabled asset there and owes: UNKNOWN (fails closed, never valued at a guess)", async () => {
    const av = await disabledWeth((oil) => {
      oil.failVenueCall(MORPHO_VENUE_ADDR, "liquidationThresholdBps", WETH);
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 10n * 10n ** 18n, debt: 1_000_000_000n });
    }).value();
    assert.equal(av.valuation.kind, "UNKNOWN", why(av.valuation));
  });

  it("a disabled asset the venue answers a 0 threshold for: a holder who owes is UNKNOWN (threshold 0); an account that does not hold it is OK", async () => {
    const holder = await disabledWeth((oil) => {
      oil.setMorphoLltv(WETH, 0n);
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 10n * 10n ** 18n, debt: 1_000_000_000n });
    }).value();
    assert.equal(holder.valuation.kind, "UNKNOWN", why(holder.valuation));
    const other = await disabledWeth((oil) => {
      oil.setMorphoLltv(WETH, 0n);
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(1.3) });
    }).value();
    assert.equal(other.valuation.kind, "OK", why(other.valuation));
  });

  it("the counter-case: an account that OWES on a venue with a threshold problem stays UNKNOWN, with or without a donation", async () => {
    for (const weth of [0n, 10n ** 12n]) {
      const av = await world((oil) => {
        oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
        oil.setVenue(WETH, MORPHO_VENUE_ADDR);
        oil.failVenueCall(MORPHO_VENUE_ADDR, "liquidationThresholdBps", CBBTC);
        oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(1.3) });
        if (weth > 0n) oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: weth, debt: 0n });
      }).value();
      assert.equal(av.valuation.kind, "UNKNOWN", `donation ${weth}: ${why(av.valuation)}`);
    }
  });
});


describe("Next up 48 review — a disabled asset's collateral() that reverts never makes the venue unreadable", () => {
  it("a PROVIDER() read that fails once on the Aave venue, with a disabled non-reserve asset routed there: the account stays OK (as before Next up 48)", async () => {
    // Since Next up 142 a failed PROVIDER() no longer turns the venue "other": once the venue has PROVEN it is the
    // Aave venue, a later flaky read reuses that proof (the getters are immutable), and the account is valued as before.
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
      oil.setEnabled(WETH, false); // stands in for cbZEC on the Sepolia registry: disabled, at the real Aave venue
      oil.failVenueCall(AAVE_VENUE_ADDR, "collateral", WETH); // AaveV3Venue.collateral reverts for a non-reserve
    });
    assert.equal((await w.value()).valuation.kind, "OK", "a first tick proves the venue's kind");
    w.oil.failVenueCall(AAVE_VENUE_ADDR, "PROVIDER"); // one flaky PROVIDER() read
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", JSON.stringify(av.valuation, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.15) < 1e-2, `hf ${av.valuation.hf}`);
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const aave = ctx.venues!.venues.find((v) => v.venue.toLowerCase() === AAVE_VENUE_ADDR.toLowerCase())!;
    assert.equal(aave.kind, "aave", "the proven kind, not an inferred \"other\"");
    assert.deepEqual(aave.problems, []);
  });
});

describe("Next up 142 — a venue is \"other\" only when it proves it (the keeper's half of RT-20261124-25)", () => {
  it("the Aave venue whose PROVIDER() read fails, with no MORPHO() either, is a named venue problem — not valued as another venue; an account owing there is UNKNOWN, one with nothing there is not", async () => {
    const w = world((oil, chain) => {
      oil.failVenueCall(AAVE_VENUE_ADDR, "PROVIDER");
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.5));
    });
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const aave = ctx.venues!.venues.find((v) => v.venue.toLowerCase() === AAVE_VENUE_ADDR.toLowerCase())!;
    assert.match(aave.problems.join("\n"), /neither PROVIDER\(\) nor MORPHO\(\) answered/);
    const owing = await w.value(ACCOUNT_A);
    assert.equal(owing.valuation.kind, "UNKNOWN");
    if (owing.valuation.kind === "UNKNOWN") assert.match(owing.valuation.reasons.join("\n"), /neither PROVIDER\(\) nor MORPHO\(\) answered/);
    const empty = await w.value(ACCOUNT_B);
    assert.equal(empty.valuation.kind, "NO_DEBT", "nothing there: the problem is inert");
  });

  it("controls: the Morpho venue (PROVIDER() reverts, MORPHO() answers) is \"other\" with no problem and its Morpho shape; a venue naming another provider is \"other\"; a venue answering nothing is a problem and the startup probe is fatal", async () => {
    const w = world((oil) => oil.setVenue(CBBTC, MORPHO_VENUE_ADDR));
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const m = ctx.venues!.venues.find((v) => v.venue.toLowerCase() === MORPHO_VENUE_ADDR.toLowerCase())!;
    assert.equal(m.kind, "other");
    assert.deepEqual(m.problems, []);
    assert.ok(m.morpho, "Morpho-shaped as before");

    const other = world((oil) => {
      oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
      oil.setVenueProvider(MORPHO_VENUE_ADDR, getAddress("0x0000000000000000000000000000000000000abc") as Address);
      oil.setMorphoOfVenue(MORPHO_VENUE_ADDR, null);
    });
    const octx = await readTickContexts({ reader: other.reader, venues: other.venues });
    const o = octx.venues!.venues.find((v) => v.venue.toLowerCase() === MORPHO_VENUE_ADDR.toLowerCase())!;
    assert.equal(o.kind, "other");
    assert.ok(!o.problems.some((p) => /neither PROVIDER/.test(p)), "another provider named: proven");

    const dead = world((oil) => oil.setVenue(CBBTC, DEAD_VENUE_ADDR));
    const dctx = await readTickContexts({ reader: dead.reader, venues: dead.venues });
    const d = dctx.venues!.venues.find((v) => v.venue.toLowerCase() === DEAD_VENUE_ADDR.toLowerCase())!;
    assert.match(d.problems.join("\n"), /neither PROVIDER\(\) nor MORPHO\(\) answered/);
    await assert.rejects(dead.venues.probe(), /neither PROVIDER\(\) nor MORPHO\(\) answered/);
  });
});
