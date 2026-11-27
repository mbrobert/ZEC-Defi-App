import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURATED_POOLS, poolById, ZEC_ENTRY_FACTS_READY_LINE, ZEC_ENTRY_OPEN_QUESTIONS, ZEC_EXIT_FACTS_DOC, ZEC_EXIT_FACTS_READY_LINE, ZEC_EXIT_OPEN_QUESTIONS } from "@zyo/shared";
import { AERO_MC_CALIBRATION_FILE, AERO_TIME_IN_RANGE_FILE, DEMO_ID_MAP, YieldServer, zecEntryFactsPresent, zecRouteFactsPresent } from "../src/server.js";
import { ENGINE_FEE_BPS } from "../src/model.js";
import { onchainToken1 } from "../src/sources/gauges.js";
import type { YieldConfig } from "../src/config.js";
import type { AaveSource } from "../src/sources/aave.js";
import type { GaugeSource } from "../src/sources/gauges.js";
import type { GeckoSource } from "../src/sources/gecko.js";
import type { AeroGaugeSource } from "../src/sources/aeroGauge.js";
import type { AeroEmissionsSample, EmissionsSample, GateVerdict, PoolBands, PoolsResponse } from "../src/types.js";
import { emissionsFixture, mcCalibrationDocFixture, NOW_MS, ratesFixture, volatilityFixture } from "./fixtures/model.js";

const STALE_AFTER = 600_000;

function cfg(dataDir: string): YieldConfig {
  return {
    baseRpcUrl: undefined, blockscoutKey: undefined, engineVault: "0x" + "0".repeat(40),
    port: 0, dataDir, samplesDir: dataDir, refreshMs: 60_000,
 zecExitEnabled: false, staleAfterMs: STALE_AFTER,
    cohortWindows: [30, 60, 90], minDaysOpen: 1, logChunk: 5_000,
  };
}

const AERO = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
/** Every pool's live sample carries AERO as base and its on-chain token1 as quote (with a price). */
const geckoStub = {
  liveSample: async (poolId: string, poolAddress: string, feeTierBps: number) => {
    const p = poolById(poolId)!;
    const t1 = onchainToken1(p.token0, p.token1);
    return {
      poolId, poolAddress: poolAddress as `0x${string}`, tvlUsd: 1_000_000, volume24hUsd: 500_000,
      feeTierBps, grossFeeAprPct: 50, sampledAt: new Date().toISOString(),
      baseTokenAddress: AERO as `0x${string}`, quoteTokenAddress: (t1?.address ?? "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") as `0x${string}`,
      baseTokenPriceUsd: 0.478, quoteTokenPriceUsd: 1,
      source: "geckoterminal" as const,
    };
  },
} as unknown as GeckoSource;

/** cbBTC/USDC in-range APRs from the 2026-08-31 words at the S4 widths. */
const CBBTC_APR = { "4500": 14.131, "2356": 27.9, "1500": 44.6286, "784": 86.0, "300": 226.8496, "150": 456.0 };

/** Clock the tests control; every sample's `at` and every serve-time `stale` read it. */
function clock(start = NOW_MS) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms), set: (ms: number) => (t = ms) };
}

function aaveStub(c: ReturnType<typeof clock>, fail: { v: boolean } = { v: false }): AaveSource {
  return {
    sample: async () => {
      if (fail.v) throw new Error("rpc down");
      return ratesFixture({}, c.now());
    },
  } as unknown as AaveSource;
}

function gaugesStub(c: ReturnType<typeof clock>, fail: { v: boolean } = { v: false }): GaugeSource {
  return {
    sample: async (poolId: string): Promise<EmissionsSample> => {
      if (fail.v) throw new Error("rpc down");
      if (poolId === "aero-cbzec-usdc") {
        return emissionsFixture(poolId, null, { rewardRateWeiPerSec: "0", periodFinish: 0, epochActive: false, aprByWidthPct: { "4500": 0, "2356": 0, "1500": 0, "784": 0, "300": 0, "150": 0 } }, c.now());
      }
      if (poolId === "aero-cbbtc-usdc") return emissionsFixture(poolId, CBBTC_APR, {}, c.now());
      return emissionsFixture(poolId, { "4500": 1, "2356": 1, "1500": 2, "784": 2, "300": 3, "150": 3 }, {}, c.now());
    },
  } as unknown as GaugeSource;
}

function bandsFixture(): PoolBands[] {
  const mk = (poolId: string): PoolBands => ({
    poolId, enginePoolId: ("0x" + "aa".repeat(32)) as `0x${string}`,
    computedAt: new Date().toISOString(), asOfBlock: 1,
    methodology: "closed-position-flows-v2",
    bands: [30, 60, 90].map((w) => ({
      windowDays: w, n: 12, excluded: 1, totalPrincipalUsd: 250_000, meanDaysOpen: 9,
      excludedReasons: { unpriced: 1, ambiguous_entry: 0, short_position: 0, dust_principal: 0, absurd_outcome: 0 },
      p10: -10, p25: 18, p50: 34, p75: 55, p90: 90, medianUnweighted: 30,
    })),
  });
  return [mk("aero-usdc-weth-5"), mk("aero-cbbtc-usdc")];
}

