/**
 * Red team RT-20261128-3 (Low) — Door 1's send gate treats an UNREADABLE status as "go".
 *
 * `exitSendRefusal` (web/lib/exit.ts) refuses a null status, a 404 ("not-found") and a mismatch, but returns null —
 * Send enabled — for `kind: "unreadable"`. `ZecExitStep.tsx` overwrites `status` on every poll with no latch, so:
 *   (a) the bridge says "no record of this deposit address" (404) or answers about another address; one poll later a
 *       timeout or a 5xx makes the status "unreadable", and Send is enabled again for an address the bridge disowned;
 *   (b) the very first poll is unreadable, so Send opens before the bridge has EVER answered about this address —
 *       the case the gate's own comment says must not happen ("nothing is sent before the bridge has answered").
 * What this proves: (1) the pure gate, given a live quote and an unreadable status with no earlier answer, still
 * returns null today; (2) the component keeps no latch for a 404 / mismatch that only `discard()` clears.
 * Passing = the attack fails: an unreadable status refuses, and a disowning answer is latched until discard().
 * Nothing here needs Door 1's flag: the gate is a plain function and the component pin reads source text.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildExitQuoteRequest, readExitQuote, type ExitQuote, type ExitStatusRead } from "@zyo/shared";
import { exitSendRefusal } from "../lib/exit";

const ROOT = join(__dirname, "..");
const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const WALLET = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D";
const DEPOSIT = "0x00000000000000000000000000000000000dead1";
const SIG = "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz";
const NOW = Date.parse("2026-11-28T12:00:00Z");

/** A live Base quote read the way the page reads one: built request, honest bridge answer, the shared reader. */
function liveQuote(): ExitQuote {
  const b = buildExitQuoteRequest({ origin: "usdcBase", amount: "800000000", recipient: DEST, wallet: WALLET, dry: false, nowMs: NOW, forbidden: { addresses: [] } });
  assert.ok(b.ok, "set-up: the request builds");
  const sent = b.body;
  const answer = {
    quote: { amountIn: sent.amount, amountOut: "99968000", minAmountOut: "98968320", timeEstimate: 135, refundFee: "1255", withdrawFee: "32000", depositAddress: DEPOSIT, deadline: new Date(NOW + 60 * 60_000).toISOString() },
    quoteRequest: { ...sent, depositMode: "SIMPLE" },
    correlationId: "c1",
    timestamp: new Date(NOW).toISOString(),
    signature: SIG,
  };
  const r = readExitQuote(201, answer, sent, NOW, { addresses: [] });
  assert.equal(r.kind, "quote", "set-up: an honest live quote is accepted");
  if (r.kind !== "quote") throw new Error("unreachable");
  assert.ok(r.quote.depositAddress && r.quote.depositDeadline, "set-up: the quote is live, with a deposit address and deadline");
  return r.quote;
}

const PENDING: ExitStatusRead = { kind: "status", status: "PENDING_DEPOSIT", sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] };
const UNREADABLE: ExitStatusRead = { kind: "unreadable", reason: "x" };

test("control: a live quote whose bridge status is PENDING_DEPOSIT may be sent", () => {
  assert.equal(exitSendRefusal({ quote: liveQuote(), status: PENDING, worseUnacknowledged: false, nowMs: NOW }), null);
});

test("control: a 404 and a mismatch refuse today (the latest status decides)", () => {
  const q = liveQuote();
  assert.notEqual(exitSendRefusal({ quote: q, status: { kind: "not-found", reason: "Do not send" }, worseUnacknowledged: false, nowMs: NOW }), null);
  assert.notEqual(exitSendRefusal({ quote: q, status: { kind: "mismatch", reason: "Do not send" }, worseUnacknowledged: false, nowMs: NOW }), null);
});

test("attack (RT-20261128-3): an unreadable status — the bridge has never vouched for this address, or disowned it a poll ago — still enables Send", () => {
  const r = exitSendRefusal({ quote: liveQuote(), status: UNREADABLE, worseUnacknowledged: false, nowMs: NOW });
  assert.notEqual(r, null, "an unreadable status is not an answer about this address; Send must stay shut");
});

test("attack (RT-20261128-3): ZecExitStep latches a 404 / mismatch in its own state, which only discard() clears", () => {
  const src = readFileSync(join(ROOT, "components", "ZecExitStep.tsx"), "utf8");
  const tickStart = src.indexOf("const tick = async");
  const tickEnd = src.indexOf("timer = setTimeout(tick, POLL_FIRST_MS)");
  assert.ok(tickStart > 0 && tickEnd > tickStart, "set-up: the status poll is where it was");
  const tick = src.slice(tickStart, tickEnd);
  const discardStart = src.indexOf("const discard = () => {");
  assert.ok(discardStart > 0, "set-up: discard() is where it was");
  const discard = src.slice(discardStart, src.indexOf("};", discardStart));

  assert.match(tick, /not-found|mismatch/, "the poll must single out a 404 / mismatch instead of overwriting it with the next poll");
  // Every state setter or ref the poll writes, other than the overwritten status and the display-only lastGood.
  const written = new Set<string>();
  for (const m of tick.matchAll(/\b(set[A-Z]\w*)\(/g)) if (!["setStatus", "setLastGood", "setTimeout"].includes(m[1]!)) written.add(m[1]!);
  for (const m of tick.matchAll(/\b(\w+)\.current\s*=/g)) written.add(`${m[1]}.current`);
  const latches = [...written].filter((w) => (w.endsWith(".current") ? new RegExp(`\\b${w.replace(".", "\\.")}\\s*=`).test(discard) : new RegExp(`\\b${w}\\(`).test(discard)));
  assert.ok(latches.length > 0, `no latch: the poll writes only ${[...written].join(", ") || "status / lastGood"}, none of which discard() clears`);
  // The latch must reach the gate.
  const gateLine = src.slice(src.indexOf("const gateAt"), src.indexOf("const doSend"));
  const names = latches.map((l) => (l.endsWith(".current") ? l.slice(0, -".current".length) : l.slice(3, 4).toLowerCase() + l.slice(4)));
  assert.ok(names.some((n) => new RegExp(`\\b${n}\\b`).test(gateLine)), `the latch (${names.join(", ")}) is never consulted by the send gate`);
});
