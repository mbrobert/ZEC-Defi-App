/**
 * Red team RT-20261128-62 (Suspected → proved here) — the bridge-in's "send exactly…" prompt lacks three of the exit's
 * round-two rules: (a) it shows before any readable status; (b) a seen transfer is forgotten when the next read says
 * PENDING_DEPOSIT again; (c) it stays until the deadline itself, inside the 30-minute window the exit refuses.
 * The prompt's rule lives in `entryPromptRefusal` (web/lib/entry.ts). Passing = the attack fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ENTRY_MIN_DEPOSIT_WINDOW_MS, type EntryQuote, type EntryStatusRead } from "@zyo/shared";
import * as entry from "../lib/entry";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const MIN = 60_000;
const quote = (deadlineMs: number): EntryQuote => ({
  dry: false,
  zatoshiIn: "100000000",
  zecOut: "99968000",
  minZecOut: "98968320",
  timeEstimateS: 600,
  withdrawFee: null,
  refundFee: null,
  depositAddress: "t3JZcvsuaXE6ygokL4XUiZSTrQBUoPYFnXJ",
  depositDeadline: new Date(deadlineMs).toISOString(),
  requestDeadline: new Date(NOW + 120 * MIN).toISOString(),
  refundTo: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs",
  recipient: "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK",
  correlationId: "c",
  signature: "ed25519:x",
  quoteTimestamp: new Date(NOW).toISOString(),
  readAtMs: NOW,
  readAtMonoMs: NaN,
  verifiedIn: "x",
});
const st = (s: string): EntryStatusRead => ({ kind: "status", status: s as never, sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] });
type Gate = (g: { quote: EntryQuote; status: EntryStatusRead | null; stopped: string | null; nowMs: number }) => string | null;
const gate = (): Gate => {
  const f = (entry as Record<string, unknown>).entryPromptRefusal;
  assert.equal(typeof f, "function", "there is no prompt rule to ask: the component decides alone");
  return f as Gate;
};

test("control: a readable PENDING_DEPOSIT with two hours left shows the prompt", () => {
  assert.equal(gate()({ quote: quote(NOW + 120 * MIN), status: st("PENDING_DEPOSIT"), stopped: null, nowMs: NOW }), null);
});

test("attack (a): before any readable status — none yet, or an unreadable one — the prompt is hidden", () => {
  const g = gate();
  assert.notEqual(g({ quote: quote(NOW + 120 * MIN), status: null, stopped: null, nowMs: NOW }), null);
  assert.notEqual(g({ quote: quote(NOW + 120 * MIN), status: { kind: "unreadable", reason: "x" }, stopped: null, nowMs: NOW }), null);
});

test("attack (b): a seen transfer stays seen — KNOWN_DEPOSIT_TX latched, then PENDING_DEPOSIT again", () => {
  assert.notEqual(gate()({ quote: quote(NOW + 120 * MIN), status: st("PENDING_DEPOSIT"), stopped: "The bridge has seen a deposit to this address.", nowMs: NOW }), null);
  const latch = (entry as Record<string, unknown>).entryStopReason as ((s: EntryStatusRead) => string | null) | undefined;
  assert.equal(typeof latch, "function", "no latch rule for the component to keep");
  assert.notEqual(latch!(st("KNOWN_DEPOSIT_TX")), null, "a reported transfer is latched");
  assert.equal(latch!(st("PENDING_DEPOSIT")), null);
});

test("attack (c): inside the least deposit window the prompt is hidden, as the exit refuses its Send", () => {
  const left = ENTRY_MIN_DEPOSIT_WINDOW_MS - MIN;
  assert.notEqual(gate()({ quote: quote(NOW + left), status: st("PENDING_DEPOSIT"), stopped: null, nowMs: NOW }), null);
});