async function get(port: number, path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.json() };
}

/**
 * Runs `fn` with a temp data dir and ALWAYS closes whatever server the test
 * started (a failing assertion must not leave a listener alive and hang the
 * runner).
 */
async function withServer<T>(fn: (dir: string, track: (s: YieldServer, h: import("node:http").Server) => void) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "yield-srv-"));
  const started: [YieldServer, import("node:http").Server][] = [];
  try {
    return await fn(dir, (s, h) => started.push([s, h]));
  } finally {
    for (const [s, h] of started) {
      s.stop();
      h.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("/v1/pools: live samples, emissions, gate verdicts per setting × collateral, bands, Aave rates; cbZEC pool tracked and never offered", async () => {
  await withServer(async (dir, track) => {
    writeFileSync(join(dir, "bands.json"), JSON.stringify(bandsFixture()));
    const c = clock();
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    const pools = await get(port, "/v1/pools");
    assert.equal(pools.status, 200);
    const payload = pools.body as PoolsResponse;
    assert.equal(payload.stale, false);
    assert.equal(payload.pools.length, CURATED_POOLS.length);
    assert.equal(payload.rates!.borrow.variableBorrowAprPct, 4.828);
    assert.equal(payload.rates!.stale, false);

    const cbbtc = payload.pools.find((p) => p.id === "aero-cbbtc-usdc")!;
    assert.equal(cbbtc.live!.grossFeeAprPct, 50);
    assert.equal(cbbtc.bands!.bands[0]!.p50, 34);
    assert.equal(cbbtc.emissions!.stale, false);
    assert.equal(cbbtc.emissions!.epochActive, true);
    assert.equal(cbbtc.gate.length, 3 * 3); // settings × registry collateral
    const sheltered = cbbtc.gate.find((g: GateVerdict) => g.setting === "sheltered" && g.collateral === "cbBTC")!;
    assert.equal(sheltered.qualifies, false);
    assert.equal(sheltered.reason, "net_below_borrow");
    assert.ok(Math.abs(sheltered.lpNetPct! - -5.29) < 0.02);
    assert.equal(sheltered.userNet.length, 3);

    const zec = payload.pools.find((p) => p.id === "aero-cbzec-usdc")!;
    assert.equal(zec.protocol, "DIRECT");
    // Since 2026-09-11 the pool is offerable through the direct venue; the note says the vote is
    // per epoch, and the gauge stub (rewardRate 0 here) still refuses it as no_emissions.
    assert.ok(zec.note && /re-voted every Thursday/.test(zec.note), zec.note);
    assert.equal(zec.emissions!.epochActive, false);
    assert.ok(zec.gate.every((g: GateVerdict) => !g.qualifies));
    assert.ok(zec.gate.filter((g: GateVerdict) => g.collateral !== "cbZEC").every((g: GateVerdict) => g.reason === "no_emissions"));

    const uni = payload.pools.find((p) => p.id === "uni-weth-usdc-5")!;
    assert.equal(uni.bands, null);
    assert.equal(uni.bandsUnavailableReason, "backfill_pending");
    assert.deepEqual(uni.gate, []); // not an Aerodrome pool → no gauge, no gate
    assert.equal(uni.emissions, null);

    const rates = await get(port, "/v1/rates");
    assert.equal(rates.status, 200);
    assert.equal(rates.body.stale, false);
    assert.equal(rates.body.collateral.WETH.liquidationThresholdBps, 8300);

    const health = await get(port, "/healthz");
    assert.equal(health.status, 200);
    assert.equal(health.body.sources.rates.stale, false);
  });
});

test("STALENESS CONTRACT: a dead source can never serve as fresh — stale is derived from sampledAt at serve time", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const fail = { v: false };
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c, fail), gauges: gaugesStub(c, fail), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    // t0: fresh
    let r = await get(port, "/v1/rates");
    assert.equal(r.body.stale, false);
    let p = (await get(port, "/v1/pools")).body as PoolsResponse;
    assert.equal(p.stale, false);
    assert.equal(p.pools.find((x) => x.id === "aero-cbbtc-usdc")!.emissions!.stale, false);

    // the sources die; refreshes keep the last good values …
    fail.v = true;
    await server.refresh();
    r = await get(port, "/v1/rates");
    assert.equal(r.status, 200);
    assert.equal(r.body.borrow.variableBorrowAprPct, 4.828);
    assert.equal(r.body.stale, false); // still inside the window — honest
    // … and time passes past staleAfterMs with no successful sample: stale flips, without any code storing it
    c.advance(STALE_AFTER + 1);
    await server.refresh(); // fails again
    r = await get(port, "/v1/rates");
    assert.equal(r.status, 200);
    assert.equal(r.body.stale, true);
    p = (await get(port, "/v1/pools")).body as PoolsResponse;
    assert.equal(p.stale, true);
    assert.equal(p.rates!.stale, true);
    const cbbtc = p.pools.find((x) => x.id === "aero-cbbtc-usdc")!;
    assert.equal(cbbtc.emissions!.stale, true);
    // the gate refuses everything on stale inputs
    assert.ok(cbbtc.gate.every((g: GateVerdict) => !g.qualifies && (g.reason === "rates_stale" || g.reason === "collateral_disabled")));
    // /v1/gate fails CLOSED
    const gate = await get(port, "/v1/gate");
    assert.equal(gate.status, 503);
    assert.equal(gate.body.reason, "rates_stale");
    // a serve N times later is still stale (no refresh success can be faked by serving)
    c.advance(10 * STALE_AFTER);
    assert.equal((await get(port, "/v1/rates")).body.stale, true);

    // the source recovers → fresh again, from the NEW sampledAt
    fail.v = false;
    await server.refresh();
    r = await get(port, "/v1/rates");
    assert.equal(r.body.stale, false);
    assert.equal(r.body.sampledAt, new Date(c.now()).toISOString());
    assert.equal((await get(port, "/v1/gate")).status, 200);
  });
});

