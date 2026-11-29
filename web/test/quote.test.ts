import { test } from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { AAVE_V3, BASE_TOKENS } from "@zyo/shared";
import { MAX_QUOTE_DIVERGENCE, QuoteRefused, poolPriceToken0InToken1, quoteErrorView, quoteUnwindSwap } from "../lib/quote";
import { poolById } from "@zyo/shared";
import { DEMO_DEPLOYMENT, MAX_SWAP_SLIPPAGE_BPS, type Deployment } from "../lib/plan";
import type { ReadClient } from "../lib/reads";

const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false };
const POOL = "0x4e962bb3889bf030368f56810a9c96b83cb3e778" as Address;
const Q96 = 2 ** 96;

/** sqrtPriceX96 for a pool whose token0/token1 price is `p`, decimals-adjusted. */
function sqrtX96(price: number, decimals0: number, decimals1: number): bigint {
  return BigInt(Math.round(Math.sqrt(price / 10 ** (decimals0 - decimals1)) * Q96));
}

/**
 * A pool with USDC as token0 and cbBTC as token1 — the inverse of the WETH/USDC
 * ordering exercised in execute.test.ts, and the one the curated cbBTC pool
 * actually uses. Getting this branch backwards would produce a floor 6 × 10^9
 * times too low, which is exactly the class of mistake `swapMinOut: 1` used to
 * hide.
 */
function usdcToken0Client(over: { oracleTok?: bigint | null; minOut?: bigint | null; btcUsdc?: number } = {}): ReadClient {
  const btcInUsdc = over.btcUsdc ?? 79_630.89;
  // token0 = USDC (6dp), token1 = cbBTC (8dp): price of USDC in cbBTC.
  const price01 = 1 / btcInUsdc;
  return {
    multicall: async () => {
      throw new Error("no multicall");
    },
    readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
      switch (a.functionName) {
        case "slot0":
          return [sqrtX96(price01, 6, 8), 0, 0, 0, 0, 0, true];
        case "tickSpacing":
          return 100;
        case "token0":
          return BASE_TOKENS.USDC.address;
        case "token1":
          return BASE_TOKENS.cbBTC.address;
        case "decimals":
          return 8;
        case "symbol":
          return "cbBTC";
        case "getAssetPrice": {
          const t = String(a.args?.[0] ?? "").toLowerCase();
          if (t === BASE_TOKENS.USDC.address.toLowerCase()) return 100_000_000n;
          if (over.oracleTok === null) throw new Error("no oracle");
          return over.oracleTok ?? BigInt(Math.round(btcInUsdc * 1e8));
        }
        case "minOutFor": {
          if (over.minOut !== undefined) {
            if (over.minOut === null) throw new Error("adapter unreadable");
            return over.minOut;
          }
          const [amountIn, quotedIn, quotedOut, bps] = a.args as [bigint, bigint, bigint, number];
          return (((amountIn * quotedOut) / quotedIn) * BigInt(10_000 - bps)) / 10_000n;
        }
        default:
          throw new Error(`unexpected read ${a.functionName}`);
      }
    },
    getCode: async () => "0x60" as const,
  };
}

test("poolPriceToken0InToken1 inverts decimals the way Slipstream stores them", () => {
  // 1 WETH (18dp) = 2453.45 USDC (6dp), USDC as token1.
  const p = poolPriceToken0InToken1(sqrtX96(2453.45, 18, 6), 18, 6);
  assert.ok(Math.abs(p - 2453.45) / 2453.45 < 1e-6, String(p));
  // …and the same pool read the other way round.
  const inv = poolPriceToken0InToken1(sqrtX96(1 / 2453.45, 6, 18), 6, 18);
  assert.ok(Math.abs(1 / inv - 2453.45) / 2453.45 < 1e-6, String(inv));
});

