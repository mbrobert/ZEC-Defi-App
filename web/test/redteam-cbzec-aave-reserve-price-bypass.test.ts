// RT-20261128-18 bypass (triage verifier, 2026-12-02): the fix floors cbZEC's POOL-implied price (boundCbZecPrice), but
// grantPoolTokenPricing prefers `market.reserves.cbZEC.priceUsd` over it. readMarket reads an Aave reserve for every
// COLLATERAL_SYMBOLS entry, cbZEC included, through the same read RPC the row names as the attacker. Aave lists no
// cbZEC reserve, so an honest chain answers zeros (null reserve); a lying RPC answers a reserve with a 1e-8 USD price,
// and the cbZEC pool-leg line beside cbBTC collateral is sized with no floor — even with an agreed ZEC/USD in hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { readMarket, type ReadClient } from "../lib/reads";
import { grantPoolTokenPricing, grantTokenLimits } from "../lib/execute";

const ZEC_USD = 745.73894;
const cbzec = BASE_TOKENS.cbZEC.address.toLowerCase();
type C = { functionName: string; args?: readonly unknown[] };

function client(cbZecListed: boolean, cbZecPriceE8: bigint): ReadClient {
  const answer = (c: C): unknown => {
    const asset = String(c.args?.[0] ?? "").toLowerCase();
    const isZec = asset === cbzec;
    switch (c.functionName) {
      case "getReserveConfigurationData":
        // decimals, ltv, lt, bonus, reserveFactor, usageAsCollateral, borrowing, stableBorrow, isActive, isFrozen
        if (isZec && !cbZecListed) return [0n, 0n, 0n, 0n, 0n, false, false, false, false, false];
        return [isZec ? 8n : 6n, 7500n, 7800n, 10500n, 1000n, true, true, false, true, false];
      case "getReserveData":
        return [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n];
      case "getAssetPrice":
        return isZec ? cbZecPriceE8 : asset === BASE_TOKENS.USDC.address.toLowerCase() ? 100_000_000n : 8_000_000_000_000n;
      default:
        throw new Error(`unexpected ${c.functionName}`);
    }
  };
  return {
    async multicall(args: { contracts: readonly C[] }) {
      return args.contracts.map((c) => ({ status: "success" as const, result: answer(c) }));
    },
    async readContract(c: C) {
      return answer(c);
    },
  } as unknown as ReadClient;
}

const cbbtc = { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC" as const, decimals: 8, priceUsd: 80_000 };

test("RT-20261128-18 bypass: a lying RPC's Aave 'reserve' for cbZEC sizes an unbounded cbZEC pool line despite an agreed ZEC/USD", async () => {
  const market = { ...(await readMarket(client(true, 1n))), zecUsd: ZEC_USD, zecUsdAgreed: ZEC_USD };
  // An honest pool spot (740) and an agreed ZEC/USD are both in hand; the floor is never consulted.
  const [t] = grantPoolTokenPricing(["cbZEC"], market, { cbZEC: 740 });
  const z = grantTokenLimits(1_000, cbbtc, [t]).find((l) => l.token.toLowerCase() === cbzec)!;
  // The fix's own promise: about 2.06 x the debt at ZEC's price, i.e. under 3 cbZEC for a $1,000 debt.
  assert.ok(
    z.amountPerPeriod <= 3n * 10n ** BigInt(BASE_TOKENS.cbZEC.decimals),
    `cbZEC priced at $${t.priceUsd}; line = ${z.amountPerPeriod} base units (${Number(z.amountPerPeriod) / 1e8} cbZEC)`,
  );
});

test("control: an honest chain (Aave lists no cbZEC) leaves the reserve null and the floor applies", async () => {
  const base = await readMarket(client(false, 0n));
  assert.equal(base.reserves.cbZEC, null);
  const [t] = grantPoolTokenPricing(["cbZEC"], { ...base, zecUsd: ZEC_USD, zecUsdAgreed: ZEC_USD }, { cbZEC: 0.5 });
  assert.ok(Math.abs(t.priceUsd - ZEC_USD * 0.97) < 1e-6, String(t.priceUsd));
  const z = grantTokenLimits(1_000, cbbtc, [t]).find((l) => l.token.toLowerCase() === cbzec)!;
  assert.ok(z.amountPerPeriod <= 3n * 10n ** BigInt(BASE_TOKENS.cbZEC.decimals), String(z.amountPerPeriod));
});