test("STALENESS CONTRACT: a lapsed gauge epoch can never keep serving as active (re-derived at serve time)", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const fail = { v: false };
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c, fail), gauges: gaugesStub(c, fail), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    await server.refresh();
    fail.v = true; // gauge RPC dies with an epochActive:true sample in hand
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    // jump past periodFinish (5 days in the fixture) — still inside nothing else; the epoch itself lapsed
    c.advance(6 * 86_400_000);
    const p = (await get(port, "/v1/pools")).body as PoolsResponse;
    const cbbtc = p.pools.find((x) => x.id === "aero-cbbtc-usdc")!;
    assert.equal(cbbtc.emissions!.epochActive, false);
    assert.equal(cbbtc.emissions!.stale, true);  });
});

test("/v1/rates is 503 while never sampled (fail closed), with a fixed reason enum — no upstream text", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c, { v: true }), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    const r = await get(port, "/v1/rates");
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { error: "rates_unavailable", reason: "upstream_unavailable" });
    const g = await get(port, "/v1/gate");
    assert.equal(g.status, 503);
    assert.equal(g.body.reason, "rates_unavailable");
    const b = await get(port, "/v1/band?ltv=0.4&mix=acbbtc&collateral=cbBTC");
    assert.equal(b.status, 503);
    // /v1/pools still serves (with null rates, every gate refused)
    const p = (await get(port, "/v1/pools")).body as PoolsResponse;
    assert.equal(p.rates, null);
    assert.equal(p.stale, true);
    assert.ok(p.pools.flatMap((x) => x.gate).every((v: GateVerdict) => !v.qualifies));  });
});

test("/v1/gate: every pool × setting × collateral, filterable; qualifying list is empty at 4.828 % with the recorded sample", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    const all = await get(port, "/v1/gate");
    assert.equal(all.status, 200);
    assert.equal(all.body.borrowAprPct, 4.828);
    const aeroPools = CURATED_POOLS.filter((p) => p.dex === "AERODROME").length;
    assert.equal(all.body.verdicts.length, aeroPools * 3 * 3);
    assert.deepEqual(all.body.qualifying, []);
    assert.equal(all.body.settings.length, 3);

    const one = await get(port, "/v1/gate?pool=acbbtc&setting=steady&collateral=WETH");
    assert.equal(one.status, 200);
    assert.equal(one.body.verdicts.length, 1);
    assert.equal(one.body.verdicts[0].poolId, DEMO_ID_MAP.acbbtc);
    assert.equal(one.body.verdicts[0].rangeWidthBps, 1500);
    assert.equal(one.body.verdicts[0].collateralSupplyAprPct, 1.843);
    assert.equal(one.body.verdicts[0].reason, "net_below_borrow");

    const byPreset = await get(port, "/v1/gate?setting=AGGRESSIVE");
    assert.ok(byPreset.body.verdicts.every((v: GateVerdict) => v.preset === "AGGRESSIVE"));

    assert.equal((await get(port, "/v1/gate?pool=nope")).status, 400);
    assert.equal((await get(port, "/v1/gate?setting=nope")).status, 400);
    assert.equal((await get(port, "/v1/gate?collateral=ZEC")).status, 400);
    assert.equal((await get(port, "/v1/gate?pool=__proto__")).status, 400);
  });
});