test("quotes the non-USDC leg when USDC is token0 (the cbBTC pool's ordering)", async () => {
  const q = await quoteUnwindSwap({ read: usdcToken0Client(), deployment: LIVE, poolAddress: POOL, maxSlippageBps: 100 });
  assert.equal(q.tokenAddress, BASE_TOKENS.cbBTC.address);
  assert.equal(q.tokenSymbol, "cbBTC");
  assert.equal(q.quotedIn, 10n ** 8n, "one whole cbBTC");
  // ~79,630.89 USDC for one cbBTC, in 6-dp USDC base units.
  assert.ok(q.quotedOut > 79_000_000_000n && q.quotedOut < 80_300_000_000n, String(q.quotedOut));
  assert.equal(q.minOutForQuotedIn, (q.quotedOut * 9_900n) / 10_000n);
  assert.equal(q.maxSlippageBps, 100);
  assert.equal(q.tickSpacing, 100);
  assert.equal(q.routeData, `0x${"0".repeat(62)}64`);
  assert.ok(q.crossCheckDelta !== null && q.crossCheckDelta < 1e-3, String(q.crossCheckDelta));
});

test("the swap tolerance is clamped to the product cap, which is under the chain's 500 bps", async () => {
  const q = await quoteUnwindSwap({ read: usdcToken0Client(), deployment: LIVE, poolAddress: POOL, maxSlippageBps: 9_999 });
  assert.equal(q.maxSlippageBps, MAX_SWAP_SLIPPAGE_BPS);
  assert.ok(MAX_SWAP_SLIPPAGE_BPS <= 500);
  const zero = await quoteUnwindSwap({ read: usdcToken0Client(), deployment: LIVE, poolAddress: POOL, maxSlippageBps: 0 });
  assert.equal(zero.maxSlippageBps, 1, "never zero — a zero tolerance is not a quote, it is a guaranteed revert");
});

test("a pool far from the Chainlink price is refused, with a sentence naming both prices", async () => {
  // Oracle says cbBTC is worth 10% more than the pool does.
  const read = usdcToken0Client({ oracleTok: BigInt(Math.round(79_630.89 * 1.1 * 1e8)) });
  await assert.rejects(
    () => quoteUnwindSwap({ read, deployment: LIVE, poolAddress: POOL, maxSlippageBps: 100 }),
    (e: unknown) => {
      assert.ok(e instanceof QuoteRefused);
      assert.match(e.plain, /Chainlink/);
      assert.match(e.plain, /nothing was signed/i);
      assert.match(e.plain, /your position and your loan are unchanged/);
      return true;
    },
  );
  // Just inside the tolerance still quotes.
  const ok = await quoteUnwindSwap({
    read: usdcToken0Client({ oracleTok: BigInt(Math.round(79_630.89 * (1 + MAX_QUOTE_DIVERGENCE / 2) * 1e8)) }),
    deployment: LIVE,
    poolAddress: POOL,
    maxSlippageBps: 100,
  });
  assert.ok(ok.quotedOut > 0n);
});

test("every failure is a refusal with a plain sentence — never a weaker quote", async () => {
  const cases: [ReadClient, RegExp][] = [
    [usdcToken0Client({ minOut: null }), /would not confirm the minimum/],
    [usdcToken0Client({ minOut: 0n }), /would not confirm the minimum/],
  ];
  for (const [read, re] of cases) {
    await assert.rejects(
      () => quoteUnwindSwap({ read, deployment: LIVE, poolAddress: POOL, maxSlippageBps: 100 }),
      (e: unknown) => {
        assert.ok(e instanceof QuoteRefused, String(e));
        assert.match(e.plain, re);
        return true;
      },
    );
  }
});

test("a pool that does not hold USDC is refused, and says the position is untouched", async () => {
  // The curated WETH/cbBTC pool (aero-weth-cbbtc, spacing 100): its RPC tokens match its pin, and neither is USDC.
  const WETH_CBBTC = "0x70acdf2ad0bf2402c957154f944c19ef4e1cbae1" as Address;
  const read: ReadClient = {
    ...usdcToken0Client(),
    readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
      if (a.functionName === "token0") return BASE_TOKENS.WETH.address;
      if (a.functionName === "token1") return BASE_TOKENS.cbBTC.address;
      return usdcToken0Client().readContract(a as never);
    },
  };
  await assert.rejects(
    () => quoteUnwindSwap({ read, deployment: LIVE, poolAddress: WETH_CBBTC, maxSlippageBps: 100 }),
    (e: unknown) => {
      assert.ok(e instanceof QuoteRefused);
      assert.match((e as QuoteRefused).plain, /does not hold USDC/);
      assert.match((e as QuoteRefused).plain, /Your position is untouched/);
      assert.equal((e as QuoteRefused).retryable, false, "Next up 102: a retry cannot change a pool's tokens");
      return true;
    },
  );
});

