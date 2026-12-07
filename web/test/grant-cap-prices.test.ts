// RT-20261127-17: the caps a re-grant (dashboard) or an open (/new) checks carried live lines against — one rule for
// both. A carried cbZEC line keeps a cap from a source independent of CURATED_POOLS whenever one was read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { grantCapPrices } from "../lib/execute";

const market = (zecUsd: number | null) => ({ reserves: { cbBTC: { priceUsd: 80_000 }, WETH: { priceUsd: 2_500 } }, zecUsd, zecUsdAgreed: zecUsd }) as never;

test("RT-20261127-17: cbZEC's cap price — the grant price when read, else the pool price floored, else ZEC/USD less 3 %, else none", () => {
  assert.equal(grantCapPrices({ implied: {}, market: market(50), cbZecPrice: 49 }).cbZEC, 49, "the grant price read for this sizing");
  assert.equal(grantCapPrices({ implied: { cbZEC: 52 }, market: market(50) }).cbZEC, 50, "RT-20261203-9: a pool price above ZEC/USD is capped at ZEC/USD, never above it");
  assert.equal(grantCapPrices({ implied: { cbZEC: 1 }, market: market(50) }).cbZEC, 48.5, "a pushed pool price is floored");
  assert.equal(grantCapPrices({ implied: {}, market: market(50) }).cbZEC, 48.5, "no curated pool and no grant price: ZEC/USD less 3 %");
  assert.equal("cbZEC" in grantCapPrices({ implied: {}, market: market(null) }), false, "nothing read: no cap (the carried line is refused, as before)");
});

test("grantCapPrices keeps the Aave prices for cbBTC and WETH over a pool's, and every other pool price as read", () => {
  const p = grantCapPrices({ implied: { cbBTC: 1, WETH: 2, AERO: 0.5 }, market: market(null) });
  assert.equal(p.cbBTC, 80_000);
  assert.equal(p.WETH, 2_500);
  assert.equal(p.AERO, 0.5);
});