test("/v1/band: requires a collateral; supply and borrow are the LIVE Aave figures for it; math pins", async () => {
  await withServer(async (dir, track) => {
    writeFileSync(join(dir, "bands.json"), JSON.stringify(bandsFixture()));
    const c = clock();
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    const r = await get(port, "/v1/band?ltv=0.40&mix=aweth,acbbtc,acbbtc&collateral=WETH");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.mix, [DEMO_ID_MAP.aweth, DEMO_ID_MAP.acbbtc]); // deduped
    assert.equal(r.body.collateralSupplyAprPct, 1.843);
    assert.equal(r.body.borrowAprPct, 4.828);
    const w30 = r.body.windows.find((w: { windowDays: number }) => w.windowDays === 30)!;
    assert.equal(w30.poolsWithData, 2);
    // p50: 1.843 + 0.4 × (34 × 0.9 − 4.828) = 1.843 + 0.4 × 25.772 = 12.1518 → 12.15
    assert.equal(w30.band.p50, 12.15);

    assert.equal((await get(port, "/v1/band?ltv=0.4&mix=aweth")).status, 400); // no collateral
    assert.equal((await get(port, "/v1/band?ltv=0.4&mix=aweth&collateral=cbZEC")).status, 503); // not an Aave collateral in the sample
    assert.equal((await get(port, "/v1/band?ltv=0.9&mix=aweth&collateral=cbBTC")).status, 400);
    assert.equal((await get(port, "/v1/band?ltv=0.4&collateral=cbBTC")).status, 400);
    assert.equal((await get(port, "/v1/band?ltv=0.4&mix=constructor&collateral=cbBTC")).status, 400);
  });
});

test("handler robustness: bad request-targets are 400, unknown paths 404, non-GET 405", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    assert.equal((await get(port, "/nope")).status, 404);
    const post = await fetch(`http://127.0.0.1:${port}/v1/pools`, { method: "POST" });
    assert.equal(post.status, 405);  });
});

test("FIX D-MED-5: /v1/pools payload staleness includes EMISSIONS, and each pool's live sample carries its own stale flag", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const gaugesFail = { v: false };
    const server = new YieldServer(cfg(dir), {
      gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c, gaugesFail),
      volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now,
    });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    let p = (await get(port, "/v1/pools")).body as PoolsResponse;
    assert.equal(p.stale, false);
    const cbbtc0 = p.pools.find((x) => x.id === "aero-cbbtc-usdc")!;
    assert.equal((cbbtc0.live as unknown as { stale: boolean }).stale, false, "each live sample carries its own stale");

    // Only the GAUGES die. The rates and live samples keep refreshing, so the
    // old payload-level `stale` (rates + live only) read false while the
    // per-pool emissions.stale said true — the headline lied.
    gaugesFail.v = true;
    c.advance(STALE_AFTER + 1);
    await server.refresh();
    p = (await get(port, "/v1/pools")).body as PoolsResponse;
    const cbbtc = p.pools.find((x) => x.id === "aero-cbbtc-usdc")!;
    assert.equal(cbbtc.emissions!.stale, true, "the emissions sample is stale");
    assert.equal(p.rates!.stale, false, "the rates are still fresh");
    assert.equal((cbbtc.live as unknown as { stale: boolean }).stale, false, "the live sample is still fresh");
    assert.equal(p.stale, true, "the headline flag must reflect the stale emissions");
  });
});

test("FIX D-MED-5: /healthz fails when the sources are dead, and reports per-source fresh/stale counts", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const fail = { v: false };
    // A gecko that dies with the rest — otherwise the live samples keep
    // refreshing and "every source is dead" is not the scenario under test.
    const gecko = {
      liveSample: async (...args: Parameters<GeckoSource["liveSample"]>) => {
        if (fail.v) throw new Error("gecko down");
        return geckoStub.liveSample(...args);
      },
    } as unknown as GeckoSource;
    const server = new YieldServer(cfg(dir), {
      gecko, aave: aaveStub(c, fail), gauges: gaugesStub(c, fail),
      volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now,
    });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    let h = await get(port, "/healthz");
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);
    assert.deepEqual(h.body.degraded, []);
    assert.ok(h.body.sources.livePools.fresh > 0 && h.body.sources.livePools.stale === 0);
    assert.ok(h.body.sources.emissionsPools.fresh > 0);
    assert.ok(h.body.uptimeS >= 0, "uptime is read from the injected clock, never Date.now()");

    // everything dead for five hours
    fail.v = true;
    c.advance(5 * 60 * 60 * 1000);
    await server.refresh();
    h = await get(port, "/healthz");
    assert.equal(h.status, 503, "a monitor must be able to see a dead service");
    assert.equal(h.body.ok, false);
    for (const d of ["rates_stale", "live_samples_stale", "emissions_stale"]) {
      assert.ok((h.body.degraded as string[]).includes(d), `degraded should name ${d}: ${h.body.degraded}`);
    }
    assert.equal(h.body.sources.rates.stale, true);
    assert.equal(h.body.sources.livePools.fresh, 0);
    assert.ok(h.body.sources.livePools.stale > 0, "stale entries are counted, not just 'has a value'");
    assert.equal(h.body.sources.emissionsPools.fresh, 0);
    assert.ok(h.body.uptimeS >= 5 * 3600);
  });
});

