/**
 * RT-20261203-9 (Low) — the cbZEC pool-token keeper line had a floor and no ceiling.
 *
 * A cbBTC/WETH collateral with a cbZEC LP sizes the cbZEC line from the Aero pool's implied spot through
 * `boundCbZecPrice`, which floored it at ZEC/USD less 3 % but never capped it. A pool spot pushed k× above ZEC/USD
 * shrank the line to 2 × debt ÷ (k × price); for k ≳ 2–4 a later keeper close's cbZEC callback exceeded the line and
 * reverted `TokenBudgetExceeded` for up to the grant's 30 days.
 *
 * The collateral path already takes the LOWER of the Morpho oracle and the pool spot (`cbZecGrantPriceUsd`, founder
 * answer e), so a pushed spot alone does not move it. This pins the same discipline for the pool-token line and the
 * carried-line cap: the price used is kept in a small documented band around the agreed ZEC/USD —
 * [ZEC/USD − 3 %, ZEC/USD] — so a push above ZEC/USD cannot shrink the line.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { DEMO_MARKET } from "../lib/demo";
import { boundCbZecPrice, cbZecGrantPriceUsd, grantCapPrices, grantPoolTokenPricing, grantTokenLimits } from "../lib/execute";
import { PINS, REGISTRY, chain, sqrtPriceX96ForUsdPerCbZec as sqrtFor } from "./support/cbzecChain";

const ZEC_USD = 745.73894;
const PUSHED = ZEC_USD * 4;

test("RT-20261203-9: a pool spot pushed 4× above ZEC/USD cannot shrink the cbZEC keeper line", () => {
  assert.equal(boundCbZecPrice(PUSHED, ZEC_USD), ZEC_USD, "the ceiling is the agreed ZEC/USD, not the pushed spot");
  const market = { ...DEMO_MARKET, zecUsd: ZEC_USD, zecUsdAgreed: ZEC_USD };
  const [t] = grantPoolTokenPricing(["cbZEC"], market, { cbZEC: PUSHED });
  assert.equal(t.priceUsd, ZEC_USD, "the pool-token line is priced at the ceiling, not the push");
  const limits = grantTokenLimits(10_000, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 80_000 }, [t]);
  const line = limits.find((l) => l.token === BASE_TOKENS.cbZEC.address)!.amountPerPeriod;
  // 2 × $10,000 at ZEC/USD: the line a later close can charge at ZEC's real price. At the pushed 4× price it was a quarter.
  assert.equal(line, BigInt(Math.ceil((20_000 / ZEC_USD) * 10 ** BASE_TOKENS.cbZEC.decimals)));
});

test("RT-20261203-9: the carried-line cap is not shrunk by a pushed pool spot either", () => {
  const market = { reserves: DEMO_MARKET.reserves, zecUsdAgreed: ZEC_USD };
  assert.equal(grantCapPrices({ implied: { cbZEC: PUSHED }, market }).cbZEC, ZEC_USD);
});

test("RT-20261203-9 control: honest prices are unchanged — the spot is kept, and a low one still floors", () => {
  assert.equal(boundCbZecPrice(740, ZEC_USD), 740, "an honest spot below ZEC/USD is kept");
  assert.equal(boundCbZecPrice(743.47, ZEC_USD), 743.47);
  assert.ok(Math.abs((boundCbZecPrice(0.5, ZEC_USD) ?? 0) - ZEC_USD * 0.97) < 1e-9, "the 3 % floor still applies");
  const market = { ...DEMO_MARKET, zecUsd: ZEC_USD, zecUsdAgreed: ZEC_USD };
  const [t] = grantPoolTokenPricing(["cbZEC"], market, { cbZEC: 740 });
  assert.equal(t.priceUsd, 740);
});

test("RT-20261203-9 control: the collateral path still takes the lower of the oracle and the spot", async () => {
  const honest = await cbZecGrantPriceUsd(chain().client, { registry: REGISTRY, pins: PINS, zecUsd: ZEC_USD });
  assert.ok(typeof honest === "number" && Math.abs(honest - 743.47) < 0.01, String(honest));
  const pushedSpot = await cbZecGrantPriceUsd(chain({ "pool.slot0": [sqrtFor(PUSHED), 0, 0, 0, 0, true] }).client, { registry: REGISTRY, pins: PINS, zecUsd: ZEC_USD });
  assert.ok(typeof pushedSpot === "number" && Math.abs(pushedSpot - ZEC_USD) < 1e-6, String(pushedSpot));
});
