/**
 * RT-20261124-20: the spot page checked the CoW order only against the CoW quote itself, so whoever controls the quote
 * (a compromised CoW backend, a third party) set the signed minimum. `spotPriceRefusal` now values the typed sell
 * amount and the signed minimum at the page's own prices (Aave's oracle for USDC, WETH and cbBTC; Chainlink ZEC/USD for
 * cbZEC, the dashboard's `collateralPriceUsd`) and refuses a minimum more than `SLIPPAGE_MAX_BPS` below it. An
 * unpriced token, or a market that was not read live, refuses: there is nothing to check the order against.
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

const OWNER = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D";
const SELL_ATOMIC = 1_000_000_000n; // 1,000 USDC
const LIVE: MarketRead = { ...DEMO_MARKET, source: "live", zecUsd: 746.004 };
const WETH_USD = LIVE.reserves.WETH!.priceUsd;
const USDC_USD = LIVE.reserves.USDC!.priceUsd;
/** WETH wei the 1,000 USDC buys at the page's own prices. */
const FAIR_WEI = BigInt(Math.floor(((1000 * USDC_USD) / WETH_USD) * 1e18));

function quote(expectedWei: bigint, slipBps: number) {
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

const refusal = (q: ReturnType<typeof quote>, m: MarketRead) => (cow as unknown as { spotPriceRefusal: (q: unknown, m: MarketRead, sellAtomic: bigint) => string | null }).spotPriceRefusal(q, m, SELL_ATOMIC);

test("control: an order at the market less 0.5 % slippage passes, and the CoW order check still passes it", () => {
  const q = quote((FAIR_WEI * 9_990n) / 10_000n, 50);
  assert.equal(cow.spotOrderRefusal(q, OWNER, SELL_ATOMIC), null);
  assert.equal(refusal(q, LIVE), null);
});

test("attack: a quote 6 % under the market, with a 0.5 % slippage, passes CoW's own check and is refused on price", () => {
  const q = quote((FAIR_WEI * 9_400n) / 10_000n, 50);
  assert.equal(cow.spotOrderRefusal(q, OWNER, SELL_ATOMIC), null, "the scene: the order agrees with the quote it came with");
  assert.match(refusal(q, LIVE) ?? "", /below|market/i, "a minimum 6 % under the market price is signed");
});

test("the cap is the page's slippage ceiling: just inside passes, just outside is refused", () => {
  const cap = cow.SLIPPAGE_MAX_BPS;
  assert.equal(refusal(quote((FAIR_WEI * BigInt(10_000 - cap + 5)) / 10_000n, 0), LIVE), null);
  assert.notEqual(refusal(quote((FAIR_WEI * BigInt(10_000 - cap - 5)) / 10_000n, 0), LIVE), null);
});

test("no price to check against refuses: a demo or snapshot market, an unpriced token, a NaN price", () => {
  const q = quote(FAIR_WEI, 50);
  assert.notEqual(refusal(q, DEMO_MARKET), null, "the snapshot is not a live price");
  assert.notEqual(refusal(q, { ...LIVE, reserves: { ...LIVE.reserves, WETH: null } }), null);
  assert.notEqual(refusal(q, { ...LIVE, reserves: { ...LIVE.reserves, USDC: { ...LIVE.reserves.USDC!, priceUsd: NaN } } }), null);
});

test("cbZEC is priced at Chainlink ZEC/USD, the dashboard's price; an unread ZEC price refuses", () => {
  const ref = (cow as unknown as { spotReferenceUsd: (m: MarketRead, t: string) => number }).spotReferenceUsd;
  assert.equal(ref(LIVE, "cbZEC"), 746.004);
  assert.ok(Number.isNaN(ref({ ...LIVE, zecUsd: null }, "cbZEC")));
  assert.equal(ref(LIVE, "WETH"), WETH_USD);
});

test("the page checks the price before it signs, and shows the USD value beside what it expects to receive", () => {
  const src = readFileSync(join(__dirname, "..", "app", "spot", "page.tsx"), "utf8");
  const sign = src.slice(src.indexOf("async function sign()"), src.indexOf("async function sign()") + 900);
  assert.match(sign, /spotPriceRefusal\(/, "sign() asks for the price check");
  assert.match(src, /data-testid="spot-expected-usd"/);
});