test("FIX D-MED-5: a missing MC calibration is a DEGRADED service — the gate can offer nothing", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const server = new YieldServer(cfg(dir), {
      gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c),
      volatility: volatilityFixture(), mcCalibration: null, now: c.now,
    });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    const h = await get(port, "/healthz");
    assert.equal(h.status, 503);
    assert.ok((h.body.degraded as string[]).includes("mc_calibration_unavailable"));
    const g = await get(port, "/v1/gate");
    assert.equal(g.status, 200);
    assert.deepEqual(g.body.qualifying, []);
  });
});

test("FIX D-MED-6: /v1/gate emits stale, emissionsSampledAt and engineFeeBps — the three fields web/lib/gate.ts has always read", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const gaugesFail = { v: false };
    const server = new YieldServer(cfg(dir), {
      gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c, gaugesFail),
      volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now,
    });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    const g = (await get(port, "/v1/gate")).body;
    // Without these the client's staleness banner never fires and the
    // `&& !stale` term in its own qualifies re-derivation is dead code.
    assert.equal(typeof g.stale, "boolean");
    assert.equal(g.stale, false);
    assert.equal(typeof g.emissionsSampledAt, "string");
    assert.equal(g.engineFeeBps, ENGINE_FEE_BPS);
    // every key normalizeGate reads is present
    for (const k of ["borrowAprPct", "ratesSampledAt", "emissionsSampledAt", "volatilityAsOf", "engineFeeBps", "stale", "settings", "verdicts", "generatedAt"]) {
      assert.ok(k in g, `/v1/gate payload is missing ${k}`);
    }

    // Emissions staleness is the ONE kind /v1/gate does not 503 on, so it must
    // surface here or it surfaces nowhere.
    gaugesFail.v = true;
    c.advance(STALE_AFTER + 1);
    await server.refresh();
    const s = (await get(port, "/v1/gate")).body;
    assert.equal(s.stale, true, "stale emissions must reach the client");
    assert.ok(s.verdicts.every((v: GateVerdict) => !v.qualifies));
    assert.ok(s.verdicts.some((v: GateVerdict) => v.reason === "emissions_stale"));
  });
});

test("FIX D-HIGH-1: /v1/gate serves mcLpNetPct alongside the published lpNetPct on every priced cell", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const server = new YieldServer(cfg(dir), {
      gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c),
      volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now,
    });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    const g = (await get(port, "/v1/gate")).body;
    const priced = (g.verdicts as GateVerdict[]).filter((v) => v.lpNetPct !== null);
    assert.ok(priced.length > 0);
    for (const v of priced) {
      assert.ok(v.mcLpNetPct !== null, `${v.poolId}/${v.setting}: priced without an MC number`);
      if (v.qualifies) assert.ok(v.mcLpNetPct! > v.borrowAprPct!);
    }
    assert.equal(typeof g.mcCalibrationGeneratedAt, "string");
  });
});

test("/v1/exit-quote refuses: the facts file that would unblock Door 1 does not exist, and no flag substitutes for it", async () => {
  // docs/ZEC-FORMS-AND-DOORS-2026-09-15.md §3.3 — nothing about the NEAR Intents route has been read
  // into a docs/VERIFIED-*-FACTS.md file. The route is wired so it can be tested and so the refusal
  // is a real answer with a reason, not a 404 that reads like a typo.
  await withServer(async (dir, track) => {
    const c = clock();
    const base = { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now };

    const off = new YieldServer(cfg(dir), base);
    const httpOff = await off.start();
    track(off, httpOff);
    const r = await get((httpOff.address() as { port: number }).port, "/v1/exit-quote");
    assert.equal(r.status, 503);
    assert.equal(r.body.error, "zec_exit_unavailable");
    assert.equal(r.body.blockedBy, "facts-missing");
    assert.ok(String(r.body.reason).includes(ZEC_EXIT_FACTS_DOC), "the refusal names the document that would unblock it");
    // What is missing is shown, not hidden behind a grey button — Step Z1's checklist.
    assert.ok(Array.isArray(r.body.openQuestions) && r.body.openQuestions.length >= 8);
    assert.deepEqual(r.body.openQuestions, [...ZEC_EXIT_OPEN_QUESTIONS]);

    // The operator's switch is not the precondition: turning it on changes nothing while the
    // document is absent. That precedence is the whole design (CLAUDE.md rule 3).
    const on = new YieldServer({ ...cfg(dir), zecExitEnabled: true }, base);
    const httpOn = await on.start();
    track(on, httpOn);
    const r2 = await get((httpOn.address() as { port: number }).port, "/v1/exit-quote");
    assert.equal(r2.status, 503);
    assert.equal(r2.body.blockedBy, "facts-missing");
  });
});

