/**
 * Next up 133: klend's refreshed obligation carries the AND of its ZEC (deposit) and USDC (borrow) reserves' price
 * status (VERIFIED-SOLANA-FACTS "klend price-status flags", read 2026-12-02). The program's `keeper_protect` now asks
 * the obligation for the rung's bits as well as the ZEC reserve, so the keeper's valuation does too: it never plans
 * what the program refuses.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { decodeObligation, decodeReserve, decodeScopeEntry } from "../src/solana/layouts.js";
import { evaluateSolana, pricesAllowSale, type SolanaSnapshot } from "../src/solana/valuation.js";

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/solana/mainnet-2026-09-12.json", import.meta.url), "utf8"));
const bytes = (k: string) => Buffer.from(fixture.accounts[k].dataBase64, "base64");
const RUST = readFileSync(new URL("../../../solana/programs/oilskin/src/instructions/keeper_protect.rs", import.meta.url), "utf8");

const snapWith = (zecStatus: number, obligationStatus: number): SolanaSnapshot => ({
  slot: BigInt(fixture.slot),
  nowS: BigInt(fixture.blockTime),
  obligation: { ...decodeObligation(bytes("obligationTopBorrower")), priceStatus: obligationStatus },
  zecReserve: { ...decodeReserve(bytes("zecReserve")), priceStatus: zecStatus },
  usdcReserve: decodeReserve(bytes("usdcReserve")),
  scopeZec: decodeScopeEntry(bytes("scopePrices"), KAMINO_ZCASH_MARKET.reserves.ZEC.scopePriceChain[0]),
  scopeUsdc: decodeScopeEntry(bytes("scopePrices"), KAMINO_ZCASH_MARKET.reserves.USDC.scopePriceChain[0]),
  independent: null,
  accountUsdc: 0n,
  accountZec: 0n,
});
const value = (zec: number, obligation: number) =>
  evaluateSolana(snapWith(zec, obligation), { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false });
const s2Obligation = (zec: number, obligation: number) => {
  const v = value(zec, obligation);
  return v.kind === "UNKNOWN" ? v.reasons.filter((r) => r.startsWith("S2") && r.includes("obligation")) : [];
};

test("the program asks the obligation for the rung's bits beside the ZEC reserve", () => {
  assert.match(RUST, /protect_prices_ok\(zec_reserve\.price_status, before\.price_status, sell_zec\)/);
});

test("S2: an obligation missing a liquidation check (a USDC price klend would not liquidate on) is unvaluable", () => {
  assert.deepEqual(s2Obligation(63, 63), []);
  assert.deepEqual(s2Obligation(63, 63 - 4 - 8), [], "the USDC TWAP lags: klend still liquidates, so the keeper still values");
  for (const missing of [1, 2, 32]) assert.equal(s2Obligation(63, 63 - missing).length, 1, `obligation missing ${missing}`);
});

test("a sale needs all six bits on the obligation as well as the ZEC reserve (pricesAllowSale, which saleAllowed reports)", () => {
  assert.equal(pricesAllowSale(63, 63), true);
  assert.equal(pricesAllowSale(63, 63 - 4), false, "the USDC reserve's TWAP lags: no sale");
  assert.equal(pricesAllowSale(63, 63 - 16), false, "the USDC reserve's heuristic check is clear: no sale");
  assert.equal(pricesAllowSale(63 - 4, 63), false, "item 37's rule on the ZEC reserve is unchanged");
});

test("review of Next up 133 (M): the Base burn is gated on the ZEC reserve's checks alone, not on the USDC TWAP", () => {
  const val = readFileSync(new URL("../../src/solana/valuation.ts", import.meta.url), "utf8");
  const disp = readFileSync(new URL("../../src/solana/dispatcher.ts", import.meta.url), "utf8");
  assert.match(val, /zecChecksWhole: \(s\.zecReserve\.priceStatus & PRICE_STATUS_ALL_CHECKS\) === PRICE_STATUS_ALL_CHECKS,/, "the ZEC reserve's six bits, no obligation");
  assert.match(disp, /decision\.route === "bridge" && pair\.baseAccount && valuation\.zecChecksWhole/);
  assert.doesNotMatch(disp, /decision\.route === "bridge"[^\n]*valuation\.saleAllowed/, "the burn no longer waits on the USDC reserve's TWAP");
});
