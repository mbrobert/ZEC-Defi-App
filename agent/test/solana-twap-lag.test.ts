/**
 * RT-20261126-21 (Next up 37): a TWAP that lags spot in a fast fall clears klend's TWAP bits on the ZEC reserve. klend
 * still repays (no price check) and liquidates (LIQUIDATION_CHECKS: loaded | age | usage allowed); the keeper used to
 * refuse every rung then. Now a plain repay needs what klend's liquidation needs, and only a sale needs all six bits.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KAMINO_ZCASH_MARKET, ladderFor, rungById } from "@zyo/shared";
import { PRICE_STATUS_ALL_CHECKS, PRICE_STATUS_LIQUIDATION_CHECKS, decodeObligation, decodeReserve, decodeScopeEntry } from "../src/solana/layouts.js";
import { evaluateSolana, type SolanaSnapshot, type SolanaValuation } from "../src/solana/valuation.js";
import { planProtect, type PlanInput } from "../src/solana/policy.js";

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/solana/mainnet-2026-09-12.json", import.meta.url), "utf8"));
const bytes = (k: string) => Buffer.from(fixture.accounts[k].dataBase64, "base64");
const RUST = readFileSync(new URL("../../../solana/programs/oilskin/src/kamino.rs", import.meta.url), "utf8");

test("the agent's price-status constants are klend's, and the program's", () => {
  assert.equal(PRICE_STATUS_ALL_CHECKS, 63);
  assert.equal(PRICE_STATUS_LIQUIDATION_CHECKS, 0b0010_0011, "loaded 1 | age checked 2 | usage allowed 32");
  assert.match(RUST, /pub const PRICE_STATUS_LIQUIDATION_CHECKS: u8 = 0b0010_0011;/);
  assert.match(RUST, /pub const PRICE_STATUS_ALL_CHECKS: u8 = 0b0011_1111;/);
});

test("S2: a ZEC reserve with only the TWAP bits clear is not unvaluable; a missing liquidation check still is", () => {
  const snapWith = (priceStatus: number): SolanaSnapshot => ({
    slot: BigInt(fixture.slot),
    nowS: BigInt(fixture.blockTime),
    obligation: decodeObligation(bytes("obligationTopBorrower")),
    zecReserve: { ...decodeReserve(bytes("zecReserve")), priceStatus },
    usdcReserve: decodeReserve(bytes("usdcReserve")),
    scopeZec: decodeScopeEntry(bytes("scopePrices"), KAMINO_ZCASH_MARKET.reserves.ZEC.scopePriceChain[0]),
    scopeUsdc: decodeScopeEntry(bytes("scopePrices"), KAMINO_ZCASH_MARKET.reserves.USDC.scopePriceChain[0]),
    independent: null,
    accountUsdc: 0n,
    accountZec: 0n,
  });
  const s2 = (status: number) => {
    const v = evaluateSolana(snapWith(status), { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false });
    return v.kind === "UNKNOWN" ? v.reasons.filter((r) => r.startsWith("S2") && r.includes("price status")) : [];
  };
  assert.deepEqual(s2(63), []);
  assert.deepEqual(s2(63 - 4 - 8), [], "TWAP and TWAP-age clear: klend still liquidates, so the keeper still values");
  assert.deepEqual(s2(63 - 16), [], "heuristic clear: not in LIQUIDATION_CHECKS either");
  for (const missing of [1, 2, 32]) assert.equal(s2(63 - missing).length, 1, `missing ${missing}`);
});

// ---- the plan: no sale without every check ----
type Ok = Extract<SolanaValuation, { kind: "OK" }>;
const LADDER_125 = ladderFor(1.25);
const ZEC = 100_000_000n;
const USDC = 1_000_000n;
const LT = 0.65;
const DEBT = 3990;
const priceAt = (hf: number) => (hf * DEBT) / (10 * LT);
function ok(price: number, idleUsdc: number, saleAllowed: boolean): Ok {
  const collateralUsd = 10 * price;
  return { kind: "OK", hf: (collateralUsd * LT) / DEBT, debtUsdc: BigInt(DEBT) * USDC, collateralZec: 10n * ZEC, collateralCtokens: 10n * ZEC, zecUsd: price, liquidationThresholdBps: 6500, loanToValueBps: Math.round((DEBT / collateralUsd) * 10_000), ltvCapBps: 4000, idleUsdc: BigInt(Math.round(idleUsdc * 1e6)), idleZec: 0n, independent: true, saleAllowed, zecChecksWhole: saleAllowed };
}
const derisk = { id: LADDER_125.findIndex((r) => r.id === "derisk"), disarmHf: rungById("derisk", LADDER_125).disarmHf, fireHf: rungById("derisk", LADDER_125).hf };
const input = (v: Ok): PlanInput => ({ valuation: v, rung: derisk, grant: { live: true, allowedRungs: 0b1111, repayLeft: 5_000n * USDC, sellLeft: 5n * ZEC, sellAllowed: true, maxSellSlippageBps: 200 }, keeperUsdc: 10_000n * USDC, saleDiscountBps: 0, marginBps: 50 });
const P = priceAt((rungById("derisk", LADDER_125).hf + rungById("emergency", LADDER_125).hf) / 2);

test("planProtect with a TWAP bit clear: enough idle USDC → the same repay-only as before", () => {
  const a = planProtect(input(ok(P, DEBT, false)));
  const b = planProtect(input(ok(P, DEBT, true)));
  assert.equal(a.kind, "repay-only");
  assert.deepEqual(a, b);
});

test("planProtect with a TWAP bit clear: idle short → never a sale; all the idle USDC repaid when it lifts HF out of the rung (RT-20261127-5), else a wait", () => {
  const withSale = planProtect(input(ok(P, 50, true)));
  assert.equal(withSale.kind, "sale", "control: all six bits → today's sale");
  // 50 USDC idle does not lift HF out of the de-risk rung: the rung waits for the checks with the idle kept for the
  // sale (review of RT-20261127-5 — a partial repay would end the record, and a dust donation could do it).
  const short = planProtect(input(ok(P, 50, false)));
  assert.equal(short.kind, "refused");
  if (short.kind === "refused") {
    assert.equal(short.permanent, false);
    assert.match(short.reason, /a sale needs every klend price check/);
    assert.match(short.reason, /is kept for the sale/);
  }
  // Idle that lifts HF out of the rung goes, all of it, though HF stays under the disarm level: the program accepts a
  // plain repay that leaves the Account with no USDC (RT-20261127-5).
  const lift = DEBT - (10 * P * LT) / derisk.fireHf + 1;
  const out = planProtect(input(ok(P, lift, false)));
  assert.equal(out.kind, "repay-only");
  if (out.kind === "repay-only") {
    assert.equal(out.repayUsdc, BigInt(Math.round(lift * 1e6)));
    assert.equal(out.sellZec, 0n);
    assert.match(out.note ?? "", /a sale needs every klend price check/);
    assert.match(out.note ?? "", /all the Account's idle USDC repaid/);
  }
  // Idle reaches a binding budget: the budget is repaid (the program accepts an exhausted budget).
  const binding = planProtect({ ...input(ok(P, 50, false)), grant: { ...input(ok(P, 50, false)).grant, repayLeft: 40n * USDC } });
  assert.equal(binding.kind, "repay-only");
  if (binding.kind === "repay-only") {
    assert.equal(binding.repayUsdc, 40n * USDC);
    assert.equal(binding.sellZec, 0n);
    assert.match(binding.note ?? "", /the repay budget binds/);
  }
  const none = planProtect(input(ok(P, 0, false)));
  assert.equal(none.kind, "refused");
});

test("review L-1: the dispatcher holds the Base burn while a klend price check is clear", () => {
  const src = readFileSync(new URL("../../src/solana/dispatcher.ts", import.meta.url), "utf8");
  // Since Next up 133 the burn gate reads the ZEC reserve's checks alone (`zecChecksWhole`), item 37's rule.
  // Since Next up 43 the same gate also needs the second Solana source's agreement (`crossChecked`).
  assert.match(src, /if \(decision\.route === "bridge" && pair\.baseAccount && valuation\.zecChecksWhole && !\(crossChecked && "refusal" in crossChecked\)\) \{/);
  assert.match(src, /the Base leg waits while a klend price check on the ZEC reserve is clear/);
});
