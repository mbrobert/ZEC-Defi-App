/**
 * Red team RT-20261128-6 (Low): for origin zecSolana, `readExitQuote` (src/nearIntentsExit.ts) bounds the quoted
 * output only from above (`out > inn` is refused). Any positive amountOut passes, so a live quote for 1 ZEC
 * (100,000,000 zatoshi) in that promises 1,000 zatoshi out with a floor of 990 reads as kind "quote" and is shown
 * for the holder to send against. ZEC → ZEC is the same coin at the same 8 decimals: what arrives should be what went
 * in less the stated withdrawal fee, not a hundred-thousandth of it.
 *
 * What it proves: such a quote must be refused (kind !== "quote"). The control is the recorded honest zecSolana shape
 * (out = in − withdrawFee: 99,968,000 / floor 98,968,320 / withdrawFee 32,000 for 100,000,000 in), made real, which
 * reads as "quote" today.
 *
 * Passing = the attack fails. The lowball cases FAIL on today's code (they read as "quote"); the control passes.
 *
 * The answer is the recorded live dry read of 2026-11-23 (docs/research/near-intents-quotes-2026-11-23.json,
 * "out: 1 Solana ZEC -> ZEC at t1"); no real out-direction quote has been read, so the real one is constructed from
 * it plus a deposit address and deadline, as test/nearIntentsExit.test.ts does. Every address is a test value.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readExitQuote, type EntryQuoteRequest } from "../dist/index.js";

const RECORDED: { results: { label: string; request?: EntryQuoteRequest; httpStatus: number; response: any }[] } = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../docs/research/near-intents-quotes-2026-11-23.json", import.meta.url)), "utf8")
);
const LABEL = "out: 1 Solana ZEC -> ZEC at t1";
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const NOW = Date.parse("2026-11-23T20:22:00Z");
/** A well-formed Solana key standing in for a deposit wallet (test value). */
const SOL_DEPOSIT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const FORBIDDEN = { addresses: [] as string[] };

/** A REAL zecSolana quote, constructed from the recorded dry answer: dry:false, a deposit address and a deadline. */
function real(quote: Record<string, unknown> = {}) {
  const r = RECORDED.results.find((x) => x.label === LABEL);
  assert.ok(r && r.request, LABEL);
  const sent = { ...clone(r.request), dry: false };
  const body = clone(r.response);
  body.quoteRequest.dry = false;
  body.quote.depositAddress = SOL_DEPOSIT;
  body.quote.deadline = new Date(NOW + 2 * 60 * 60 * 1000).toISOString();
  body.timestamp = new Date(NOW).toISOString();
  for (const [k, v] of Object.entries(quote)) {
    if (v === undefined) delete body.quote[k];
    else body.quote[k] = v;
  }
  return { sent, body };
}

test("control (passes today): the honest 1 ZEC quote (out = in − withdrawFee) reads as a quote", () => {
  const { sent, body } = real();
  assert.equal(sent.amount, "100000000");
  assert.equal(body.quote.amountOut, "99968000");
  assert.equal(body.quote.minAmountOut, "98968320");
  assert.equal(body.quote.withdrawFee, "32000");
  assert.equal(BigInt(body.quote.amountIn) - BigInt(body.quote.withdrawFee), BigInt(body.quote.amountOut));
  const r = readExitQuote(201, body, sent, NOW, FORBIDDEN);
  assert.equal(r.kind, "quote", JSON.stringify(r));
});

const LOWBALLS: [string, Record<string, unknown>][] = [
  ["out 1,000 / floor 990 zatoshi with withdrawFee 0", { amountOut: "1000", minAmountOut: "990", withdrawFee: "0" }],
  ["out 1,000 / floor 990 zatoshi with no withdrawFee stated", { amountOut: "1000", minAmountOut: "990", withdrawFee: undefined }],
];

for (const [name, quote] of LOWBALLS) {
  test(`attack (fails today): a 1 ZEC zecSolana quote promising ${name} is refused`, () => {
    const { sent, body } = real(quote);
    const r = readExitQuote(201, body, sent, NOW, FORBIDDEN);
    assert.notEqual(r.kind, "quote", `${name}: read as a quote, ${r.kind === "quote" ? r.quote.zatoshiOut : "-"} zatoshi out for ${sent.amount} in`);
  });
}