test("the cross-check reads the Aave oracle the rest of the app reads", () => {
  assert.match(AAVE_V3.oracle, /^0x[0-9a-fA-F]{40}$/);
});

// ── Next up 8 (RT-20261124-22, web half): the route's tick spacing is the pinned one, never the RPC's ──

/** `usdcToken0Client` with a chosen `tickSpacing` answer, logging every read it is asked for. */
function spacingClient(spacing: unknown): { read: ReadClient; calls: string[] } {
  const base = usdcToken0Client();
  const calls: string[] = [];
  const read: ReadClient = {
    ...base,
    readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
      calls.push(a.functionName);
      if (a.functionName === "tickSpacing") return spacing;
      return base.readContract(a as never);
    },
  };
  return { read, calls };
}

test("a read RPC that names another tick spacing is refused before the minimum is read, and nothing is signed", async () => {
  const { read, calls } = spacingClient(1);
  await assert.rejects(
    () => quoteUnwindSwap({ read, deployment: LIVE, poolAddress: POOL, maxSlippageBps: 100 }),
    (e: unknown) => {
      assert.ok(e instanceof QuoteRefused, String(e));
      assert.match(e.plain, /does not match the pool Oilskin verified/);
      assert.match(e.plain, /Nothing was signed/);
      return true;
    },
  );
  assert.ok(!calls.includes("minOutFor"), `no swap minimum is read for a refused route: ${calls.join(",")}`);
});

test("a pool that is not on the curated list is refused before any read", async () => {
  const { read, calls } = spacingClient(100);
  await assert.rejects(
    () => quoteUnwindSwap({ read, deployment: LIVE, poolAddress: "0x1111111111111111111111111111111111111111" as Address, maxSlippageBps: 100 }),
    (e: unknown) => {
      assert.ok(e instanceof QuoteRefused, String(e));
      assert.match(e.plain, /not on Oilskin's list/);
      assert.equal(e.retryable, false, "Next up 102: a retry cannot put the pool on the list");
      return true;
    },
  );
  assert.deepEqual(calls, [], "nothing is read for a pool the app does not know");
});

test("the curated pool is found whatever the address's letter case, and the route carries the pinned spacing", async () => {
  const { read } = spacingClient(100);
  const q = await quoteUnwindSwap({ read, deployment: LIVE, poolAddress: POOL.toUpperCase().replace("0X", "0x") as Address, maxSlippageBps: 100 });
  assert.equal(q.tickSpacing, 100);
  assert.equal(q.routeData, `0x${"0".repeat(62)}64`);
});


// ---- Next up 14: the quote's tokens and decimals are the curated pool's, never the read RPC's ----

test("the quote's decimals and symbol come from BASE_TOKENS: an RPC answering 18 decimals for cbBTC changes nothing", async () => {
  const base = usdcToken0Client();
  const read: ReadClient = {
    ...base,
    readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
      if (a.functionName === "decimals") return 18;
      if (a.functionName === "symbol") return "FAKE";
      return base.readContract(a as never);
    },
  };
  const q = await quoteUnwindSwap({ read, deployment: LIVE, poolAddress: POOL, maxSlippageBps: 100 });
  assert.equal(q.quotedIn, 10n ** 8n, "one whole cbBTC, at cbBTC's own 8 decimals");
  assert.equal(q.tokenDecimals, 8);
  assert.equal(q.tokenSymbol, "cbBTC");
});

test("an RPC token pair that differs from the curated pool's is refused before any minimum is read", async () => {
  const base = usdcToken0Client();
  const calls: string[] = [];
  const read: ReadClient = {
    ...base,
    readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
      calls.push(a.functionName);
      if (a.functionName === "token1") return BASE_TOKENS.WETH.address; // the pin says cbBTC
      return base.readContract(a as never);
    },
  };
  await assert.rejects(
    () => quoteUnwindSwap({ read, deployment: LIVE, poolAddress: POOL, maxSlippageBps: 100 }),
    (e: unknown) => {
      assert.ok(e instanceof QuoteRefused, String(e));
      assert.match(e.plain, /does not match the pool Oilskin verified/);
      return true;
    },
  );
  assert.ok(!calls.includes("minOutFor"));
});


