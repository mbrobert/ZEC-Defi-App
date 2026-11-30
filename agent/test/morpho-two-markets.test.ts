/**
 * MASTER-PLAN Next up 122 (founder's answer 2026-11-29): with two Morpho markets owing, the venue's health factor is the
 * WORST market's own a_i / d_i, and its `repay` pays markets worst-first, each in full before the next. The keeper reads
 * each market's debt from the venue's `marketsOf` and judges the account at the per-market point — not the band
 * [min a / D, Σa / D] whose floor sits below every market — and sizes a repay by simulating the venue's order.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { usdcNeededFor, usdcNeededWorstFirst } from "../src/dispatch/keeperDispatcher.js";
import { readTickContexts, valueAccount } from "../src/services/accountValuer.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { VenueReader } from "../src/services/venues.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, ACCOUNT_B, CBBTC, USDC, WETH, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";
import { getAddress } from "viem";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };
const ONE_BTC = 100_000_000n;
const TEN_ETH = 10n * 10n ** 18n;

function world(setup: (oil: MockOilskin, chain: MockChain) => void) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
  oil.setVenue(WETH, MORPHO_VENUE_ADDR);
  setup(oil, chain);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  const value = async () => {
    const ctx = await readTickContexts({ reader, venues });
    return valueAccount({ reader, venues }, ACCOUNT_A, ctx, chain.blockNumber, { nowS: chain.nowS, ...PARAMS });
  };
  return { chain, oil, value };
}

const price = (chain: MockChain, asset: Address) => chain.reserves.get(asset.toLowerCase())!.chainlink!.answer;
/** USDC debt (6 dp) that puts `collateral` of `asset` at `hf` against `lltvBps`, at the keeper's own feed. */
function debtAt(chain: MockChain, asset: Address, collateral: bigint, decimals: number, lltvBps: number, hf: number): bigint {
  const value8 = (collateral * price(chain, asset)) / 10n ** BigInt(decimals);
  return BigInt(Math.round((Number(value8) / 1e8) * (lltvBps / 10_000) / hf * 1e6));
}

describe("Next up 122 — two owing Morpho markets", () => {
  it("venue-optimistic: protected at the worst market's own feed-implied HF, not at min a / (d1 + d2)", async () => {
    let expected = 0;
    let oldFloor = 0;
    const w = world((oil, chain) => {
      const pBtc = price(chain, CBBTC);
      const d1 = debtAt(chain, CBBTC, ONE_BTC, 8, 8600, 1.4);
      const d2 = debtAt(chain, WETH, TEN_ETH, 18, 8600, 1.8);
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: d1 });
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: TEN_ETH, debt: d2 });
      oil.setMorphoPrice(CBBTC, pBtc); // the venue keeps today's cbBTC price …
      chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = (pBtc * 80n) / 100n; // … the keeper's feed reads 20 % lower
      expected = 1.4 * 0.8; // the cbBTC market at the keeper's feed — still the worst
      const a1 = (Number(pBtc) * 0.8 / 1e8) * 0.86;
      const a2 = (Number(price(chain, WETH)) * 10 / 1e8) * 0.86;
      oldFloor = Math.min(a1, a2) / ((Number(d1) + Number(d2)) / 1e6);
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", JSON.stringify(av.valuation, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
    if (av.valuation.kind !== "OK") return;
    assert.equal(av.valuation.oracleDisagreement?.direction, "venue-optimistic");
    assert.ok(oldFloor < expected - 0.2, `the old floor ${oldFloor} was far below the market's ${expected}`);
    assert.ok(Math.abs(av.valuation.hf - expected) < 0.01, `protected at ${av.valuation.hf}, expected ≈ ${expected} (the old floor was ${oldFloor})`);
    assert.equal(av.valuation.repayMarkets?.length, 2);
  });

  it("the repay is the venue's worst-first replay: it lifts BOTH markets to the target, and one unit less does not", async () => {
    let feedCaps: { asset: Address; cap: number }[] = [];
    const w = world((oil, chain) => {
      // cbBTC worst at 1.10, WETH at 1.20 — both under a 1.40 target, so the cbBTC market must be paid OFF first
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: debtAt(chain, CBBTC, ONE_BTC, 8, 8600, 1.1) });
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: TEN_ETH, debt: debtAt(chain, WETH, TEN_ETH, 18, 8600, 1.2) });
      feedCaps = [
        { asset: CBBTC, cap: (Number(price(chain, CBBTC)) / 1e8) * 0.86 },
        { asset: WETH, cap: (Number(price(chain, WETH)) * 10 / 1e8) * 0.86 },
      ];
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK");
    if (av.valuation.kind !== "OK") return;
    const T = 1.4;
    const R = usdcNeededFor(av.valuation, T, USDC)!;
    // replay the venue's repay: markets in its order, each paid in full before the next
    const m = w.oil.morphoMarketsOf(ACCOUNT_A);
    const replay = (amount: bigint) => {
      let left = amount;
      return m.assets.map((asset, i) => {
        const pay = left >= m.owed[i]! ? m.owed[i]! : left;
        left -= pay;
        const owed = m.owed[i]! - pay;
        if (owed === 0n) return Infinity;
        const cap = feedCaps.find((c) => c.asset.toLowerCase() === asset.toLowerCase())!.cap;
        return cap / (Number(owed) / 1e6);
      });
    };
    const after = replay(R);
    assert.ok(after.every((hf) => hf >= T - 1e-6), `after ${R}: ${after.join(", ")}`);
    const short = replay(R - 1_000_000n);
    assert.ok(short.some((hf) => hf < T), "a dollar less leaves a market under the target");
    assert.equal(after[0], Infinity, "the worst market had to be paid off before the second could be helped");
  });

  it("the simulation by hand: the worst market's need alone, or the full debt ahead plus the later market's need", () => {
    // worst market below the target, the second fine: only the worst market's need
    assert.equal(usdcNeededWorstFirst([{ owedUsdc: 100_000_000n, capacityUsdc: 90_000_000n }, { owedUsdc: 50_000_000n, capacityUsdc: 100_000_000n }], 1.2, 150_000_000n), 25_000_000n);
    // the second market below the target: everything ahead of it in full, then its own need
    assert.equal(usdcNeededWorstFirst([{ owedUsdc: 100_000_000n, capacityUsdc: 200_000_000n }, { owedUsdc: 100_000_000n, capacityUsdc: 90_000_000n }], 1.2, 200_000_000n), 125_000_000n);
    // never more than is owed
    assert.equal(usdcNeededWorstFirst([{ owedUsdc: 100n, capacityUsdc: 0n }, { owedUsdc: 100n, capacityUsdc: 0n }], 1.2, 200n), 200n);
  });

  it("a venue without marketsOf, or one owing market, is judged and sized as one book, exactly as before", async () => {
    const without = world((oil, chain) => {
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: debtAt(chain, CBBTC, ONE_BTC, 8, 8600, 1.1) });
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: TEN_ETH, debt: debtAt(chain, WETH, TEN_ETH, 18, 8600, 1.2) });
      oil.marketsOfMissing.add(MORPHO_VENUE_ADDR.toLowerCase());
    });
    const a = await without.value();
    assert.equal(a.valuation.kind, "OK");
    if (a.valuation.kind === "OK") assert.equal(a.valuation.repayMarkets, undefined);
    const one = world((oil, chain) => {
      oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: debtAt(chain, CBBTC, ONE_BTC, 8, 8600, 1.1) });
    });
    const b = await one.value();
    assert.equal(b.valuation.kind, "OK");
    if (b.valuation.kind === "OK") assert.equal(b.valuation.repayMarkets, undefined);
  });
});
