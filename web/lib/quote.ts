/**
 * The swap quote an unwind must carry.
 *
 * `ISwapAdapter.swap` no longer takes a bare `minOut`: it takes
 * `(quotedIn, quotedOut, maxSlippageBps)` and enforces
 *
 *     amountIn × quotedOut / quotedIn × (10000 − maxSlippageBps) / 10000
 *
 * on the amount ACTUALLY swapped, capped at 500 bps on chain. "Accept one base
 * unit" cannot be expressed any more — and the web's old
 * `swapMinOut: minOutUsdc > 0n ? minOutUsdc : 1n` fallback, which silently
 * degraded a missing indexer value into "accept anything", is gone with it.
 *
 * So this module FETCHES a real quote before anything is signed:
 *
 *   • the pool's live sqrtPriceX96 is the quote — it is the price the swap
 *     will actually execute near, so the floor is tight and the transaction
 *     does not revert for no reason. A sandwich happens AFTER this read, and
 *     the floor is exactly what bounds it;
 *   • the Aave oracle (Chainlink under the hood) is a cross-check. When the
 *     pool and the oracle disagree by more than MAX_QUOTE_DIVERGENCE the pool
 *     is not a safe thing to quote from — a price somebody has already moved —
 *     so we refuse and say so in plain words instead of signing into it;
 *   • the floor itself is READ from `AerodromeSwapAdapter.minOutFor`, the same
 *     pure code the swap enforces, so the number shown is the number applied.
 *
 * Every failure here is a refusal with a sentence, never a smaller number.
 */
import type { Address } from "viem";
import { curatedPoolByAddress } from "@zyo/shared";
import { AAVE_V3, BASE_TOKENS } from "./chain";
import { AAVE_ORACLE_ABI, ERC20_ABI } from "./abi/aave";
import { AERODROME_CLPOOL_ABI, SWAP_ADAPTER_ABI } from "./abi/oilskin";
import { encodeRouteData, MAX_SWAP_SLIPPAGE_BPS, type Deployment, type QuotedSwap } from "./plan";
import { safeMulticall, type ReadClient } from "./reads";
import { Q96 } from "./tickmath";
import { CBZEC_PRICE_MAX_AGE_S, readZecUsd } from "./cbzec";

/**
 * How far the pool may sit from the oracle before we refuse to quote from it.
 * 3% — wider than any honest spread on the curated pools, far narrower than a
 * profitable manipulation.
 */
export const MAX_QUOTE_DIVERGENCE = 0.03;

export class QuoteRefused extends Error {
  /**
   * `retryable` false (Next up 102) for a refusal no retry can change — a pool off Oilskin's list, a route that would
   * reach another pool, a pool without USDC — so the screen offers no "Quote again" that cannot work.
   */
  constructor(
    public readonly plain: string,
    public readonly retryable: boolean = true,
  ) {
    super(plain);
    this.name = "QuoteRefused";
  }
}

/** What the Close screen shows for a failed quote, and whether a retry can help (Next up 102). */
export function quoteErrorView(e: unknown): { text: string; retryable: boolean } {
  if (e instanceof QuoteRefused) return { text: e.plain, retryable: e.retryable };
  return { text: `The swap could not be quoted, so the Close cannot be signed yet: ${(e as Error)?.message ?? String(e)}`, retryable: true };
}

const USDC = BASE_TOKENS.USDC;

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

/**
 * Human price of token1 in units of token0 from sqrtPriceX96 — i.e. how many
 * token1 one token0 buys, decimals-adjusted. Kept in floating point on
 * purpose: it becomes an integer `quotedOut` immediately below, and the CHAIN
 * does the exact arithmetic from that integer.
 */
export function poolPriceToken0InToken1(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  const s = Number(sqrtPriceX96) / Number(Q96);
  return s * s * Math.pow(10, decimals0 - decimals1);
}

export interface QuoteInputs {
  read: ReadClient;
  deployment: Deployment;
  poolAddress: Address;
  /** bps; clamped to the product cap, which is itself under the chain's 500. */
  maxSlippageBps: number;
}

/**
 * Quote the non-USDC leg of an LP position into USDC.
 * Throws `QuoteRefused` (with a plain sentence) rather than returning a weak quote.
 */
