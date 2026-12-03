import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AERO_DEX, AERO_RANGE_PRESETS, keccak256Hex, poolById } from "@zyo/shared";
import { emissionsAprPct, priceHalfWidth } from "../src/model.js";
import { RpcClient } from "../src/sources/rpc.js";
import { AERO_SEL, AERO_USDC_PRICE_POOL, AeroGaugeSource, MAX_PACE_WINDOW_S, MIN_PACE_WINDOW_S, TWAP_SECONDS } from "../src/sources/aeroGauge.js";
import { MIN_STAKED_SAMPLES } from "../src/sources/gauges.js";

/**
 * REAL words (2026-11-27, Base block 62,994,550 — samples/aero-gauge-2026-11-27.json, VERIFIED-BASE-FACTS
 * Addendum 29): Aero's USDC/cbZEC pool, its gauge, the LeafVoter, the gauge factory and Aero's AERO/USDC pool.
 * The mocked transport replays them; the earlier block's share (300 s before) gives the pace.
 */
const SNAP = JSON.parse(readFileSync(new URL("../../samples/aero-gauge-2026-11-27.json", import.meta.url), "utf8")) as {
  block: number;
  timestamp: number;
  earlier: { block: number; timestamp: number; projectedCumulativeRewardShare: string };
  words: Record<string, string>;
};
const POOL = AERO_DEX.pools.USDC_cbZEC.address.toLowerCase();
const GAUGE = AERO_DEX.pools.USDC_cbZEC.gauge.toLowerCase();
const LV = AERO_DEX.leafVoter.toLowerCase();
const GF = AERO_DEX.gaugeFactory.toLowerCase();
const PRICE_POOL = AERO_USDC_PRICE_POOL;
const word = (v: bigint) => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, "0");

interface World {
  block: number;
  timestamp: number;
  share: bigint;
  /** Override any (target, selector) with a raw answer, or throw for it. */
  raw?: (target: string, sel: string) => string | undefined;
  activated?: boolean;
  /** LeafVoter.chainStatus(): 0 None, 1 Active, 2 Paused, 3 Suspended, 4 Sunset (Addendum 37). */
  chainStatus?: bigint;
  cap?: bigint;
  referralPips?: bigint;
  staked?: bigint;
  aeroToken0?: string;
}