test("/v1/entry-readiness: the in-app ZEC entry is shut on the same facts file as Door 1, and its flag does not substitute", async () => {
  // MASTER-PLAN D16, stage 1 item 3. The page asks the bridge itself; this route only answers the
  // one thing a browser cannot read: whether Step Z1 is complete in docs/.
  await withServer(async (dir, track) => {
    const c = clock();
    const base = { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now };
    for (const zecEntryEnabled of [undefined, false, true]) {
      const s = new YieldServer({ ...cfg(dir), zecEntryEnabled }, base);
      const http = await s.start();
      track(s, http);
      // Query parameters change nothing: there is nothing to steer.
      const r = await get((http.address() as { port: number }).port, "/v1/entry-readiness?enabled=1&factsPresent=true");
      assert.equal(r.status, 200);
      assert.equal(r.body.ready, false, `flag ${zecEntryEnabled}`);
      assert.equal(r.body.blockedBy, "facts-missing", "the facts beat the flag");
      assert.ok(String(r.body.reason).length > 40);
      assert.deepEqual(r.body.openQuestions, [...ZEC_ENTRY_OPEN_QUESTIONS]);
    }
  });
});

test("zecEntryFactsPresent: the entry opens only on its own line; Door 1's line opens Door 1 alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "yield-entrydocs-"));
  try {
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-2026-12-01.md"), `# Step Z1\n${ZEC_EXIT_FACTS_READY_LINE}\n`);
    assert.equal(zecRouteFactsPresent(dir), true, "Door 1's line opens Door 1");
    assert.equal(zecEntryFactsPresent(dir), false, "and not the entry");
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-2026-12-02.md"), `# entry\n${ZEC_ENTRY_FACTS_READY_LINE}\n`);
    assert.equal(zecEntryFactsPresent(dir), true);
    // A directory path with a space and a non-ASCII character is found (it is not URL-encoded on the way).
    const odd = join(dir, "a path é");
    mkdirSync(odd);
    writeFileSync(join(odd, "VERIFIED-ZEC-ROUTES-2026-12-03.md"), `${ZEC_ENTRY_FACTS_READY_LINE}\n`);
    assert.equal(zecEntryFactsPresent(odd), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // The repository's own docs/ carries neither line today.
  assert.equal(zecEntryFactsPresent(), false);
  assert.equal(zecRouteFactsPresent(), false);
});

test("zecRouteFactsPresent: shut until a docs/VERIFIED-ZEC-ROUTES-<date>.md declares Step Z1 complete, and fails closed when docs/ cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "yield-zecdocs-"));
  try {
    assert.equal(zecRouteFactsPresent(dir), false, "an empty docs/ is not a read route");
    writeFileSync(join(dir, "VERIFIED-BASE-FACTS.md"), `# not this one\n${ZEC_EXIT_FACTS_READY_LINE}\n`);
    assert.equal(zecRouteFactsPresent(dir), false, "some other facts file does not count, even carrying the line");
    // The name alone used to open the lock: a partial pass (endpoints read, no live quote) filed
    // under it left only the operator's flag. A name is not a statement that the pass is complete.
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-2026-10-01.md"), "# Step Z1\nThe quote endpoint returned 500 without a partner key.\n");
    assert.equal(zecRouteFactsPresent(dir), false, "a facts file without the readiness line stays shut");
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-2026-10-01.md"), `# Step Z1\nThe readiness line is \`${ZEC_EXIT_FACTS_READY_LINE}\` and this file does not carry it yet.\n`);
    assert.equal(zecRouteFactsPresent(dir), false, "the line quoted inside a sentence is not the line");
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-2026-10-01.md"), `# Step Z1\n\n\`\`\`\n${ZEC_EXIT_FACTS_READY_LINE}\n\`\`\`\n`);
    assert.equal(zecRouteFactsPresent(dir), false, "the line quoted in a code block is not the line (ZX-4)");
    // Only an exactly dated name is read: a template or draft carrying the line opens nothing (ZX-4).
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-TEMPLATE.md"), `${ZEC_EXIT_FACTS_READY_LINE}\n`);
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-2026-10-01-draft.md"), `${ZEC_EXIT_FACTS_READY_LINE}\n`);
    assert.equal(zecRouteFactsPresent(dir), false, "a file that is not VERIFIED-ZEC-ROUTES-<yyyy-mm-dd>.md is not read");
    writeFileSync(join(dir, "VERIFIED-ZEC-ROUTES-2026-10-01.md"), `# Step Z1\n\n${ZEC_EXIT_FACTS_READY_LINE}\n`);
    assert.equal(zecRouteFactsPresent(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // A directory that is not there at all, or cannot be read, is "absent" and never a throw: the
  // service must run from a container carrying only dist/, and an unreadable precondition has to
  // fail in the closed direction.
  assert.equal(zecRouteFactsPresent(join(tmpdir(), "no-such-dir-oilskin-zec")), false);
});

test("SY-2 (AUDIT-2026-11-22): with GeckoTerminal down past the freshness bound, emissions are NOT re-priced from the stale TVL and stamped fresh", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const geckoDown = { v: false };
    const gecko = { liveSample: async (...a: Parameters<GeckoSource["liveSample"]>) => {
      if (geckoDown.v) throw new Error("gecko 429");
      return geckoStub.liveSample(...a);
    } } as unknown as GeckoSource;
    // the Base RPC — and so the gauge reads — keep working throughout
    const server = new YieldServer(cfg(dir), { gecko, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    let p = (await get(port, "/v1/pools")).body as PoolsResponse;
    assert.equal(p.pools.find((x) => x.id === "aero-cbbtc-usdc")!.emissions!.stale, false);

    geckoDown.v = true;
    c.advance(STALE_AFTER + 1);
    await server.refresh();
    p = (await get(port, "/v1/pools")).body as PoolsResponse;
    // Before SY-2 the gauge read succeeded, was priced off the two-day-old TVL and AERO price, and was served stale: false.
    assert.equal(p.pools.find((x) => x.id === "aero-cbbtc-usdc")!.emissions!.stale, true, "emissions priced off a stale sample are not fresh");
  });
});

test("SY-7 (AUDIT-2026-11-22): /v1/band offers up to what the product offers for the collateral — not the 50 % cap removed on 2026-09-12", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    const ok = await get(port, "/v1/band?ltv=0.6&mix=aweth&collateral=WETH");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // 0.75: under the data-free bound (1 ÷ 1.25 = 0.8) but over what WETH is offered (LT ÷ floor, or Aave's LTV)
    const over = await get(port, "/v1/band?ltv=0.75&mix=aweth&collateral=WETH");
    assert.equal(over.status, 400);
    assert.match(over.body.error, /ltv must be at most 0\.\d+ for WETH/);
    assert.equal((await get(port, "/v1/band?ltv=0.9&mix=aweth&collateral=WETH")).status, 400, "and above 1 ÷ the floor before any read");
  });
});