export async function quoteUnwindSwap(i: QuoteInputs): Promise<QuotedSwap> {
  const slippageBps = Math.min(Math.max(Math.round(i.maxSlippageBps), 1), MAX_SWAP_SLIPPAGE_BPS);
  // The route is built only for a curated pool, from its pinned tick spacing (RT-20261124-22, web half): the
  // spacing names the pool the swap runs through, so the read RPC's answer is checked against the pin, never used.
  const pinned = curatedPoolByAddress(i.poolAddress);
  if (!pinned) {
    throw new QuoteRefused("This pool is not on Oilskin's list, so the app will not build a swap route for it. Nothing was signed.", false);
  }
  // Next up 27: the route is (tokens, spacing). For an engine pool the Slipstream swap router resolves it on the
  // Aerodrome factory, so only an Aerodrome engine pool is the pool it reaches; a DIRECT pool's legs go to that
  // venue's own pool-bound adapter (`StrategyRouter._lpVenueForIds`, `SWAP_DIRECT`). For a Uniswap, Pancake or Sushi
  // engine entry the route would reach a different pool. Keyed on `protocol` (how the router routes), not on `dex`.
  if (!(pinned.protocol === "DIRECT" || (pinned.protocol === "SNUGGLEFI" && pinned.dex === "AERODROME"))) {
    throw new QuoteRefused("Oilskin cannot build a swap for this pool: the swap would run through a different pool than the one your position is in. Your position is untouched. Nothing was signed.", false);
  }
  const [slot0, tickSpacingRaw, token0Raw, token1Raw] = await safeMulticall(i.read, [
    { address: i.poolAddress, abi: AERODROME_CLPOOL_ABI, functionName: "slot0" },
    { address: i.poolAddress, abi: AERODROME_CLPOOL_ABI, functionName: "tickSpacing" },
    { address: i.poolAddress, abi: AERODROME_CLPOOL_ABI, functionName: "token0" },
    { address: i.poolAddress, abi: AERODROME_CLPOOL_ABI, functionName: "token1" },
  ]);
  if (!Array.isArray(slot0) || typeof slot0[0] !== "bigint" || slot0[0] <= 0n) {
    throw new QuoteRefused("The pool's live price could not be read, so there is no honest minimum to protect the swap with. Nothing was signed — try again in a minute.");
  }
  if (tickSpacingRaw === null || token0Raw === null || token1Raw === null) {
    throw new QuoteRefused("The pool's own settings could not be read, so the swap route cannot be built. Nothing was signed — try again in a minute.");
  }
  const sqrtPriceX96 = slot0[0] as bigint;
  if (Number(tickSpacingRaw) !== pinned.tickSpacing) {
    throw new QuoteRefused(
      "The network's answer for this pool's settings does not match the pool Oilskin verified, so the swap could be routed through a different pool. Nothing was signed — try again, or switch to another network connection.",
    );
  }
  const tickSpacing = pinned.tickSpacing;
  // The pool's tokens, decimals and symbols are the curated pool's (Next up 14), never the read RPC's: a lying
  // RPC could swap which leg is sold, or scale its price by 10^Δdecimals, and the floor would follow it.
  const tokens = BASE_TOKENS as Readonly<Record<string, { address: Address; decimals: number } | undefined>>;
  const pin0 = tokens[pinned.token0];
  const pin1 = tokens[pinned.token1];
  // A curated pool leg outside BASE_TOKENS (USDT in aero-usdt-usdc) has no pinned address or decimals: for that
  // leg alone the RPC's answer stands, as before this change, so its owner's Close still works. Every leg that
  // IS pinned must match the RPC's answer, or the quote is refused.
  // Both legs pinned: the RPC's order must be the pin's (the curated order is the chain's for every such pool). One
  // leg pinned: the curated record's order is not the chain's for every such pool (aero-usdt-usdc lists USDT first;
  // on chain USDC is token0), so the pinned leg must be one of the two the RPC names.
  const same = (raw: unknown, pin: { address: Address }) => sameAddress(raw as Address, pin.address);
  const ok = pin0 && pin1 ? same(token0Raw, pin0) && same(token1Raw, pin1) : pin0 || pin1 ? [token0Raw, token1Raw].some((raw) => same(raw, (pin0 ?? pin1)!)) : false;
  if (!ok) {
    throw new QuoteRefused(
      "The network's answer for this pool's settings does not match the pool Oilskin verified, so the swap could be routed through a different pool. Nothing was signed — try again, or switch to another network connection.",
    );
  }
  const token0 = (pin0 && pin1 ? pin0.address : token0Raw) as Address;
  const token1 = (pin0 && pin1 ? pin1.address : token1Raw) as Address;

  const usdcIsToken0 = sameAddress(token0, USDC.address);
  const usdcIsToken1 = sameAddress(token1, USDC.address);
  if (!usdcIsToken0 && !usdcIsToken1) {
    throw new QuoteRefused("This pool does not hold USDC, so Oilskin cannot close it through the router. Your position is untouched; close it from your account directly.", false);
  }
  const token = usdcIsToken0 ? token1 : token0;
  const legPin = [pin0, pin1].find((p) => p !== undefined && sameAddress(p.address, token));
  const pinnedLeg = legPin;
  const tokenSymbol = pin0 && sameAddress(pin0.address, token) ? pinned.token0 : pin1 && sameAddress(pin1.address, token) ? pinned.token1 : [pinned.token0, pinned.token1].find((sym) => !(sym in BASE_TOKENS)) ?? "the pool token";
  let decimals: number;
  if (pinnedLeg) decimals = pinnedLeg.decimals;
  else {
    // The unpinned leg only (see above): its decimals are the RPC's answer, as before Next up 14.
    const [decRaw] = await safeMulticall(i.read, [{ address: token, abi: ERC20_ABI, functionName: "decimals" }]);
    if (decRaw === null) throw new QuoteRefused("The token being sold could not be read, so the swap cannot be quoted. Nothing was signed.");
    decimals = Number(decRaw);
  }

  // Price of the non-USDC token in USDC, from the pool itself.
  const p01 = poolPriceToken0InToken1(sqrtPriceX96, usdcIsToken0 ? USDC.decimals : decimals, usdcIsToken0 ? decimals : USDC.decimals);
  const poolPriceUsdc = usdcIsToken0 ? (p01 > 0 ? 1 / p01 : 0) : p01;
  if (!Number.isFinite(poolPriceUsdc) || poolPriceUsdc <= 0) {
    throw new QuoteRefused("The pool's price came back as zero or unreadable, so there is no honest minimum to protect the swap with. Nothing was signed.");
  }

  // Cross-check against the Aave oracle (both prices are USD, 8 decimals).
  const [tokUsd, usdcUsd] = await safeMulticall(i.read, [
    { address: AAVE_V3.oracle as Address, abi: AAVE_ORACLE_ABI, functionName: "getAssetPrice", args: [token] },
    { address: AAVE_V3.oracle as Address, abi: AAVE_ORACLE_ABI, functionName: "getAssetPrice", args: [USDC.address] },
  ]);
  let crossCheckDelta: number | null = null;
  if (typeof tokUsd === "bigint" && typeof usdcUsd === "bigint" && tokUsd > 0n && usdcUsd > 0n) {
    const oraclePriceUsdc = Number(tokUsd) / Number(usdcUsd);
    crossCheckDelta = Math.abs(poolPriceUsdc - oraclePriceUsdc) / oraclePriceUsdc;
    if (crossCheckDelta > MAX_QUOTE_DIVERGENCE) {
      throw new QuoteRefused(
        `The pool is currently pricing ${tokenSymbol} at ${poolPriceUsdc.toPrecision(6)} USDC while the Chainlink feed Aave uses says ${oraclePriceUsdc.toPrecision(6)} — a ${(crossCheckDelta * 100).toFixed(1)}% gap. ` +
          "Selling into a pool that far from the market is how people lose money to a front-runner, so nothing was signed. Wait a few minutes and try again; your position and your loan are unchanged.",
      );
    }
  }

  // Next up 1b (founder, 2026-11-28): a cbZEC leg has no Aave price, so compare it with Chainlink ZEC/USD — and only
  // warn. cbZEC stands for ZEC 1:1, so a gap is the pool moving or the peg slipping; the owner still decides.
  let zecUsdDelta: number | null = null;
  if (crossCheckDelta === null && tokenSymbol === "cbZEC") {
    const z = await readZecUsd(i.read, { maxAgeS: CBZEC_PRICE_MAX_AGE_S, nowS: Math.floor(Date.now() / 1000) });
    if (z.ok && z.priceUsd > 0) zecUsdDelta = Math.abs(poolPriceUsdc - z.priceUsd) / z.priceUsd;
  }

  const quotedIn = 10n ** BigInt(decimals);
  const quotedOut = BigInt(Math.floor(poolPriceUsdc * 10 ** USDC.decimals));
  if (quotedOut <= 0n) {
    throw new QuoteRefused(`One whole ${tokenSymbol} is worth less than 0.000001 USDC at the pool's price, which cannot be quoted safely. Nothing was signed.`);
  }

  // The floor the adapter will enforce — read from the adapter, not recomputed here.
  const [minOutRaw] = await safeMulticall(i.read, [
    { address: i.deployment.swapAdapter, abi: SWAP_ADAPTER_ABI, functionName: "minOutFor", args: [quotedIn, quotedIn, quotedOut, slippageBps] },
  ]);
  if (typeof minOutRaw !== "bigint" || minOutRaw <= 0n) {
    throw new QuoteRefused("The swap contract would not confirm the minimum it will enforce, so nothing was signed. Try again in a minute.");
  }

  return {
    quotedIn,
    quotedOut,
    maxSlippageBps: slippageBps,
    routeData: encodeRouteData(tickSpacing),
    tokenSymbol,
    tokenAddress: token,
    tokenDecimals: decimals,
    tickSpacing,
    source: "pool-spot",
    crossCheckDelta,
    zecUsdDelta,
    minOutForQuotedIn: minOutRaw,
  };
}
