/**
 * Red team 2026-11-29 — three Lows against 323079d (the bridge-out's USDC -> ZEC price band):
 *  C1 RT-20261129-4: the price is checked once, at the quote; Send stays open up to ~110 min with no re-check.
 *  C2 RT-20261129-5: the 1 % band (measured before the fee) and the 1 % fee line compose to ~2 % under Scope with no tick.
 *  C3 RT-20261129-6: any fresh positive Scope value is trusted — Kamino's own heuristic band and TWAP divergence are skipped.
 * Passing = the attack fails. C1 is a source pin (no send-time price input exists yet); the fix may re-issue it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { type ExitQuote, exitFeeAboveLine, exitQuotePriceGapBps } from "@zyo/shared";
import { exitPriceRefusal, exitSendRefusal } from "../lib/exit";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const NOW = Date.parse("2026-11-29T18:08:16Z");
const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const PENDING = { kind: "status" as const, status: "PENDING_DEPOSIT" as const, sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] };
function q(over: Partial<ExitQuote>): ExitQuote {
  return { dry: false, origin: "usdcBase", amountIn: "800000000", zatoshiOut: "0", minZatoshiOut: "0", timeEstimateS: 100, withdrawFee: "32000", refundFee: "2400",
    depositAddress: "0x00000000000000000000000000000000000dead1", depositDeadline: new Date(NOW + 2 * 3600e3).toISOString(), requestDeadline: new Date(NOW + 2 * 3600e3).toISOString(),
    refundTo: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", recipient: T1, correlationId: "c", signature: "ed25519:x", quoteTimestamp: new Date(NOW).toISOString(), readAtMs: NOW, readAtMonoMs: NaN, verifiedIn: "x", ...over } as ExitQuote;
}
const P = 746.004;
const fair = 800 / P * 1e8; // zatoshi at Scope
// SETUP (builder, RT-20261129-6 fix): a price now carries its TWAP and the ZEC reserve's own limits (VERIFIED-SOLANA-FACTS:
// $400-$2,000, 1,000 bps, 240 s). Each price below gets a TWAP at the time it is read; no assertion changed.
const kamino = (tsS: number, twapUsd = P) => ({ twapUsd, twapUnixTimestamp: tsS, heuristicLowUsd: 400, heuristicHighUsd: 2000, maxTwapDivergenceBps: 1000, maxAgeTwapS: 240 });

test("C2: price band (before fee) + fee line compose to ~2 % silent, ~3 % at the floor", () => {
  // ZEC bought (out+fee) is 0.999 % worse than Scope; the fee is exactly 1 % of that ZEC.
  const bought = Math.ceil(fair / 1.00999);
  const fee = Math.floor(bought / 100);
  const out = bought - fee;
  const quote = q({ zatoshiOut: String(out), minZatoshiOut: String(Math.floor(out * 0.99)), withdrawFee: String(fee) });
  const price = { priceUsd: P, unixTimestamp: Math.floor(NOW / 1000) - 5, ...kamino(Math.floor(NOW / 1000) - 5) };
  const arrives = (1 - out / fair) * 100;
  assert.ok(arrives > 1.95, `the scene: ZEC arriving ${arrives.toFixed(2)} % under Scope (gap before fee ${exitQuotePriceGapBps(quote, P)!.toFixed(1)} bps)`);
  assert.ok(exitPriceRefusal(quote, price, NOW) !== null || exitFeeAboveLine(quote) !== null, "a quote delivering ~2 % under Scope is neither refused nor asks for the holder's tick");
});

test("C3: a fresh Scope price 10 % high (outside the reserve's TWAP band) lets a 9 % lowball through", () => {
  const out = Math.floor(fair * 0.91);
  const quote = q({ zatoshiOut: String(out), minZatoshiOut: String(Math.floor(out * 0.99)) });
  // a price outside Kamino's own heuristic band ($400-$2,000 on the reserve) must not be trusted
  assert.notEqual(exitPriceRefusal(q({ zatoshiOut: "1", minZatoshiOut: "1", withdrawFee: null }), { priceUsd: 1.8e19, unixTimestamp: Math.floor(NOW / 1000), ...kamino(Math.floor(NOW / 1000)) }, NOW), null, "a price of 1.8e19 USD passes any quote");
  assert.notEqual(exitPriceRefusal(quote, { priceUsd: P * 1.1, unixTimestamp: Math.floor(NOW / 1000), ...kamino(Math.floor(NOW / 1000)) }, NOW), null, "a fresh price 10 % high (outside the reserve's TWAP band) lets a 9 % lowball through");
});

test("C1: the price is never asked again: Send opens 100 min later after a 10 % ZEC drop", () => {
  const out = Math.floor(fair * 0.995) - 32000;
  const quote = q({ zatoshiOut: String(out), minZatoshiOut: String(Math.floor(out * 0.99)) });
  assert.equal(exitPriceRefusal(quote, { priceUsd: P, unixTimestamp: Math.floor(NOW / 1000), ...kamino(Math.floor(NOW / 1000)) }, NOW), null);
  const later = NOW + 100 * 60e3;
  assert.ok(exitPriceRefusal(quote, { priceUsd: P * 0.9, unixTimestamp: Math.floor(later / 1000), ...kamino(Math.floor(later / 1000), P * 0.9) }, later), "the scene: a fresh check would refuse it");
  // the send path must re-check the price before the transfer (the click's recheck and each runner)
  const step = readFileSync(join(__dirname, "..", "components", "ZecExitStep.tsx"), "utf8");
  const rc = step.slice(step.indexOf("const recheckNow"), step.indexOf("const recheckNow") + 1500);
  assert.match(rc, /exitPriceRefusal\(/, "the price is never asked again after the quote: Send opens 100 min later after a 10 % drop");
});
