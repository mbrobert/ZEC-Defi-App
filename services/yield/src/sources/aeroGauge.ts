/**
 * Aero (aero.xyz) gauge emissions source — the launch pool's forecast input (MASTER-PLAN 7b-2, D19, D25).
 *
 * Aero's gauge has no `rewardRate` / `periodFinish` (VERIFIED-BASE-FACTS Addendum 27 §1). It accrues, per second,
 * the lesser of what voters' allocations give it and its `emissionCap`, as a cumulative share the LeafVoter
 * projects (`projectedCumulativeRewardShare(gauge)`, AERO wei, Addendum 26 §3). So the rate is MEASURED:
 *
 *   pace = Δ projectedCumulativeRewardShare ÷ Δ block timestamp   (two readings MIN_PACE_WINDOW_S..MAX_PACE_WINDOW_S apart)
 *   rate = min(pace, emissionCap) × (1 − referral share)          (0 unless the LeafVoter says the gauge is activated
 *                                                                  and its chain status is Active)
 *
 * The pace comes from this source's own consecutive readings, not from two archive reads, so any RPC serves it;
 * the first reading has no pace and publishes no rate (fail closed). The LeafVoter's `chainStatus()` must read
 * Active (1): while Aero's Safe holds the chain Paused, Suspended or Sunset, a claim reverts or the chain accrues
 * nothing, and the projected share can keep moving all the same (Addendum 37 §1, RT-20261127-20), so the served
 * emissions APR is 0 and the forecast is fees only. The cap is applied even though the chain
 * applies it too: a misread or a share that jumps must never be served above what the gauge can pay. The cap and
 * the referral share are Aero's multisig's to move with no notice (Addendum 26 §2), so the rate is a reading that
 * moves, served with its block and stale by the clock like every other sample.
 *
 * Prices come from 30-minute averages (`observe([1800, 0])`, mean tick rounded toward −∞ as Uniswap's OracleLibrary
 * does), which one block cannot move: AERO from Aero's AERO/USDC spacing-200 pool (Addendum 29, the deepest of the
 * three, Addendum 27 §5; its token0/token1 are checked to be AERO/USDC before it is trusted) and cbZEC from the
 * USDC/cbZEC pool itself. The APR per width is the shared model's (`emissionsAprPct`), at the four Aero presets,
 * over the staked liquidity filtered by the same anchor rule as the Aerodrome source (`StakedLiquidityFilter`).
 *
 * STRICT DECODING: every return must be exactly the declared word count; anything else throws and the caller
 * keeps its previous sample (served stale) or none.
 */
import { AERO_DEX, AERO_RANGE_PRESETS, BASE_TOKENS, poolById } from "@zyo/shared";
import { emissionsAprPct, priceHalfWidth, round2 } from "../model.js";
import { GaugeDecodeError, StakedLiquidityFilter } from "./gauges.js";
import type { RpcClient } from "./rpc.js";
import type { Address, AeroEmissionsSample } from "../types.js";

/** Selectors — pinned; re-derived from the signatures in test/aero-gauge.test.ts. */
export const AERO_SEL = {
  projectedCumulativeRewardShare: "0x768cb01a", // LeafVoter
  isActivated: "0xc9faa7c5", // LeafVoter
  chainStatus: "0xba876515", // LeafVoter → uint8 enum ChainStatus { None, Active, Paused, Suspended, Sunset }
  emissionCap: "0x27a0100a", // CLGaugeFactory → uint128 wei/s
  referralConfig: "0xab302544", // CLGaugeFactory → (address, uint256 share in pips)
  slot0: "0x3850c7bd",
  stakedLiquidity: "0x3ab04b20",
  fee: "0xddca3f43",
  observe: "0x883bdbfd",
  token0: "0x0dfe1681",
  token1: "0xd21220a7",
} as const;

