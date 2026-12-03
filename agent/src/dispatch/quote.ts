import { encodeAbiParameters, type Hex } from "viem";
import type { Address } from "../types/evm.js";

/**
 * Swap quotes for the router's `UnwindParams.swap`.
 *
 * The contracts replaced `swapMinOut` (an absolute amount for a quantity that
 * is unknown before the LP close, which is why the keeper used to pass 0 with
 * an empty `positionIds`) with a RATE:
 *
 *     minOut = amountIn × quotedOut / quotedIn × (10000 − maxSlippageBps) / 10000
 *
 * computed by the adapter on the amount ACTUALLY swapped. So the keeper does
 * not have to know the size in advance — it has to know the PRICE, and be
 * honest about how far below it it will accept.
 *
 * The price here comes from the pool the swap will execute in: the venue's
 * `poolSqrtPriceX96(poolId)`, read in the same dispatch that builds the band.
 * `sqrtPriceX96` is √(token1/token0) × 2^96, so:
 *
 *     token0 → token1:  out = in × sqrtP² / 2^192
 *     token1 → token0:  out = in × 2^192 / sqrtP²
 *
 * Nothing here is typed from a doc: the only inputs are the live pool price,
 * the pool's own token order, the tokens' own `decimals()`, and the keeper's
 * declared slippage tolerance (bounded by the adapter's on-chain cap).
 */

export interface SwapQuote {
  quotedIn: bigint;
  quotedOut: bigint;
  maxSlippageBps: number;
  routeData: Hex;
}

/**
 * The keeper's on-chain ceiling: `StrategyRouter.KEEPER_MAX_SLIPPAGE_BPS` (200, RT-20261124-6), under the adapter's
 * own `MAX_SLIPPAGE_BPS` (500). A keeper quote above it reverts `KeeperSlippageAboveCap`.
 */
export const KEEPER_MAX_SLIPPAGE_BPS = 200;

/**
 * `StrategyRouter.KEEPER_QUOTE_MAX_SKEW_BPS` (100, RT-20261124-6): how far, either side, a keeper quote's implied
 * price may sit from the LP pool's live price before the router refuses it `KeeperQuoteOffSpot`. Pinned to the
 * Solidity source by test (agent/test/keeper-quote-cheap-token.test.ts).
 */
export const KEEPER_QUOTE_MAX_SKEW_BPS = 100;

/**
 * The least `quotedOut` a keeper quote is built to (Next up 12): one USDC, 1e6 base units. Floor rounding costs at
 * most one base unit of it, so the quote's implied price is within 1e-6 of the pool's — far inside the router's
 * 1 % skew. The old target was "non-zero", and a quote of a handful of base units rounds off spot by tens of percent.
 */
export const QUOTE_MIN_OUT = 1_000_000n;

/**
 * The largest reference size a quote may use. The adapter's floor is
 * `amountIn × quotedOut × (BPS − slippage) / (quotedIn × BPS)` in plain checked arithmetic
 * (`SlipstreamPoolSwapAdapter.minOutFor`), so `quotedIn × 1e4` must stay far inside 2^256.
 */
export const QUOTE_MAX_IN = 1n << 200n;

const Q96 = 1n << 96n;
const Q192 = 1n << 192n;
const BPS = 10_000n;
const UINT256_LIMIT = 1n << 256n;

export class QuoteError extends Error {
  constructor(msg: string) {
    super(`swap quote: ${msg}`);
    this.name = "QuoteError";
  }
}

/**
 * RT-20261128-15: the pool's live price is one the router cannot accept ANY keeper quote at — its band arithmetic
 * overflows (a quote ratio of 2^64 or more) or its spot is too coarse for an honest quote to land in its skew band. No
 * quote clears it; only the pool's price moving does, as with the venue's TWAP guard, so the dispatcher answers a wait
 * a person hears at once, never a counted refusal that abandons the rung.
 */
export class QuoteUnpriceableError extends QuoteError {
  constructor(msg: string) {
    super(msg);
    this.name = "QuoteUnpriceableError";
  }
}

/** `abi.encode(int24 tickSpacing)` — the adapter's Slipstream route. */
export function routeDataFor(tickSpacing: number): Hex {
  if (!Number.isInteger(tickSpacing) || tickSpacing === 0) throw new QuoteError(`tickSpacing must be a non-zero integer, got ${tickSpacing}`);
  return encodeAbiParameters([{ type: "int24" }], [tickSpacing]);
}

/** Raw `amountOut` for `amountIn` at the pool's live price, in the pool's token order. */
export function amountOutAtPrice(amountIn: bigint, sqrtPriceX96: bigint, zeroForOne: boolean): bigint {
  if (sqrtPriceX96 <= 0n) throw new QuoteError("pool sqrtPrice is 0 — refusing to quote");
  if (amountIn < 0n) throw new QuoteError("negative amountIn");
  const p = sqrtPriceX96 * sqrtPriceX96;
  return zeroForOne ? (amountIn * p) / Q192 : (amountIn * Q192) / p;
}

export interface QuoteInput {
  sqrtPriceX96: bigint;
  token0: Address;
  token1: Address;
  /** The debt asset the router swaps INTO. */
  usdc: Address;
  /** `decimals()` of the pool's non-USDC token, read from the token itself. */
  nonUsdcDecimals: number;
  maxSlippageBps: number;
  tickSpacing: number;
}