// MASTER-PLAN 7b-2 (D37): Aero's USDC/cbZEC pool is in the registry, kept off every menu. /v1/pools lists it under its
// own venue name with `offMenu: true` and no gate verdicts, and a missing sample for it alone does not mark the whole
// payload stale: it is not offered, so it cannot make an offered pool's figures look old.
test("7b-2: /v1/pools lists the Aero pool as Aero, off the menu, ungated; its own dead sample does not stale the payload", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const geckoNoAero = {
      liveSample: async (poolId: string, poolAddress: string, feeTierBps: number) => {
        if (poolId === "aero-xyz-usdc-cbzec") throw new Error("pool not indexed");
        return (geckoStub as unknown as { liveSample: (a: string, b: string, f: number) => Promise<unknown> }).liveSample(poolId, poolAddress, feeTierBps);
      },
    } as unknown as GeckoSource;
    const server = new YieldServer(cfg(dir), { gecko: geckoNoAero, aave: aaveStub(c), gauges: gaugesStub(c), volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    const p = (await get(port, "/v1/pools")).body as PoolsResponse;
    const aero = p.pools.find((x) => x.id === "aero-xyz-usdc-cbzec")!;
    assert.ok(aero, "listed");
    assert.equal(aero.venue, "Aero 0.14%");
    assert.equal(aero.offMenu, true);
    assert.deepEqual(aero.gate, [], "never offered, so never gated");
    assert.equal(aero.live, null, "no sample was taken");
    assert.equal(p.pools.find((x) => x.id === "aero-cbbtc-usdc")!.venue, "Aerodrome 0.04%");
    assert.equal(p.pools.find((x) => x.id === "aero-cbbtc-usdc")!.offMenu, undefined);
    assert.equal(p.stale, false, "an off-menu pool's missing sample does not stale the payload");
  });
});

// MASTER-PLAN 7b-2 (D24): /v1/pools carries, for the off-menu Aero pool, its emissions reading and one row per Aero
// preset — the gross in-range emissions APR at that width and the share of time that width stayed in range over the
// pool's own history (samples/aero-time-in-range.json, VERIFIED-BASE-FACTS Addendum 29). Still never gated.
function aeroSampleFixture(at: number, over: Partial<AeroEmissionsSample> = {}): AeroEmissionsSample {
  return {
    poolId: "aero-xyz-usdc-cbzec", pool: "0xe7030be388b8e247abe0c9fa876673e83fbcbd3c", gauge: "0xcba7452690663d6789c0115fe889c9da85bf8c56",
    block: 62994550, blockTimestamp: Math.floor(at / 1000), activated: true, emissionCapWeiPerSec: "133327707844190255", referralPips: 0,
    paceWeiPerSec: "133334379266809951", rewardRateWeiPerSec: "133327707844190255", stakedLiquidity: "11992609637149",
    samples: 3, corroborated: true, outlier: false, sqrtPriceX96: "28880333040520974232550031877", feePips: 1409,
    aeroTwapTick: -285393, aeroUsd: 0.4038, cbzecTwapTick: -20221, cbzecUsd: 755.34,
    aprByWidthPct: { "976": 104.03, "1906": 52.6, "3647": 26.7, "5000": 18.9 },
    sampledAt: new Date(at).toISOString(),
    ...over,
  };
}

