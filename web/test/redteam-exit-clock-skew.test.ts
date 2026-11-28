/**
 * Red team RT-20261128-4 (Low) — Door 1's send gate trusts the page clock alone.
 *
 * The shared reader (`readExitQuote`, packages/shared/src/nearIntentsExit.ts) checks a live quote's deposit deadline
 * against BOTH the page clock and the bridge's own `timestamp`, so a quote is only shown when the address will be
 * watched for at least ENTRY_MIN_DEPOSIT_WINDOW_MS by either clock. The send gate (`exitSendRefusal` →
 * `exitDeadlineRefusal`, web/lib/exit.ts) measures the deadline against the page clock only. A holder whose
 * computer clock runs 60 minutes slow gets a quote stamped P+60 min with a deadline of P+120 min; 85 page-minutes
 * later the bridge stopped watching the address 25 real minutes ago, and the gate still says Send.
 * What this proves: the gate returns null for that send today. Passing = the attack fails: the gate refuses a send
 * past (or too near) the deadline as the bridge's clock counts it. The quote is read through the real shared reader
 * from a fake bridge answer; nothing needs Door 1's flag and nothing leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ENTRY_MIN_DEPOSIT_WINDOW_MS, buildExitQuoteRequest, readExitQuote, type ExitQuote, type ExitStatusRead } from "@zyo/shared";
import { exitSendRefusal } from "../lib/exit";

const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const WALLET = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D";
const DEPOSIT = "0x00000000000000000000000000000000000dead1";
const SIG = "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz";
const MIN = 60_000;
/** The page clock when the quote is read. */
const P = Date.parse("2026-11-28T12:00:00Z");

const PENDING: ExitStatusRead = { kind: "status", status: "PENDING_DEPOSIT", sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] };

/** A live Base quote read at page time P from a bridge whose clock reads `bridgeNow`, with a deadline 60 min after it. */
function liveQuote(bridgeNow: number): ExitQuote {
  const b = buildExitQuoteRequest({ origin: "usdcBase", amount: "800000000", recipient: DEST, wallet: WALLET, dry: false, nowMs: P, forbidden: { addresses: [] } });
  assert.ok(b.ok, "set-up: the request builds");
  const sent = b.body;
  const answer = {
    quote: { amountIn: sent.amount, amountOut: "99968000", minAmountOut: "98968320", timeEstimate: 135, refundFee: "1255", withdrawFee: "32000", depositAddress: DEPOSIT, deadline: new Date(bridgeNow + 60 * MIN).toISOString() },
    quoteRequest: { ...sent, depositMode: "SIMPLE" },
    correlationId: "c1",
    timestamp: new Date(bridgeNow).toISOString(),
    signature: SIG,
  };
  const r = readExitQuote(201, answer, sent, P, { addresses: [] });
  assert.equal(r.kind, "quote", "set-up: the shared reader accepts this quote");
  if (r.kind !== "quote") throw new Error("unreachable");
  return r.quote;
}

test("set-up: the window the gate keeps is shorter than the 35 page-minutes left in the attack", () => {
  assert.ok(ENTRY_MIN_DEPOSIT_WINDOW_MS < 35 * MIN, "if the window grows past 35 minutes this scene no longer separates the two clocks");
});

test("control: page and bridge clocks agree; at P+85 min the address expired 25 min ago and the gate refuses", () => {
  const q = liveQuote(P);
  assert.equal(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: P }), null, "an honest live quote may be sent at once");
  assert.notEqual(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: P + 85 * MIN }), null);
});

test("attack (RT-20261128-4): the page clock runs 60 min slow; at page time P+85 min (bridge time P+145) the deadline P+120 has passed, and Send is still enabled", () => {
  const q = liveQuote(P + 60 * MIN);
  assert.equal(Date.parse(q.depositDeadline!), P + 120 * MIN, "set-up: the deposit deadline is the bridge's P+120 min");
  assert.equal(Date.parse(q.quoteTimestamp), P + 60 * MIN, "set-up: the quote carries the bridge's own clock");
  const r = exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: P + 85 * MIN });
  assert.notEqual(r, null, "by the bridge's clock this address stopped being watched 25 minutes ago; Send must be refused");
});