test("a curated pool whose other leg is outside BASE_TOKENS (USDT/USDC) still quotes, its decimals read as before (review M-1)", async () => {
  const USDT_USDC = "0xa41bc0affba7fd420d186b84899d7ab2ac57fcd1" as Address; // aero-usdt-usdc: token0 USDC, token1 USDT, spacing 1
  const USDT = "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2" as Address; // VERIFIED-BASE-FACTS Addendum 25
  const base = usdcToken0Client();
  const read: ReadClient = {
    ...base,
    readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
      switch (a.functionName) {
        case "slot0":
          return [sqrtX96(1, 6, 6), 0, 0, 0, 0, 0, true];
        case "tickSpacing":
          return 1;
        case "token1":
          return USDT;
        case "decimals":
          return 6;
        case "getAssetPrice":
          if (String(a.args?.[0] ?? "").toLowerCase() === USDT.toLowerCase()) throw new Error("not an Aave reserve");
          return 100_000_000n;
        default:
          return base.readContract(a as never);
      }
    },
  };
  const q = await quoteUnwindSwap({ read, deployment: LIVE, poolAddress: USDT_USDC, maxSlippageBps: 100 });
  assert.equal(q.tokenAddress.toLowerCase(), USDT.toLowerCase());
  assert.equal(q.tokenDecimals, 6);
  assert.equal(q.tokenSymbol, "USDT");
  assert.equal(q.quotedIn, 10n ** 6n);
});

// ── Next up 27 (fresh-eyes review of e2b2931): no unwind quote for a curated pool the Slipstream router cannot reach ──

test("a curated Uniswap v3 pool is refused before any read: the swap router would resolve a different pool from (tokens, spacing)", async () => {
  const { read, calls } = spacingClient(10);
  await assert.rejects(
    () => quoteUnwindSwap({ read, deployment: LIVE, poolAddress: "0xd0b53d9277642d899df5c87a3966a349a798f224" as Address, maxSlippageBps: 100 }),
    (e: unknown) => {
      assert.ok(e instanceof QuoteRefused, String(e));
      assert.match(e.plain, /cannot build a swap for this pool/);
      assert.match(e.plain, /Your position is untouched/);
      assert.match(e.plain, /Nothing was signed/);
      assert.equal(e.retryable, false, "Next up 102: a retry cannot move the route to the position's pool");
      return true;
    },
  );
  assert.deepEqual(calls, [], `no read is made for a pool the route cannot serve: ${calls.join(",")}`);
});

test("the pools the route does reach get past that gate: an Aerodrome engine pool and both DIRECT pools (Aero and the second factory)", async () => {
  for (const id of ["aero-cbbtc-usdc", "aero-xyz-usdc-cbzec", "aero-cbzec-usdc"]) {
    const pool = poolById(id)!;
    const { read } = spacingClient(pool.tickSpacing);
    try {
      await quoteUnwindSwap({ read, deployment: LIVE, poolAddress: pool.poolAddress as Address, maxSlippageBps: 100 });
    } catch (e) {
      // later checks may refuse against this fake chain; the dex gate must not be what refused
      assert.doesNotMatch(String((e as { plain?: string }).plain ?? e), /cannot build a swap for this pool/, id);
    }
  }
});

test("quoteErrorView (Next up 102): a permanent refusal offers no retry; a passing one, and any other failure, do", () => {
  assert.deepEqual(quoteErrorView(new QuoteRefused("off the route", false)), { text: "off the route", retryable: false });
  assert.deepEqual(quoteErrorView(new QuoteRefused("price unreadable")), { text: "price unreadable", retryable: true });
  const other = quoteErrorView(new Error("rpc timeout"));
  assert.equal(other.retryable, true);
  assert.match(other.text, /could not be quoted.*rpc timeout/);
});
