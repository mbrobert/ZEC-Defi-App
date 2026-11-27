/**
 * Next up 12 (Low, review of `4bd05dd`): a keeper quote for a very cheap token.
 *
 * The router's keeper path refuses a swap quote whose implied price is more than KEEPER_QUOTE_MAX_SKEW_BPS (100)
 * off the LP pool's live price, either side (`StrategyRouter._requireKeeperQuoteBound`, `KeeperQuoteOffSpot`).
 * `quoteForPool` used to scale its reference size only until `quotedOut` was NON-ZERO: for a token worth very
 * little per unit the first non-zero answer is a handful of USDC base units, and floor rounding alone then puts
 * the implied price far outside 1 % — every dispatch refused, the rung waiting for ever.
 *
 * `routerSkewOk` below is the router's arithmetic, written out here from the Solidity (not imported from the
 * code under test), so the agent's own copy of it is checked against an independent oracle.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress } from "viem";
import { KEEPER_QUOTE_MAX_SKEW_BPS, QUOTE_MAX_IN, QUOTE_MIN_OUT, QuoteError, quoteForPool, routerAcceptsQuote, type SwapQuote } from "../src/dispatch/quote.js";
import { KEEPER_QUOTE_WAIT_CAP_S } from "../src/dispatch/types.js";
import type { Address } from "../src/types/evm.js";
import { USDC } from "./fixtures.js";

const TOKEN = getAddress("0x4000000000000000000000000000000000000004") as Address;
const Q96 = 1n << 96n;
const Q192 = 1n << 192n;
const BPS = 10_000n;
const SKEW = 100n; // StrategyRouter.KEEPER_QUOTE_MAX_SKEW_BPS

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * The router's price checks on a keeper quote, line by line (StrategyRouter.sol), in the order it runs them:
 * `_requireQuoteInBand`'s `Math.mulDiv(num, Q192, den)` must fit uint256 (it panics otherwise — the band itself is
 * the keeper's own and an honest quote sits in it), then `_requireKeeperQuoteBound`'s skew test.
 * `tokenIsToken0` = the sold token is token0.
 */