/**
 * Would the router take this keeper quote on price? Its band check's arithmetic must fit (`_requireQuoteInBand`
 * computes the quote's implied sqrt price with `mulDiv`, which panics past uint256), and its keeper-path skew
 * test must pass, exactly as `StrategyRouter._requireKeeperQuoteBound` computes it (same rounding directions):
 * is the quote's implied price within KEEPER_QUOTE_MAX_SKEW_BPS of spot, either side? (The band itself is the
 * keeper's own, built from the same sqrt price, so an honest quote sits inside it.)
 * `nonUsdcIsToken0` is the router's `tokenIsToken0` (the token sold is the pool's token0).
 */
export function routerAcceptsQuote(sqrtPriceX96: bigint, nonUsdcIsToken0: boolean, q: Pick<SwapQuote, "quotedIn" | "quotedOut">): boolean {
  if (q.quotedIn <= 0n || q.quotedOut <= 0n) return false;
  // The router's band check runs first (`_requireQuoteInBand`): `Math.mulDiv(num, 2^192, den)` with the quote's
  // ratio in the pool's token order, which panics when the result does not fit uint256 — a ratio of 2^64 or more.
  // Such a pool cannot be priced by any quote (fresh-eyes review of item 12): refuse it here, never send it.
  const [num, den] = nonUsdcIsToken0 ? [q.quotedOut, q.quotedIn] : [q.quotedIn, q.quotedOut];
  if ((num * Q192) / den >= UINT256_LIMIT) return false;
  const spotX96 = (sqrtPriceX96 * sqrtPriceX96) / Q96;
  if (spotX96 === 0n) return false;
  const skew = BigInt(KEEPER_QUOTE_MAX_SKEW_BPS);
  const floor = (spotX96 * (BPS - skew) + BPS - 1n) / BPS;
  const ceiling = (spotX96 * (BPS + skew)) / BPS;
  const implied = nonUsdcIsToken0 ? (q.quotedOut * Q96) / q.quotedIn : (q.quotedIn * Q96 + q.quotedOut - 1n) / q.quotedOut;
  return implied >= floor && implied <= ceiling;
}

/**
 * A quote for one whole unit of the pool's non-USDC token, scaled up (×10, never the price) until the quoted
 * output is at least QUOTE_MIN_OUT, so a cheap token's rate is not lost to rounding (Next up 12). A quote the
 * router's own skew test would refuse is never returned: it throws `QuoteUnpriceableError`, the dispatcher leaves the
 * pool unquoted and marks it held, and the planner refuses it by name as a wait (RT-20261128-15) — never a send the
 * chain will bounce.
 */
export function quoteForPool(input: QuoteInput): { quote: SwapQuote; nonUsdcToken: Address } {
  const usdc = input.usdc.toLowerCase();
  const t0 = input.token0.toLowerCase();
  const t1 = input.token1.toLowerCase();
  if (t0 !== usdc && t1 !== usdc) throw new QuoteError("pool has no USDC leg — the router cannot settle it");
  if (t0 === t1) throw new QuoteError("degenerate pool: token0 == token1");
  const nonUsdcIsToken0 = t0 !== usdc;
  const nonUsdcToken = (nonUsdcIsToken0 ? input.token0 : input.token1) as Address;
  if (!Number.isInteger(input.nonUsdcDecimals) || input.nonUsdcDecimals < 0 || input.nonUsdcDecimals > 36) {
    throw new QuoteError(`non-USDC token decimals ${input.nonUsdcDecimals} out of range`);
  }
  if (!Number.isInteger(input.maxSlippageBps) || input.maxSlippageBps <= 0 || input.maxSlippageBps > KEEPER_MAX_SLIPPAGE_BPS) {
    throw new QuoteError(`maxSlippageBps must be in [1, ${KEEPER_MAX_SLIPPAGE_BPS}], got ${input.maxSlippageBps}`);
  }

  let quotedIn = 10n ** BigInt(input.nonUsdcDecimals);
  let quotedOut = amountOutAtPrice(quotedIn, input.sqrtPriceX96, nonUsdcIsToken0);
  // A cheap token quoted in a 6-decimal output rounds badly (or to zero): scale the reference size up (never the
  // price) until the output carries the rate to 1e-6. Bounded by size, so the loop ends for any price.
  while (quotedOut < QUOTE_MIN_OUT && quotedIn * 10n <= QUOTE_MAX_IN) {
    quotedIn *= 10n;
    quotedOut = amountOutAtPrice(quotedIn, input.sqrtPriceX96, nonUsdcIsToken0);
  }
  if (quotedOut < QUOTE_MIN_OUT) {
    throw new QuoteError(`pool price quotes ${quotedOut} USDC base units out for the largest reference size — refusing to swap`);
  }
  if (!routerAcceptsQuote(input.sqrtPriceX96, nonUsdcIsToken0, { quotedIn, quotedOut })) {
    throw new QuoteUnpriceableError(`the router would refuse this quote as off its own spot (in ${quotedIn}, out ${quotedOut}) — refusing to send it`);
  }

  return {
    nonUsdcToken,
    quote: {
      quotedIn,
      quotedOut,
      maxSlippageBps: input.maxSlippageBps,
      routeData: routeDataFor(input.tickSpacing),
    },
  };
}

/**
 * The floor the adapter will enforce for `amountIn` — the same arithmetic as
 * `AerodromeSwapAdapter.minOutFor`, for logging only. Never used as a bound:
 * the bound is on chain.
 */
export function minOutFor(amountIn: bigint, q: SwapQuote): bigint {
  if (q.quotedIn === 0n) return 0n;
  return ((amountIn * q.quotedOut) / q.quotedIn) * BigInt(10_000 - q.maxSlippageBps) / 10_000n;
}

/** A quote that expresses "no swap will happen" (empty ids, or an all-USDC pool). */
export const NO_SWAP: SwapQuote = Object.freeze({ quotedIn: 0n, quotedOut: 0n, maxSlippageBps: 0, routeData: "0x" as Hex });
