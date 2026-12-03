/**
 * Review of RT-20261124-20: the market check (`spotPriceRefusal`) holds slippage plus CoW's costs to `SLIPPAGE_MAX_BPS`,
 * the same 3 % the slippage input accepts. A holder who typed 3 % (or got a CoW suggestion near it) could reach Sign and
 * be refused every time, with a message pointing at an Advanced mode the input does not need. Now the input's note
 * states the shared ceiling, the quote shows how much of it the order uses, Sign is not offered over it, and no refusal
 * sends the holder to Advanced mode. The security check itself is unchanged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { QuoteResults } from "@cowprotocol/cow-sdk";
import { BASE_TOKENS } from "@zyo/shared";
import { DEMO_MARKET } from "../lib/demo";
import type { MarketRead } from "../lib/reads";
import * as cow from "../lib/cow";

type Cow = typeof cow & {
  spotMarketGapBps: (q: unknown, m: MarketRead, sellAtomic: bigint) => number;
  spotSlippageNote: (bps: number | null) => { text: string; tone: string };
};
const c = cow as Cow;

const OWNER = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D";
const SELL_ATOMIC = 1_000_000_000n; // 1,000 USDC
const LIVE: MarketRead = { ...DEMO_MARKET, source: "live", zecUsd: 746.004 };
const FAIR_WEI = BigInt(Math.floor(((1000 * LIVE.reserves.USDC!.priceUsd) / LIVE.reserves.WETH!.priceUsd) * 1e18));

function quote(expectedWeiIn: bigint, slipBps: number) {
  const expectedWei = (expectedWeiIn / 10_000n) * 10_000n; // whole bps, so the order's own slippage reads exactly slipBps
  const min = (expectedWei * BigInt(10_000 - slipBps)) / 10_000n;
  const raw = {
    amountsAndCosts: {
      afterPartnerFees: { buyAmount: expectedWei, sellAmount: SELL_ATOMIC },
      afterSlippage: { buyAmount: min, sellAmount: SELL_ATOMIC },
      costs: { networkFee: { amountInSellCurrency: 100_000n } },
    },
    suggestedSlippageBps: slipBps,
    orderToSign: {
      sellToken: BASE_TOKENS.USDC.address,
      buyToken: BASE_TOKENS.WETH.address,
      sellAmount: SELL_ATOMIC.toString(),
      buyAmount: min.toString(),
      receiver: OWNER,
      kind: "sell",
      feeAmount: "0",
      validTo: Math.floor(Date.now() / 1000) + 1800,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
    },
  } as unknown as QuoteResults;
  return cow.toSpotQuote("USDC", "WETH", 1000, raw);
}

test("the scene: a typed 3 % slippage on a quote 0.2 % under the market passes CoW's check and is refused on price", () => {
  const q = quote((FAIR_WEI * 9_980n) / 10_000n, cow.SLIPPAGE_MAX_BPS);
  assert.equal(cow.spotSlippageRefusal(cow.SLIPPAGE_MAX_BPS), null, "the input accepts 3 %");
  assert.equal(cow.spotOrderRefusal(q, OWNER, SELL_ATOMIC), null);
  assert.notEqual(cow.spotPriceRefusal(q, LIVE, SELL_ATOMIC), null, "the security check is unchanged");
});

test("spotMarketGapBps measures the signed minimum against the page's price, and is NaN with nothing to price", () => {
  const gap = c.spotMarketGapBps(quote((FAIR_WEI * 9_980n) / 10_000n, cow.SLIPPAGE_MAX_BPS), LIVE, SELL_ATOMIC);
  assert.ok(gap > cow.SLIPPAGE_MAX_BPS && gap < cow.SLIPPAGE_MAX_BPS + 30, `gap ${gap}`);
  assert.ok(Math.abs(c.spotMarketGapBps(quote(FAIR_WEI, 50), LIVE, SELL_ATOMIC) - 50) < 1);
  assert.ok(Number.isNaN(c.spotMarketGapBps(quote(FAIR_WEI, 50), DEMO_MARKET, SELL_ATOMIC)));
});

test("the slippage note states the shared ceiling, and at exactly 3 % says Sign will usually be refused", () => {
  const at = c.spotSlippageNote(cow.SLIPPAGE_MAX_BPS);
  assert.equal(at.tone, "warn");
  assert.match(at.text, /no room left for CoW's costs/);
  for (const bps of [null, 50, 150, 250]) assert.match(c.spotSlippageNote(bps).text, /together must stay within 3%/, `note for ${bps}`);
  assert.equal(c.spotSlippageNote(cow.SLIPPAGE_MAX_BPS + 1).tone, "crit");
  assert.match(c.spotSlippageNote(cow.SLIPPAGE_MAX_BPS + 50).text, /refused/);
  assert.match(c.spotSlippageNote(150).text, /Above 1%/);
  assert.equal(c.spotSlippageNote(5).tone, "crit");
});

test("no spot refusal sends the holder to Advanced mode: the slippage input is on the page in both modes", () => {
  const over = cow.spotPriceRefusal(quote((FAIR_WEI * 9_980n) / 10_000n, cow.SLIPPAGE_MAX_BPS), LIVE, SELL_ATOMIC)!;
  assert.doesNotMatch(over, /Advanced mode/);
  const src = readFileSync(join(__dirname, "..", "lib", "cow.ts"), "utf8");
  assert.doesNotMatch(src.slice(src.indexOf("export function spotOrderRefusal")), /in Advanced mode/);
});

test("the page shows the order's gap to the market and does not offer Sign over the ceiling", () => {
  const src = readFileSync(join(__dirname, "..", "app", "spot", "page.tsx"), "utf8");
  assert.match(src, /data-testid="spot-market-gap"/);
  assert.match(src, /spotSlippageNote\(slippageBps\)/);
  const btn = src.slice(src.indexOf("onClick={sign}"), src.indexOf('data-testid="sign-order-btn"'));
  assert.match(btn, /marketGapOver/, "Sign is disabled once the order is over the shared ceiling");
});