/** Aero's AERO/USDC pool, spacing 200 (token0 AERO, token1 USDC; read 2026-11-27, Addendum 29). */
export const AERO_USDC_PRICE_POOL: Address = "0xd0acf293547457fb4fe9ee32ca93e89497626816";
/** The averaging window for both prices. Both pools held at least 900 observations on 2026-11-27. */
export const TWAP_SECONDS = 1800;
/** A pace is read only from two readings at least this far apart (a few blocks say nothing) … */
export const MIN_PACE_WINDOW_S = 30;
/** … and at most this far: an average over hours does not describe the rate now (votes and caps move it). */
export const MAX_PACE_WINDOW_S = 3600;
/** Read this many blocks behind the tip: some public RPCs answer `null` for the newest blocks. */
export const TIP_LAG_BLOCKS = 20;

const PIPS = 1_000_000n;
/** `IVoterCommon.ChainStatus.Active` (Addendum 37 §1): the only status in which a claim pays and the chain accrues. */
export const CHAIN_ACTIVE = 1n;
const LN_TICK = Math.log(1.0001);
const LEAF_VOTER = AERO_DEX.leafVoter.toLowerCase() as Address;
const GAUGE_FACTORY = AERO_DEX.gaugeFactory.toLowerCase() as Address;
const AERO_TOKEN = AERO_DEX.rewardToken.address.toLowerCase();
const USDC_TOKEN = BASE_TOKENS.USDC.address.toLowerCase();

function hexOf(pool: string, raw: string | undefined, words: number, what: string): string {
  const hex = (raw ?? "").replace(/^0x/, "");
  if (!hex) throw new GaugeDecodeError(pool, what, "empty return (reverted or wrong address)");
  if (!/^[0-9a-fA-F]+$/.test(hex)) throw new GaugeDecodeError(pool, what, "non-hex return");
  if (hex.length !== words * 64) throw new GaugeDecodeError(pool, what, `expected ${words} words, got ${hex.length / 64}`);
  return hex;
}

const wordAt = (hex: string, i: number) => hex.slice(i * 64, (i + 1) * 64);
const u = (w: string) => BigInt(`0x${w}`);
const s256 = (w: string) => {
  const v = u(w);
  return v >> 255n ? v - (1n << 256n) : v;
};
const arg = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");

/** `observe([TWAP_SECONDS, 0])` → the mean tick, rounded toward −∞ (Uniswap v3 OracleLibrary.consult). */
function meanTick(pool: string, raw: string | undefined): number {
  // (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s), two entries each: 8 words.
  const hex = hexOf(pool, raw, 8, "observe");
  if (u(wordAt(hex, 0)) !== 0x40n || u(wordAt(hex, 1)) !== 0xa0n || u(wordAt(hex, 2)) !== 2n || u(wordAt(hex, 5)) !== 2n) {
    throw new GaugeDecodeError(pool, "observe", "unexpected array layout");
  }
  const delta = s256(wordAt(hex, 4)) - s256(wordAt(hex, 3));
  const secs = BigInt(TWAP_SECONDS);
  let tick = delta / secs; // BigInt division truncates toward zero
  if (delta < 0n && delta % secs !== 0n) tick -= 1n;
  return Number(tick);
}

const STANDARD_TOKEN0_WORD = arg(AERO_TOKEN);
const STANDARD_TOKEN1_WORD = arg(USDC_TOKEN);

export class AeroGaugeSource {
  /** gauge → the last reading the pace is measured from. */
  private last = new Map<string, { share: bigint; ts: number }>();
  private readonly staked: StakedLiquidityFilter;
  private pricePoolChecked = false;

  constructor(
    private readonly rpc: RpcClient,
    maxSamples = 12
  ) {
    this.staked = new StakedLiquidityFilter(maxSamples);
  }