function transport(world: World) {
  const w = SNAP.words;
  const calls: string[] = [];
  const answerCall = (params: unknown[]): string => {
    const { to, data } = params[0] as { to: string; data: string };
    const target = to.toLowerCase();
    const sel = data.slice(0, 10);
    calls.push(`${target}:${sel}:${String(params[1])}`);
    const raw = world.raw?.(target, sel);
    if (raw !== undefined) return raw;
    const arg = data.slice(10);
    if (target === LV && sel === AERO_SEL.projectedCumulativeRewardShare) {
      assert.equal(arg, GAUGE.slice(2).padStart(64, "0"));
      return `0x${word(world.share)}`;
    }
    if (target === LV && sel === AERO_SEL.isActivated) return `0x${word(world.activated === false ? 0n : 1n)}`;
    if (target === LV && sel === AERO_SEL.chainStatus) return world.chainStatus === undefined ? w["leafVoter.chainStatus"]! : `0x${word(world.chainStatus)}`;
    if (target === GF && sel === AERO_SEL.emissionCap) return world.cap === undefined ? w["gaugeFactory.emissionCap"]! : `0x${word(world.cap)}`;
    if (target === GF && sel === AERO_SEL.referralConfig) {
      return world.referralPips === undefined ? w["gaugeFactory.referralConfig"]! : `0x${word(0x1234n)}${word(world.referralPips)}`;
    }
    if (target === POOL && sel === AERO_SEL.slot0) return w["cbzec.slot0"]!;
    if (target === POOL && sel === AERO_SEL.stakedLiquidity) return world.staked === undefined ? w["cbzec.stakedLiquidity"]! : `0x${word(world.staked)}`;
    if (target === POOL && sel === AERO_SEL.fee) return w["cbzec.fee"]!;
    if (target === POOL && sel === AERO_SEL.observe) return w["cbzec.observe1800"]!;
    if (target === PRICE_POOL && sel === AERO_SEL.observe) return w["aeroUsdc.observe1800"]!;
    if (target === PRICE_POOL && sel === AERO_SEL.token0) return world.aeroToken0 ?? w["aeroUsdc.token0"]!;
    if (target === PRICE_POOL && sel === AERO_SEL.token1) return w["aeroUsdc.token1"]!;
    throw new Error(`unexpected eth_call to=${to} sel=${sel}`);
  };
  const answer = (r: { method: string; params: unknown[] }): unknown => {
    if (r.method === "eth_blockNumber") return `0x${(world.block + 20).toString(16)}`;
    if (r.method === "eth_getBlockByNumber") {
      assert.equal(r.params[0], `0x${world.block.toString(16)}`, "the block read is the tip less 20");
      return { timestamp: `0x${world.timestamp.toString(16)}` };
    }
    if (r.method === "eth_call") return answerCall(r.params);
    throw new Error(`unexpected method ${r.method}`);
  };
  const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const reply = (r: { id: number; method: string; params: unknown[] }) => {
      try {
        return { jsonrpc: "2.0", id: r.id, result: answer(r) };
      } catch (e) {
        return { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: (e as Error).message } };
      }
    };
    const out = Array.isArray(body) ? body.map(reply) : reply(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** A source and a mutable world: the earlier block first, then the snapshot's block. */
function rig(over: Partial<World> = {}) {
  const world: World = {
    block: SNAP.earlier.block,
    timestamp: SNAP.earlier.timestamp,
    share: BigInt(SNAP.earlier.projectedCumulativeRewardShare),
    ...over,
  };
  const t = transport(world);
  const src = new AeroGaugeSource(new RpcClient("http://mock.invalid", { fetchImpl: t.fetchImpl, retries: 0 }));
  const atSnapshot = () => {
    world.block = SNAP.block;
    world.timestamp = SNAP.timestamp;
    world.share = BigInt(SNAP.words["leafVoter.projectedCumulativeRewardShare"]!);
  };
  return { src, world, t, atSnapshot };
}

const ID = "aero-xyz-usdc-cbzec";

/** Take MIN_STAKED_SAMPLES readings so the staked anchor is corroborated; the last is at the snapshot. */
async function corroborated(r: ReturnType<typeof rig>) {
  await r.src.sample(ID); // earlier block: no pace yet
  r.atSnapshot();
  let s = await r.src.sample(ID);
  for (let i = 2; i < MIN_STAKED_SAMPLES; i++) {
    r.world.block += 300; // 60 s later, same share pace
    r.world.timestamp += 60;
    r.world.share += 133_327_707_844_190_255n * 60n;
    s = await r.src.sample(ID);
  }
  return s;
}

test("selectors are keccak prefixes of Aero's signatures; the AERO price pool is Aero's AERO/USDC spacing-200 pool", () => {
  const sig: Record<keyof typeof AERO_SEL, string> = {
    projectedCumulativeRewardShare: "projectedCumulativeRewardShare(address)",
    isActivated: "isActivated(address)",
    chainStatus: "chainStatus()",
    emissionCap: "emissionCap(address)",
    referralConfig: "referralConfig(address)",
    slot0: "slot0()",
    stakedLiquidity: "stakedLiquidity()",
    fee: "fee()",
    observe: "observe(uint32[])",
    token0: "token0()",
    token1: "token1()",
  };
  for (const [k, s] of Object.entries(sig) as [keyof typeof AERO_SEL, string][]) {
    assert.equal(AERO_SEL[k], "0x" + keccak256Hex(s).slice(0, 8), k);
  }
  assert.equal(AERO_USDC_PRICE_POOL, "0xd0acf293547457fb4fe9ee32ca93e89497626816");
  assert.equal(TWAP_SECONDS, 1800);
  assert.ok(MIN_PACE_WINDOW_S >= 30 && MAX_PACE_WINDOW_S <= 3600);
});

test("first reading: no pace, so no rate and no APR (fail closed); every call is pinned to the tip less 20", async () => {
  const r = rig();
  const s = await r.src.sample(ID);
  assert.equal(s.paceWeiPerSec, null);
  assert.equal(s.rewardRateWeiPerSec, "0");
  assert.equal(s.aprByWidthPct, null);
  assert.equal(s.reason, "pace_unmeasured");
  assert.equal(s.block, SNAP.earlier.block);
  const tag = `0x${SNAP.earlier.block.toString(16)}`;
  assert.ok(r.t.calls.every((c) => c.endsWith(`:${tag}`)), "every eth_call is pinned to one block");
});

test("the real words: the pace over 300 s is above the cap, so the cap is the rate; prices are the 30-minute averages", async () => {
  const r = rig();
  await r.src.sample(ID);
  r.atSnapshot();
  const s = await r.src.sample(ID);
  // (334,060,095,759,791,661,528,079 − 334,020,095,446,011,618,542,579) ÷ 300 s
  assert.equal(s.paceWeiPerSec, "133334379266809951"); // integer division, floored
  assert.equal(s.emissionCapWeiPerSec, "133327707844190255");
  assert.equal(s.rewardRateWeiPerSec, "133327707844190255", "min(pace, cap)");
  assert.equal(s.referralPips, 0);
  assert.equal(s.activated, true);
  assert.equal(s.feePips, 1409, "the hook moved the fee from 1,384 pips six minutes earlier (Addendum 29)");
  assert.equal(s.stakedLiquidity, "11992609637149");
  // AERO: tick −285,393 over 1,800 s (token0 AERO, token1 USDC) → 1.0001^−285393 × 10^12
  assert.equal(s.aeroTwapTick, -285393);
  assert.ok(Math.abs(s.aeroUsd - 0.40379) < 0.0001, String(s.aeroUsd));
  // cbZEC: −20,220.08 rounds toward −∞ (Uniswap's OracleLibrary) → −20,221; USDC per cbZEC = 100 ÷ 1.0001^tick
  assert.equal(s.cbzecTwapTick, -20221);
  assert.ok(Math.abs(s.cbzecUsd - 755.34) < 0.01, String(s.cbzecUsd));
  assert.equal(s.aprByWidthPct, null, "the staked anchor is not corroborated yet");
  assert.equal(s.reason, "insufficient_samples");
});

test("once the staked anchor is corroborated: an APR for every Aero preset width, from the shared model", async () => {
  const r = rig();
  const s = await corroborated(r);
  assert.equal(s.corroborated, true);
  assert.equal(s.reason, undefined);
  const apr = s.aprByWidthPct!;
  assert.deepEqual(Object.keys(apr), AERO_RANGE_PRESETS.map((p) => String(p.rangeWidthBps)));
  for (const p of AERO_RANGE_PRESETS) {
    const want = emissionsAprPct({
      rewardRateWeiPerSec: BigInt(s.rewardRateWeiPerSec),
      aeroUsd: s.aeroUsd,
      stakedLiquidity: Number(s.stakedLiquidity),
      sqrtPriceX96: BigInt(s.sqrtPriceX96),
      token1Decimals: 8,
      token1Usd: s.cbzecUsd,
      halfWidth: priceHalfWidth(p.rangeWidthBps),
    })!;
    assert.equal(apr[String(p.rangeWidthBps)], Math.round(want * 100) / 100, p.preset);
  }
  // Narrower ranges concentrate the same emissions on less capital.
  const v = AERO_RANGE_PRESETS.map((p) => apr[String(p.rangeWidthBps)]!);
  assert.ok(v[0]! > v[1]! && v[1]! > v[2]! && v[2]! > v[3]! && v[3]! > 0, JSON.stringify(apr));
});

test("a referral share comes off the rate; a gauge that is not activated or has a zero cap pays nothing", async () => {
  {
    const r = rig({ referralPips: 50_000n }); // 5 %, Aero's maxShareCap today
    await r.src.sample(ID);
    r.atSnapshot();
    const s = await r.src.sample(ID);
    assert.equal(s.referralPips, 50_000);
    assert.equal(s.rewardRateWeiPerSec, ((133327707844190255n * 950_000n) / 1_000_000n).toString());
  }
  {
    const r = rig({ activated: false });
    await r.src.sample(ID);
    r.atSnapshot();
    const s = await r.src.sample(ID);
    assert.equal(s.activated, false);
    assert.equal(s.rewardRateWeiPerSec, "0");
    assert.equal(s.reason, "not_emitting");
  }
  {
    const r = rig({ cap: 0n });
    await r.src.sample(ID);
    r.atSnapshot();
    const s = await r.src.sample(ID);
    assert.equal(s.rewardRateWeiPerSec, "0");
    assert.equal(s.reason, "not_emitting");
  }
});

test("RT-20261127-20: while Aero's chain is not Active the gauge source serves no emissions (claims revert or accrue nothing)", async () => {
  // The real word at the snapshot block is Active (1): the corroborated sample above pays.
  for (const status of [0n, 2n, 3n, 4n]) {
    const r = rig({ chainStatus: status });
    const s = await corroborated(r);
    assert.equal(s.chainStatus, Number(status));
    assert.equal(s.rewardRateWeiPerSec, "0", `status ${status}: no rate`);
    assert.equal(s.reason, "not_emitting", `status ${status}`);
    assert.deepEqual(
      s.aprByWidthPct,
      Object.fromEntries(AERO_RANGE_PRESETS.map((p) => [String(p.rangeWidthBps), 0])),
      `status ${status}: the served APR is fees only`
    );
  }
  {
    const r = rig();
    const s = await corroborated(r);
    assert.equal(s.chainStatus, 1, "the real word: Active");
    assert.notEqual(s.rewardRateWeiPerSec, "0");
  }
  {
    const r = rig({ raw: (t, s) => (t === LV && s === AERO_SEL.chainStatus ? "0x" : undefined) });
    await assert.rejects(r.src.sample(ID), /chainStatus/, "an unreadable status throws (the caller keeps the old sample)");
  }
});

test("a share that goes backwards, a window too short or too long: no pace (never a guess)", async () => {
  {
    const r = rig();
    await r.src.sample(ID);
    r.atSnapshot();
    r.world.share = BigInt(SNAP.earlier.projectedCumulativeRewardShare) - 1n;
    const s = await r.src.sample(ID);
    assert.equal(s.paceWeiPerSec, null);
    assert.equal(s.reason, "pace_unmeasured");
  }
  {
    const r = rig();
    await r.src.sample(ID);
    r.world.block += 50;
    r.world.timestamp += MIN_PACE_WINDOW_S - 1;
    r.world.share += 10n ** 18n;
    const s = await r.src.sample(ID);
    assert.equal(s.paceWeiPerSec, null, "too short a window to read a pace from");
  }
  {
    const r = rig();
    await r.src.sample(ID);
    r.world.block += 100_000;
    r.world.timestamp += MAX_PACE_WINDOW_S + 1;
    r.world.share += 10n ** 22n;
    const s = await r.src.sample(ID);
    assert.equal(s.paceWeiPerSec, null, "an average over hours does not describe the rate now");
  }
});

test("strict reads: a price pool that is not AERO/USDC, a short word, or a reverted call throws (the caller keeps the old sample)", async () => {
  {
    const r = rig({ aeroToken0: `0x${"0".repeat(24)}${"11".repeat(20)}` });
    await assert.rejects(r.src.sample(ID), /AERO\/USDC/);
  }
  {
    const r = rig({ raw: (t, s) => (t === POOL && s === AERO_SEL.stakedLiquidity ? "0x1234" : undefined) });
    await assert.rejects(r.src.sample(ID), /stakedLiquidity/);
  }
  {
    const r = rig({ raw: (t, s) => (t === PRICE_POOL && s === AERO_SEL.observe ? "0x" : undefined) });
    await assert.rejects(r.src.sample(ID), /observe/);
  }
  {
    const r = rig();
    await assert.rejects(r.src.sample("aero-cbzec-usdc"), /not an Aero pool/);
  }
});

test("the shared entry this source reads is the Aero pool and gauge", () => {
  const p = poolById(ID)!;
  assert.equal(p.dex, "AERO");
  assert.equal(p.poolAddress!.toLowerCase(), POOL);
  assert.equal(p.gauge!.toLowerCase(), GAUGE);
});
