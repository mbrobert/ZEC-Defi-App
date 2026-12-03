// RT-20261128-18: the cbZEC keeper line has a lower bound on the price it is sized at — Chainlink ZEC/USD less 3 %.
// A read RPC answering a near-zero oracle and a pushed pool spot must not size a line with no ceiling.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { PINS, REGISTRY, chain, sqrtPriceX96ForUsdPerCbZec as sqrtFor } from "./support/cbzecChain";
import { cbZecGrantPriceUsd, grantCapPrices, grantPoolTokenPricing, grantTokenLimits } from "../lib/execute";
import { DEMO_MARKET } from "../lib/demo";

const ZEC_USD = 745.73894; // the fake feed's answer (Addendum 30)
const LYING = { "venue.oraclePrice": 1n, "pool.slot0": [sqrtFor(0.5), 0, 0, 0, 0, true] };

test("RT-20261128-18: an oracle of 1 and a pool pushed to $0.50 size the line at ZEC/USD less 3 %, not near zero", async () => {
  const p = await cbZecGrantPriceUsd(chain(LYING).client, { registry: REGISTRY, pins: PINS, zecUsd: ZEC_USD });
  assert.ok(typeof p === "number", String(p));
  assert.ok(Math.abs(p - ZEC_USD * 0.97) < 1e-6, `the line is sized at $${p} a cbZEC`);
  const limits = grantTokenLimits(1_000, { address: BASE_TOKENS.cbZEC.address, symbol: "cbZEC", decimals: BASE_TOKENS.cbZEC.decimals, priceUsd: p }, []);
  const z = limits.find((l) => l.token === BASE_TOKENS.cbZEC.address)!;
  // 2 × $1,000 at the floor price: about 2.76 cbZEC, never thousands
  assert.ok(z.amountPerPeriod <= 3n * 10n ** BigInt(BASE_TOKENS.cbZEC.decimals), String(z.amountPerPeriod));
});

test("RT-20261128-18: with ZEC/USD unread the line cannot be bounded and is refused by name", async () => {
  const p = await cbZecGrantPriceUsd(chain().client, { registry: REGISTRY, pins: PINS, zecUsd: null });
  assert.ok(p instanceof Error && /ZEC's price could not be read/.test(p.message), String(p));
});

test("RT-20261128-18 control: an honest chain is sized as before (the lower of oracle and spot, both above the floor)", async () => {
  const p = await cbZecGrantPriceUsd(chain().client, { registry: REGISTRY, pins: PINS, zecUsd: ZEC_USD });
  assert.ok(typeof p === "number" && Math.abs(p - 743.47) < 0.01, String(p));
});

test("RT-20261128-18: a held cbZEC pool's pushed price is floored when it sizes the pool-token line", () => {
  const [t] = grantPoolTokenPricing(["cbZEC"], { ...DEMO_MARKET, zecUsd: ZEC_USD, zecUsdAgreed: ZEC_USD }, { cbZEC: 0.5 });
  assert.ok(Math.abs(t.priceUsd - ZEC_USD * 0.97) < 1e-6, String(t.priceUsd));
  const [u] = grantPoolTokenPricing(["cbZEC"], { ...DEMO_MARKET, zecUsd: ZEC_USD, zecUsdAgreed: ZEC_USD }, { cbZEC: 740 });
  assert.equal(u.priceUsd, 740, "an honest pool price above the floor is kept");
});

// Review of d2ed604: the pool-token line and the carried-line cap had no floor when ZEC/USD was unread, so a pushed
// pool sized an unbounded cbZEC line beside cbBTC collateral (the collateral path refused, this one did not).
test("RT-20261128-18: with ZEC/USD unread a held cbZEC pool's price sizes no line — the grant is refused by name", () => {
  const [t] = grantPoolTokenPricing(["cbZEC"], { ...DEMO_MARKET, zecUsd: null, zecUsdAgreed: null }, { cbZEC: 1e-12 });
  assert.ok(Number.isNaN(t.priceUsd), `priced at ${t.priceUsd}`);
  const cbbtc = { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC" as const, decimals: 8, priceUsd: 80_000 };
  assert.throws(() => grantTokenLimits(1_000, cbbtc, [t]), /no USD price for cbZEC/);
});

test("RT-20261128-18: with ZEC/USD unread a pool price is no cap for a carried cbZEC line", () => {
  const caps = grantCapPrices({ implied: { cbZEC: 1e-12 }, market: { reserves: DEMO_MARKET.reserves, zecUsdAgreed: null } });
  assert.equal("cbZEC" in caps, false, String(caps.cbZEC));
});

// Triage reopen (verifier bypass 2f21f6f): any cbZEC row in `market.reserves` — a lying RPC's Aave "reserve", or the row
// `marketForCollateral` builds from the lane's own oracle — is never a cbZEC line's price; only the floored pool price is.
test("RT-20261128-18: a cbZEC price in market.reserves (lying Aave read or the lane's oracle row) never sizes the line", () => {
  const tiny = { ...DEMO_MARKET.reserves.cbBTC!, symbol: "cbZEC" as const, priceUsd: 1e-8 };
  const market = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, cbZEC: tiny }, zecUsd: ZEC_USD, zecUsdAgreed: ZEC_USD };
  const [t] = grantPoolTokenPricing(["cbZEC"], market, { cbZEC: 740 });
  assert.equal(t.priceUsd, 740, "the pool's own price, above the floor");
  const [f] = grantPoolTokenPricing(["cbZEC"], market, { cbZEC: 0.5 });
  assert.ok(Math.abs(f.priceUsd - ZEC_USD * 0.97) < 1e-6, String(f.priceUsd));
  const [n] = grantPoolTokenPricing(["cbZEC"], { ...market, zecUsdAgreed: null }, { cbZEC: 740 });
  assert.ok(Number.isNaN(n.priceUsd), "no floor, no price — the reserve row is not a fallback");
});
