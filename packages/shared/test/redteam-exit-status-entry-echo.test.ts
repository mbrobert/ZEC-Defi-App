/**
 * Red team 2026-11-28, verification of 0daa142 (Next up 96).
 *  Tests 2-8 (RT-20261128-5, reopened): `readExitStatus` still reads as a good status a stored request whose
 *  appFees pay a third party, that carries virtualChainRecipient / customRecipientMsg (keys the quote reader refuses
 *  as routing elsewhere), whose request deadline is already past, that is insured / confidential, that uses
 *  depositMode MEMO, or whose stored quote.amountIn differs from the request.
 *  Tests 10-13 (RT-20261128-17, the entry's twin of RT-20261128-14 and the unknown-key rule): `readEntryQuote`
 *  accepts insured, confidentiality ADVANCED, a changed quoteWaitingTimeMs and an unknown routing key.
 * Passing = the attack fails. Reads only the in-repo 2026-11-23 capture.
 */
// Passing = attack fails. A failing test = bypass proved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readExitStatus, readEntryQuote } from "../dist/index.js";
const J = JSON.parse(readFileSync(new URL("../../../docs/research/near-intents-quotes-2026-11-23.json", import.meta.url), "utf8"));
const rec = (l) => J.results.find((x) => x.label === l);
const clone = (v) => JSON.parse(JSON.stringify(v));
const out = rec("out: 1 Solana ZEC -> ZEC at t1");
const SENT = { ...clone(out.request), dry: false };
const DEP = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
// requestDeadline added 2026-11-28 by agreement (cursor owner and second session): the page passes the deadline it sent.
const ISSUED = { origin: "zecSolana", depositAddress: DEP, recipient: SENT.recipient, refundTo: SENT.refundTo, amountIn: "100000000", minZatoshiOut: out.response.quote.minAmountOut, requestDeadline: SENT.deadline };
function record(t = () => {}) {
  const qr = { quote: { depositAddress: DEP, amountIn: "100000000", amountOut: out.response.quote.amountOut, minAmountOut: out.response.quote.minAmountOut, deadline: "2026-11-28T13:00:00Z" },
               quoteRequest: { ...clone(SENT), depositMode: "SIMPLE" } };
  t(qr);
  return { status: "PENDING_DEPOSIT", updatedAt: "2026-11-28T12:00:00Z", quoteResponse: qr, swapDetails: {} };
}
test("control: honest record reads as status", () => assert.equal(readExitStatus(200, record(), ISSUED).kind, "status"));
const T = [
  ["appFees paying a third party 50 %", (r) => (r.quoteRequest.appFees = [{ recipient: "thief.near", fee: 5000 }])],
  ["virtualChainRecipient (an unknown routing key the quote reader refuses)", (r) => (r.quoteRequest.virtualChainRecipient = "0xb4c2fbec9d610F9A3a9b843c47b1A8095ceC887C")],
  ["customRecipientMsg", (r) => (r.quoteRequest.customRecipientMsg = "x")],
  ["request deadline already past (refund begins at once)", (r) => (r.quoteRequest.deadline = "2020-01-01T00:00:00Z")],
  ["insured true / confidentiality ADVANCED", (r) => { r.quoteRequest.insured = true; r.quoteRequest.confidentiality = "ADVANCED"; }],
  ["depositMode MEMO with a stored memo", (r) => { r.quoteRequest.depositMode = "MEMO"; r.quote.depositMemo = "123"; }],
  ["stored quote.amountIn differs from the request", (r) => (r.quote.amountIn = "1")],
];
for (const [n, f] of T) test("exit status: " + n + " must be a mismatch", () => assert.equal(readExitStatus(200, record(f), ISSUED).kind, "mismatch"));

// Entry twin of RT-20261128-14 and the unknown-key rule
const inn = rec("in: 1 ZEC -> Solana ZEC");
const NOW = Date.parse(inn.response.timestamp);
test("control: recorded entry dry quote reads", () => assert.equal(readEntryQuote(inn.httpStatus, inn.response, inn.request, NOW).kind, "quote"));
const E = [
  ["insured true", (b) => (b.quoteRequest.insured = true)],
  ["confidentiality ADVANCED", (b) => (b.quoteRequest.confidentiality = "ADVANCED")],
  ["quoteWaitingTimeMs 0 -> 99999", (b) => (b.quoteRequest.quoteWaitingTimeMs = 99999)],
  ["virtualChainRecipient", (b) => (b.quoteRequest.virtualChainRecipient = "0xb4c2fbec9d610F9A3a9b843c47b1A8095ceC887C")],
];
for (const [n, f] of E) test("entry quote echo: " + n + " must be refused", () => { const b = clone(inn.response); f(b); assert.notEqual(readEntryQuote(201, b, inn.request, NOW).kind, "quote"); });
