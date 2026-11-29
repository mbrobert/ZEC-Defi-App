/**
 * An honest Base chain for the cbZEC lane tests (MASTER-PLAN Next up 1): every answer is the deploy's, at
 * VERIFIED-BASE-FACTS Addendum 30's numbers. `over` replaces one answer per "<contract>.<fn>" (a value, an Error, or
 * a function of the call). Every call is encoded against its ABI first, as viem does before any request.
 */
import { encodeFunctionData, getAddress, type Address } from "viem";
import { BASE_TOKENS, CHAINLINK_ZEC_USD, AERO_DEX, MORPHO_BLUE } from "@zyo/shared";
import type { ReadClient } from "../../lib/reads";
import type { CbzecPins } from "../../lib/env";

export const REGISTRY = getAddress("0x5555555555555555555555555555555555555555");
export const VENUE = getAddress("0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a");
export const GUARD = getAddress("0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b");
export const ACCOUNT = getAddress("0x2222222222222222222222222222222222222222");
export const ATK = getAddress("0xa77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5");
export const ZERO = "0x0000000000000000000000000000000000000000";
export const PINS: CbzecPins = { status: "pinned", venue: VENUE, guard: GUARD };
export const M = MORPHO_BLUE.cbZecMarket;
// Addendum 30 (block 63,099,130): 745.73894 USDC per cbZEC, as the market's oracle scales it (1e36, 6 vs 8 decimals)
export const PRICE_1E36 = 7_457_389_400_000_000_000_000_000_000_000_000_000n;

export type Call = { address: string; functionName: string; args?: readonly unknown[] };
export const eq = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** An honest chain: every answer is the deploy's. `over` replaces one answer (a value or an Error) per "<contract>.<fn>". */
export function chain(over: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const answer = (c: Call): unknown => {
    const who = eq(c.address, REGISTRY) ? "registry" : eq(c.address, VENUE) ? "venue" : eq(c.address, GUARD) ? "guard" : eq(c.address, MORPHO_BLUE.address) ? "morpho" : eq(c.address, CHAINLINK_ZEC_USD) ? "feed" : eq(c.address, AERO_DEX.pools.USDC_cbZEC.address) ? "pool" : `other:${c.address}`;
    const key = `${who}.${c.functionName}`;
    asked.push(key);
    if (key in over) {
      const v = over[key];
      if (v instanceof Error) throw v;
      return typeof v === "function" ? (v as (c: Call) => unknown)(c) : v;
    }
    switch (key) {
      case "registry.venueOf":
        return VENUE;
      case "registry.pendingVenue":
        return { venue: ZERO, priceFeed: ZERO, eta: 0n };
      case "registry.isEnabled":
        return true;
      case "venue.MORPHO":
        return MORPHO_BLUE.address;
      case "venue.REGISTRY":
        return REGISTRY;
      case "venue.LOAN_TOKEN":
        return BASE_TOKENS.USDC.address;
      case "venue.marketIdOf":
        return MORPHO_BLUE.marketIds.cbZEC_USDC;
      case "venue.marketParamsOf":
        return { loanToken: M.loanToken, collateralToken: M.collateralToken, oracle: M.oracle, irm: M.irm, lltv: M.lltv };
      case "venue.entryGuardOf":
        return GUARD;
      case "venue.MAX_ORACLE_GAP_BPS":
        return 50n;
      case "venue.oraclePrice":
        return PRICE_1E36;
      case "venue.borrowRateRay":
        return 50_000_000_000_000_000_000_000_000n; // 5 % a year, RAY
      case "venue.healthFactor":
        return 2n ** 256n - 1n; // no debt yet
      case "venue.checkEntry":
        return undefined;
      case "guard.FEED":
        return CHAINLINK_ZEC_USD;
      case "guard.POOL":
        return AERO_DEX.pools.USDC_cbZEC.address;
      case "guard.maxAge":
        return 90_000n;
      // the rest of D21 (RT-20261128-8), as Deploy.s.sol's defaults deploy them; the sequencer feed is Addendum 22's
      case "guard.maxDeviationBps":
        return 300n;
      case "guard.twapWindow":
        return 1_800; // uint32 → a number in viem
      case "guard.gracePeriod":
        return 3_600n;
      case "guard.SEQUENCER_FEED":
        return "0xBCF85224fc0756B9Fa45aA7892530B47e10b6433";
      case "morpho.market":
        return [3_606_824_640_991n, 3_564_351_999_964_586_930n, 3_087_063_867_389n, 3_046_659_289_337_916_574n, 1_795_810_061n, 0n];
      case "morpho.position":
        return [0n, 0n, 0n];
      case "feed.latestRoundData":
        return [1n, 745_738_940_000_000_000_000n, 1_795_805_632n, 1_795_805_645n, 1n];
      case "feed.decimals":
        return 18;
      case "pool.token0":
        return BASE_TOKENS.USDC.address;
      case "pool.slot0":
        return [sqrtPriceX96ForUsdPerCbZec(743.47), 0, 0, 0, 0, true];
      default:
        throw new Error(`unexpected ${key}`);
    }
  };
  const client = {
    async multicall() {
      throw new Error("no multicall3 here");
    },
    async readContract(c: Call & { abi: readonly unknown[] }) {
      // As viem does before any request: a function missing from the ABI throws here, not on the chain (review of 4cf9d5d).
      (encodeFunctionData as (x: unknown) => unknown)({ abi: c.abi, functionName: c.functionName, args: c.args ?? [] });
      return answer(c);
    },
    async getCode({ address }: { address: string }) {
      return eq(address, VENUE) ? "0x60aa" + "47b1d1d0".repeat(1) : "0x60";
    },
  } as unknown as ReadClient;
  return { client, asked };
}

/** The Aero pool's sqrtPriceX96 for a USDC-per-cbZEC price (USDC is token0, 6 decimals; cbZEC token1, 8). Test-only, float. */
export function sqrtPriceX96ForUsdPerCbZec(usd: number): bigint {
  const raw = (1 / usd) * 1e2; // cbZEC base units per USDC base unit
  return BigInt(Math.round(Math.sqrt(raw) * 2 ** 48)) * 2n ** 48n;
}