  /** One sample for a curated Aero pool. Throws when the chain data cannot be read. */
  async sample(poolId: string): Promise<AeroEmissionsSample> {
    const entry = poolById(poolId);
    if (!entry || entry.dex !== "AERO" || !entry.poolAddress || !entry.gauge) {
      throw new Error(`${poolId}: not an Aero pool with a gauge in the curated registry`);
    }
    const pool = entry.poolAddress.toLowerCase() as Address;
    const gauge = entry.gauge.toLowerCase() as Address;

    const block = (await this.rpc.blockNumber()) - TIP_LAG_BLOCKS;
    const ts = await this.rpc.blockTimestamp(block);
    const tag = `0x${block.toString(16)}`;
    const observeArg =
      "0000000000000000000000000000000000000000000000000000000000000020" + // offset
      "0000000000000000000000000000000000000000000000000000000000000002" + // length
      TWAP_SECONDS.toString(16).padStart(64, "0") +
      "0".repeat(64);
    const call = (to: string, data: string) => ({ method: "eth_call", params: [{ to, data }, tag] });
    const batch = [
      call(LEAF_VOTER, AERO_SEL.projectedCumulativeRewardShare + arg(gauge)),
      call(LEAF_VOTER, AERO_SEL.isActivated + arg(gauge)),
      call(LEAF_VOTER, AERO_SEL.chainStatus),
      call(GAUGE_FACTORY, AERO_SEL.emissionCap + arg(gauge)),
      call(GAUGE_FACTORY, AERO_SEL.referralConfig + arg(gauge)),
      call(pool, AERO_SEL.slot0),
      call(pool, AERO_SEL.stakedLiquidity),
      call(pool, AERO_SEL.fee),
      call(pool, AERO_SEL.observe + observeArg),
      call(AERO_USDC_PRICE_POOL, AERO_SEL.observe + observeArg),
    ];
    if (!this.pricePoolChecked) {
      batch.push(call(AERO_USDC_PRICE_POOL, AERO_SEL.token0), call(AERO_USDC_PRICE_POOL, AERO_SEL.token1));
    }
    const r = await this.rpc.callMany<string>(batch);
    if (r.length !== batch.length) throw new GaugeDecodeError(pool, "batch", `expected ${batch.length} results, got ${r.length}`);

    if (!this.pricePoolChecked) {
      const t0 = hexOf(AERO_USDC_PRICE_POOL, r[10], 1, "token0");
      const t1 = hexOf(AERO_USDC_PRICE_POOL, r[11], 1, "token1");
      if (t0.toLowerCase() !== STANDARD_TOKEN0_WORD || t1.toLowerCase() !== STANDARD_TOKEN1_WORD) {
        throw new GaugeDecodeError(AERO_USDC_PRICE_POOL, "token0/token1", "the price pool is not Aero's AERO/USDC");
      }
      this.pricePoolChecked = true;
    }

    const share = u(hexOf(gauge, r[0], 1, "projectedCumulativeRewardShare"));
    const activated = u(hexOf(gauge, r[1], 1, "isActivated")) === 1n;
    const chainStatus = u(hexOf(LEAF_VOTER, r[2], 1, "chainStatus"));
    if (chainStatus > 255n) throw new GaugeDecodeError(LEAF_VOTER, "chainStatus", `${chainStatus} is not a uint8`);
    const cap = u(hexOf(gauge, r[3], 1, "emissionCap"));
    const referralPips = u(wordAt(hexOf(gauge, r[4], 2, "referralConfig"), 1));
    if (referralPips > PIPS) throw new GaugeDecodeError(gauge, "referralConfig", `share ${referralPips} pips is above 100 %`);
    const slot0 = hexOf(pool, r[5], 6, "slot0");
    const sqrtPriceX96 = u(wordAt(slot0, 0));
    if (sqrtPriceX96 === 0n) throw new GaugeDecodeError(pool, "slot0", "sqrtPriceX96 is 0 (uninitialized pool)");
    const stakedLiquidity = u(hexOf(pool, r[6], 1, "stakedLiquidity"));
    const feePips = Number(u(hexOf(pool, r[7], 1, "fee")));
    const cbzecTwapTick = meanTick(pool, r[8]);
    const aeroTwapTick = meanTick(AERO_USDC_PRICE_POOL, r[9]);

    // token0 USDC (6), token1 cbZEC (8): cbZEC per USDC = 1.0001^tick × 10^(6−8), so USDC per cbZEC = 100 ÷ 1.0001^tick.
    const cbzecUsd = 100 / Math.exp(cbzecTwapTick * LN_TICK);
    // token0 AERO (18), token1 USDC (6): USDC per AERO = 1.0001^tick × 10^(18−6).
    const aeroUsd = Math.exp(aeroTwapTick * LN_TICK) * 1e12;
    if (!(cbzecUsd > 0 && Number.isFinite(cbzecUsd)) || !(aeroUsd > 0 && Number.isFinite(aeroUsd))) {
      throw new GaugeDecodeError(pool, "observe", "a mean tick gave no usable price");
    }

    // The pace, from this source's previous reading of the same gauge.
    const prev = this.last.get(gauge);
    let pace: bigint | null = null;
    if (prev && share >= prev.share) {
      const dt = ts - prev.ts;
      if (dt >= MIN_PACE_WINDOW_S && dt <= MAX_PACE_WINDOW_S) pace = (share - prev.share) / BigInt(dt);
    }
    // Keep the earlier reading while the window is still too short, so the next sample can measure from it.
    const tooSoon = prev !== undefined && share >= prev.share && ts - prev.ts < MIN_PACE_WINDOW_S;
    if (!tooSoon) this.last.set(gauge, { share, ts });

    const emitting = activated && chainStatus === CHAIN_ACTIVE && cap > 0n;
    const capped = pace === null ? null : pace < cap ? pace : cap;
    const rate = emitting && capped !== null ? (capped * (PIPS - referralPips)) / PIPS : 0n;

    const { outlier, corroborated, samples, average } = this.staked.accept(pool, Number(stakedLiquidity));

    let reason: AeroEmissionsSample["reason"];
    if (!emitting) reason = "not_emitting";
    else if (pace === null) reason = "pace_unmeasured";
    else if (!corroborated) reason = "insufficient_samples";
    else if (outlier) reason = "outlier";

    let aprByWidthPct: Record<string, number> | null = null;
    if (reason === undefined) {
      aprByWidthPct = {};
      for (const p of AERO_RANGE_PRESETS) {
        const apr = emissionsAprPct({
          rewardRateWeiPerSec: rate,
          aeroUsd,
          stakedLiquidity: average,
          sqrtPriceX96,
          token1Decimals: BASE_TOKENS.cbZEC.decimals,
          token1Usd: cbzecUsd,
          halfWidth: priceHalfWidth(p.rangeWidthBps),
        });
        if (apr === null) {
          aprByWidthPct = null;
          reason = "no_staked_liquidity";
          break;
        }
        aprByWidthPct[String(p.rangeWidthBps)] = round2(apr);
      }
    } else if (reason === "not_emitting") {
      aprByWidthPct = Object.fromEntries(AERO_RANGE_PRESETS.map((p) => [String(p.rangeWidthBps), 0]));
    }

    return {
      poolId,
      pool,
      gauge,
      block,
      blockTimestamp: ts,
      activated,
      chainStatus: Number(chainStatus),
      emissionCapWeiPerSec: cap.toString(),
      referralPips: Number(referralPips),
      paceWeiPerSec: pace === null ? null : pace.toString(),
      rewardRateWeiPerSec: rate.toString(),
      stakedLiquidity: stakedLiquidity.toString(),
      samples,
      corroborated,
      outlier,
      sqrtPriceX96: sqrtPriceX96.toString(),
      feePips,
      aeroTwapTick,
      aeroUsd,
      cbzecTwapTick,
      cbzecUsd,
      aprByWidthPct,
      ...(reason ? { reason } : {}),
      sampledAt: new Date(ts * 1000).toISOString(),
    };
  }
}