function routerSkewOk(sqrtP: bigint, tokenIsToken0: boolean, q: SwapQuote): boolean {
  if (q.quotedIn === 0n || q.quotedOut === 0n) return false;
  const [num, den] = tokenIsToken0 ? [q.quotedOut, q.quotedIn] : [q.quotedIn, q.quotedOut];
  if ((num * Q192) / den >= 1n << 256n) return false; // Math.mulDiv panics (UNDER_OVERFLOW)
  const spot = (sqrtP * sqrtP) / Q96; // Math.mulDiv(sqrtP, sqrtP, Q96), floor
  if (spot === 0n) return false; // reverts KeeperQuoteOffSpot(0, 0, …)
  const floor = ceilDiv(spot * (BPS - SKEW), BPS); // Rounding.Ceil
  const ceiling = (spot * (BPS + SKEW)) / BPS;
  const implied = tokenIsToken0 ? (q.quotedOut * Q96) / q.quotedIn : ceilDiv(q.quotedIn * Q96, q.quotedOut);
  return implied >= floor && implied <= ceiling;
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

/** sqrtPriceX96 for a raw price token1/token0 of `num / den`. */
const sqrtPriceFor = (num: bigint, den: bigint) => isqrt((num * Q192) / den);

const quote = (sqrtPriceX96: bigint, nonUsdcIsToken0: boolean, nonUsdcDecimals: number) =>
  quoteForPool({
    sqrtPriceX96,
    token0: nonUsdcIsToken0 ? TOKEN : USDC,
    token1: nonUsdcIsToken0 ? USDC : TOKEN,
    usdc: USDC,
    nonUsdcDecimals,
    maxSlippageBps: 200,
    tickSpacing: 100,
  }).quote;

describe("keeper quote for a very cheap token (Next up 12)", () => {
  it("non-USDC token0 worth 1.5e-13 USDC: the quote is ≥ 1e6 USDC base units and the router's skew test accepts it", () => {
    // raw price (USDC base units per token base unit) = 1.5e-13 × 1e6 / 1e18 = 1.5e-25. The old loop stopped at
    // quotedIn = 1e25, quotedOut = 1 (1.5 floored): implied 1/1.5 of spot, 33 % under.
    const sqrtP = sqrtPriceFor(15n, 10n ** 26n);
    const q = quote(sqrtP, true, 18);
    assert.ok(q.quotedOut >= 1_000_000n, `quotedOut ${q.quotedOut}`);
    assert.ok(routerSkewOk(sqrtP, true, q), `router would refuse: in ${q.quotedIn} out ${q.quotedOut}`);
  });

  it("non-USDC token1 worth 1.5e-7 USDC (USDC is token0): the router's ceil side accepts it too", () => {
    // raw price token1/token0 = token base units per USDC base unit = 1e-6 / 1.5e-7 × 1e18 = 6.67e18. The old loop
    // stopped at quotedIn = 1e19, quotedOut = 1 (1.5 floored): implied 1e19 per unit, 50 % over spot.
    const sqrtP = sqrtPriceFor(2n * 10n ** 19n, 3n);
    const q = quote(sqrtP, false, 18);
    assert.ok(q.quotedOut >= 1_000_000n, `quotedOut ${q.quotedOut}`);
    assert.ok(routerSkewOk(sqrtP, false, q), `router would refuse: in ${q.quotedIn} out ${q.quotedOut}`);
  });

  it("a pool the router's band check cannot price at any size (quote ratio ≥ 2^64) is refused here by QuoteError, never sent", () => {
    // USDC token0, a token worth 1.5e-13 USDC: quotedIn / quotedOut ≈ 6.67e24 > 2^64, so the router's
    // `mulDiv(quotedIn, 2^192, quotedOut)` panics before its skew test — every quote, any size (review of item 12).
    const sqrtP = sqrtPriceFor(2n * 10n ** 25n, 3n);
    assert.throws(() => quote(sqrtP, false, 18), QuoteError);
    // and the agent's own copy says so, for the quote the old code would have sent
    assert.equal(routerAcceptsQuote(sqrtP, false, { quotedIn: 10n ** 31n, quotedOut: 1_500_000n }), false);
  });

  it("a token whose one unit already quotes ≥ 1e6 out is quoted exactly as before (one whole unit)", () => {
    // cbBTC-like: 8 decimals at 90,000 USDC → raw price 9e10 × 1e6 / 1e8 = 9e8 per base unit.
    const sqrtP = sqrtPriceFor(900_000_000n, 1n);
    const q = quote(sqrtP, true, 8);
    assert.equal(q.quotedIn, 10n ** 8n);
    assert.ok(routerSkewOk(sqrtP, true, q));
  });

  it("sweep: every quote it returns passes the router's skew test, quotes ≥ 1e6 out, and keeps quotedIn ≤ 2^200", () => {
    let returned = 0;
    let refused = 0;
    for (const nonUsdcIsToken0 of [true, false]) {
      for (const decimals of [6, 8, 18]) {
        for (let e = -36; e <= 36; e++) {
          for (const m of [1n, 3n, 7n]) {
            const [num, den] = e >= 0 ? [m * 10n ** BigInt(e), 1n] : [m, 10n ** BigInt(-e)];
            const sqrtP = sqrtPriceFor(num, den);
            if (sqrtP === 0n) continue;
            let q: SwapQuote;
            try {
              q = quote(sqrtP, nonUsdcIsToken0, decimals);
            } catch (err) {
              assert.ok(err instanceof QuoteError, String(err));
              refused++;
              // A refusal is honest only where the router itself cannot be satisfied: its own spot is under 1e6
              // (too coarse for a 1 % band to be sure of), or the pool's price ratio is at or near 2^64, where its
              // band check overflows — never for a pool a real token trades in.
              const spotX96 = (sqrtP * sqrtP) / Q96;
              assert.ok(spotX96 < 1_000_000n || spotX96 >= 1n << 159n, `refused a quotable pool: e=${e} m=${m} t0=${nonUsdcIsToken0} d=${decimals}`);
              continue;
            }
            returned++;
            const ctx = `e=${e} m=${m} t0=${nonUsdcIsToken0} d=${decimals} in=${q.quotedIn} out=${q.quotedOut}`;
            assert.ok(q.quotedOut >= 1_000_000n, `quotedOut under 1e6: ${ctx}`);
            assert.ok(q.quotedIn <= 1n << 200n, `quotedIn above 2^200: ${ctx}`);
            assert.ok(routerSkewOk(sqrtP, nonUsdcIsToken0, q), `router would refuse: ${ctx}`);
          }
        }
      }
    }
    assert.ok(returned > refused, `returned ${returned}, refused ${refused}`);
  });

  it("the agent's copy of the router's skew test agrees with the router's arithmetic on both edges of the band, both sides", () => {
    for (const [num, den] of [[15n, 10n ** 26n], [9n * 10n ** 8n, 1n], [2n * 10n ** 25n, 3n], [1n, 1n], [37n, 1000n]] as const) {
      const sqrtP = sqrtPriceFor(num, den);
      const spot = (sqrtP * sqrtP) / Q96;
      for (const tokenIsToken0 of [true, false]) {
        // Walk quotedOut across the band at a fixed large quotedIn: below, at and above each edge.
        const quotedIn = 10n ** 30n;
        const centre = tokenIsToken0 ? (quotedIn * spot) / Q96 : (quotedIn * Q96) / spot;
        if (centre === 0n) continue;
        for (const bps of [-150n, -101n, -100n, -99n, -1n, 0n, 1n, 99n, 100n, 101n, 150n]) {
          for (const nudge of [-1n, 0n, 1n]) {
            const quotedOut = (centre * (BPS + bps)) / BPS + nudge;
            if (quotedOut <= 0n) continue;
            const q = { quotedIn, quotedOut, maxSlippageBps: 200, routeData: "0x" as const };
            assert.equal(routerAcceptsQuote(sqrtP, tokenIsToken0, q), routerSkewOk(sqrtP, tokenIsToken0, q), `num=${num} den=${den} t0=${tokenIsToken0} bps=${bps} nudge=${nudge}`);
          }
        }
      }
    }
    assert.equal(routerAcceptsQuote(0n, true, { quotedIn: 1n, quotedOut: 1n }), false, "a zero spot is refused, as the router reverts");
    assert.equal(routerAcceptsQuote(Q96, true, { quotedIn: 0n, quotedOut: 1n }), false);
  });

  it("where the router's own spot is too coarse for an honest quote to land in its band, the quote is refused here (QuoteError), never sent", () => {
    // Under a spotX96 of ~100 the band is a single integer, and the quote's floor rounding can land one unit off it.
    // Walk sqrtPrices whose spot is ~10, both sides: every one is either refused here or accepted by the router's
    // arithmetic, and at least one is refused — the guard is live, not dead code.
    const base = isqrt(10n * Q96);
    let refusedHere = 0;
    for (const tokenIsToken0 of [true, false]) {
      for (let k = 0n; k < 4000n; k += 7n) {
        const sqrtP = base + k;
        try {
          const q = quote(sqrtP, tokenIsToken0, 18);
          assert.ok(routerSkewOk(sqrtP, tokenIsToken0, q), `returned a quote the router refuses: sqrtP=${sqrtP} t0=${tokenIsToken0}`);
        } catch (err) {
          assert.ok(err instanceof QuoteError, String(err));
          refusedHere++;
        }
      }
    }
    assert.ok(refusedHere > 0, "no coarse-spot pool was refused: the pre-check is untested");
  });

  it("constants: the skew is the router's, the minimum out is one USDC, the size bound keeps the adapter's quotedIn × 1e4 in uint256, the cap is the founder's 120 s", () => {
    const sol = readFileSync(join(import.meta.dirname, "../../../contracts/src/router/StrategyRouter.sol"), "utf8");
    const m = /uint256 public constant KEEPER_QUOTE_MAX_SKEW_BPS = (\d+);/.exec(sol);
    assert.ok(m, "StrategyRouter.KEEPER_QUOTE_MAX_SKEW_BPS not found");
    assert.equal(Number(m![1]), KEEPER_QUOTE_MAX_SKEW_BPS);
    assert.equal(Number(SKEW), KEEPER_QUOTE_MAX_SKEW_BPS, "this file's oracle uses the router's skew");
    assert.equal(QUOTE_MIN_OUT, 1_000_000n);
    assert.ok(QUOTE_MAX_IN * 10n * 10_000n < 1n << 256n);
    const adapter = readFileSync(join(import.meta.dirname, "../../../contracts/src/swap/SlipstreamPoolSwapAdapter.sol"), "utf8");
    assert.match(adapter, /\(amountIn \* quotedOut \* \(BPS - maxSlippageBps\)\) \/ \(quotedIn \* BPS\)/, "the adapter's floor arithmetic moved: re-check QUOTE_MAX_IN");
    assert.equal(KEEPER_QUOTE_WAIT_CAP_S, 120);
  });
});