test("7b-2: /v1/pools serves the Aero pool's emissions and, per preset, the gross APR and the time in range; it goes stale with its source", async () => {
  await withServer(async (dir, track) => {
    copyFileSync(new URL("../../samples/aero-time-in-range.json", import.meta.url), join(dir, AERO_TIME_IN_RANGE_FILE));
    copyFileSync(new URL("../../samples/aero-mc-calibration.json", import.meta.url), join(dir, AERO_MC_CALIBRATION_FILE));
    const c = clock();
    const fail = { v: false };
    const aeroGauges = {
      sample: async (poolId: string) => {
        if (fail.v) throw new Error("rpc down");
        assert.equal(poolId, "aero-xyz-usdc-cbzec");
        return aeroSampleFixture(c.now());
      },
    } as unknown as AeroGaugeSource;
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), aeroGauges, volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;

    let p = (await get(port, "/v1/pools")).body as PoolsResponse;
    let aero = p.pools.find((x) => x.id === "aero-xyz-usdc-cbzec")!;
    assert.deepEqual(aero.gate, []);
    assert.equal(aero.emissions, null, "the Aerodrome emissions field stays for Aerodrome pools");
    assert.equal(aero.aero!.emissions!.stale, false);
    assert.equal(aero.aero!.emissions!.rewardRateWeiPerSec, "133327707844190255");
    assert.deepEqual(aero.aero!.presets.map((r) => [r.preset, r.rangeWidthBps, r.halfWidth, r.grossEmissionsAprPct]), [
      ["NARROW", 976, "±5.0%", 104.03],
      ["MEDIUM", 1906, "±10.0%", 52.6],
      ["WIDE", 3647, "±20.0%", 26.7],
      ["WIDEST", 5000, "±28.4%", 18.9],
    ]);
    const medium = aero.aero!.presets[1]!;
    assert.equal(medium.timeInRange!.sevenDays.meanPct, 72.5, "Addendum 29's row");
    assert.equal(medium.timeInRange!.oneDay.neverLeftPct, 85.4);
    assert.equal(aero.aero!.timeInRangeWindow!.days, 36.56);
    assert.equal(aero.aero!.timeInRangeWindow!.from, "2026-10-21T06:08:09.000Z");
    assert.equal(p.pools.find((x) => x.id === "aero-cbbtc-usdc")!.aero, undefined, "only Aero pools carry it");
    // The LP-leg forecast per preset: σ and the static-range calibration from samples/aero-mc-calibration.json.
    assert.ok(medium.forecast, "a forecast per preset");
    assert.equal(medium.forecast!.netEmissionsPct, 47.34, "52.6 % gross less Oilskin's 10 % on rewards");
    assert.ok(medium.forecast!.mcLpNetPct! < 0, "one month's σ, a range never re-centred: the year forecast is negative");
    assert.ok(aero.aero!.presets.every((r) => r.forecast!.sigma === medium.forecast!.sigma));
    assert.equal(medium.forecast!.thirtyDays!.horizonDays, 30, "D38: both horizons");
    assert.ok(medium.forecast!.thirtyDays!.mcLpNetPct! > medium.forecast!.mcLpNetPct!, "a 30-day return, not a year's");

    // The source dies: the reading ages into stale and its APRs are withheld, never served as current.
    fail.v = true;
    c.advance(STALE_AFTER + 1);
    await server.refresh();
    p = (await get(port, "/v1/pools")).body as PoolsResponse;
    aero = p.pools.find((x) => x.id === "aero-xyz-usdc-cbzec")!;
    assert.equal(aero.aero!.emissions!.stale, true);
    assert.ok(aero.aero!.presets.every((r) => r.grossEmissionsAprPct === null), "a stale reading publishes no APR");
    assert.ok(aero.aero!.presets.every((r) => r.forecast!.mcLpNetPct === null && r.forecast!.mcDragPct < 0), "no net without a fresh rate; the drag still shows");
    assert.equal(aero.aero!.presets[1]!.timeInRange!.sevenDays.meanPct, 72.5, "history does not go stale");
  });
});

test("7b-2: with no time-in-range file the presets still list, with that field null (never a typed number)", async () => {
  await withServer(async (dir, track) => {
    const c = clock();
    const aeroGauges = { sample: async () => aeroSampleFixture(c.now(), { aprByWidthPct: null, reason: "pace_unmeasured" }) } as unknown as AeroGaugeSource;
    const server = new YieldServer(cfg(dir), { gecko: geckoStub, aave: aaveStub(c), gauges: gaugesStub(c), aeroGauges, volatility: volatilityFixture(), mcCalibration: mcCalibrationDocFixture(), now: c.now });
    const http = await server.start();
    track(server, http);
    const port = (http.address() as { port: number }).port;
    const p = (await get(port, "/v1/pools")).body as PoolsResponse;
    const aero = p.pools.find((x) => x.id === "aero-xyz-usdc-cbzec")!;
    assert.equal(aero.aero!.timeInRangeWindow, null);
    assert.equal(aero.aero!.presets.length, 4);
    assert.ok(aero.aero!.presets.every((r) => r.timeInRange === null && r.grossEmissionsAprPct === null && r.forecast === null));
    assert.equal(aero.aero!.emissions!.reason, "pace_unmeasured");
  });
});
