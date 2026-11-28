/**
 * Red team RT-20261128-5 (Low): `readExitStatus` (src/nearIntentsExit.ts, the "field by field" check) compares only
 * recipient, refundTo, amount, originAsset and destinationAsset of the bridge's stored quoteRequest. A status-200
 * record for the issued deposit address whose request was a different swap (recipientType or refundType INTENTS,
 * swapType FLEX_INPUT, a 100 % slippage allowance, another depositType, a dry request) or whose quote carries a
 * floor of 1 zatoshi is read as kind "status", and the page's send gate then allows a send on PENDING_DEPOSIT.
 *
 * What it proves: each tampered record must be read as kind "mismatch". The honest record (the request this page
 * builds, made real, echoed back unchanged) is the control and reads as "status" today.
 *
 * Passing = the attack fails. The tampered cases FAIL on today's code (they read as "status"); the control passes.
 *
 * The request is the recorded live dry read of 2026-11-23 (docs/research/near-intents-quotes-2026-11-23.json,
 * "out: 1 Solana ZEC -> ZEC at t1") with dry:false; no real status record has been read, so the record shape is
 * constructed from it. Every address is a test value.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readExitStatus, type EntryQuoteRequest } from "../dist/index.js";

const RECORDED: { results: { label: string; request?: EntryQuoteRequest; httpStatus: number; response: any }[] } = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../docs/research/near-intents-quotes-2026-11-23.json", import.meta.url)), "utf8")
);
const LABEL = "out: 1 Solana ZEC -> ZEC at t1";
const rec = RECORDED.results.find((x) => x.label === LABEL);
assert.ok(rec && rec.request, LABEL);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const SOL_WALLET = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";
/** A well-formed Solana key standing in for the issued deposit wallet (test value). */
const SOL_DEPOSIT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

/** The request this page sent for the real quote: the recorded one, made real. */
const SENT = { ...clone(rec.request!), dry: false };
assert.equal(SENT.recipient, T1);
assert.equal(SENT.refundTo, SOL_WALLET);

/**
 * What the page holds for the issued exit. The quote's numbers ride along (as a loose variable, not a literal at the
 * call) so a fix may compare the stored floor with them; today's reader ignores them.
 */
const ISSUED = {
  origin: "zecSolana" as const,
  depositAddress: SOL_DEPOSIT,
  recipient: T1,
  refundTo: SOL_WALLET,
  amountIn: "100000000",
  zatoshiOut: rec.response.quote.amountOut as string,
  minZatoshiOut: rec.response.quote.minAmountOut as string,
};

/** The bridge's status record for the issued address: the honest quote and the request echoed back unchanged. */
function record(tamper: (r: { quote: Record<string, unknown>; quoteRequest: Record<string, unknown> }) => void = () => {}) {
  const qr = {
    quote: { depositAddress: SOL_DEPOSIT, amountIn: "100000000", amountOut: rec!.response.quote.amountOut, minAmountOut: rec!.response.quote.minAmountOut },
    quoteRequest: { ...clone(SENT), depositMode: "SIMPLE" } as Record<string, unknown>,
  };
  tamper(qr);
  return { status: "PENDING_DEPOSIT", updatedAt: "2026-11-23T20:30:00Z", quoteResponse: qr, swapDetails: {} };
}

test("control (passes today): the honest record for the issued address reads as a status", () => {
  const r = readExitStatus(200, record(), ISSUED);
  assert.equal(r.kind, "status", JSON.stringify(r));
});

const TAMPERS: [string, (r: { quote: Record<string, unknown>; quoteRequest: Record<string, unknown> }) => void][] = [
  ['recipientType "INTENTS" (ZEC credited inside NEAR Intents, not sent to the t-address)', (r) => (r.quoteRequest.recipientType = "INTENTS")],
  ['refundType "INTENTS" (a refund kept inside NEAR Intents, not returned to the wallet)', (r) => (r.quoteRequest.refundType = "INTENTS")],
  ['swapType "FLEX_INPUT"', (r) => (r.quoteRequest.swapType = "FLEX_INPUT")],
  ["slippageTolerance 10000 (a 100 % allowance)", (r) => (r.quoteRequest.slippageTolerance = 10000)],
  ['depositType "INTENTS" (not ORIGIN_CHAIN)', (r) => (r.quoteRequest.depositType = "INTENTS")],
  ["dry true (a record for a request that issued no address)", (r) => (r.quoteRequest.dry = true)],
  ['quote.minAmountOut "1" (a floor of one zatoshi)', (r) => (r.quote.minAmountOut = "1")],
];

for (const [name, tamper] of TAMPERS) {
  test(`attack (fails today): a record for the issued address with ${name} is a mismatch, not a status`, () => {
    const r = readExitStatus(200, record(tamper), ISSUED);
    assert.equal(r.kind, "mismatch", `${name}: read as ${r.kind}, so the send gate would allow a send on ${r.kind === "status" ? r.status : "-"}`);
  });
}
