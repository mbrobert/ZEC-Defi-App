/**
 * Next up 47 (RT-20261124-2): the bridge-in's "do not send" latch, folded over a sequence of status reads. Since
 * 8669139 the component keeps a stop in its own state; this pins the rule it applies on every poll — the latest stop
 * wins, and no later read (unreadable, or a PENDING_DEPOSIT again) lifts it. Only discarding the quote clears it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { EntryQuote, EntryStatusRead } from "@zyo/shared";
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
const notFound: EntryStatusRead = { kind: "not-found", reason: "The bridge has no record of this deposit address. Do not send ZEC to it." } as never;
const mismatch: EntryStatusRead = { kind: "mismatch", reason: "The bridge's record for this address does not match the quote. Do not send ZEC to this one." } as never;
const unreadable: EntryStatusRead = { kind: "unreadable", reason: "timeout" } as never;

type Latch = (prev: string | null, s: EntryStatusRead) => string | null;
const latch = (): Latch => {
  const f = (entry as Record<string, unknown>).entryDisownedLatch;
  assert.equal(typeof f, "function", "no latch rule: the component folds the reads alone");
  return f as Latch;
};
const fold = (reads: EntryStatusRead[]) => reads.reduce<string | null>((prev, s) => latch()(prev, s), null);
const prompt = (stopped: string | null, last: EntryStatusRead) => entry.entryPromptRefusal({ quote: quote(NOW + 120 * MIN), status: last, stopped, nowMs: NOW });

for (const [name, first] of [["a 404", notFound], ["a mismatch", mismatch]] as const) {
  test(`Next up 47: ${name} then an unreadable read stays disowned, and the send prompt stays hidden`, () => {
    const stopped = fold([first, unreadable]);
    assert.equal(stopped, (first as { reason: string }).reason);
    assert.equal(prompt(stopped, unreadable), stopped);
  });
  test(`Next up 47: ${name} then PENDING_DEPOSIT again stays disowned (no read lifts it)`, () => {
    const stopped = fold([first, st("PENDING_DEPOSIT")]);
    assert.notEqual(stopped, null);
    assert.notEqual(prompt(stopped, st("PENDING_DEPOSIT")), null);
  });
}

test("Next up 47: a seen deposit then PENDING_DEPOSIT stays latched (RT-20261128-62 (b) kept)", () => {
  assert.notEqual(fold([st("KNOWN_DEPOSIT_TX"), st("PENDING_DEPOSIT")]), null);
});

test("Next up 47 control: no disowning read latches nothing, and PENDING_DEPOSIT with time left shows the prompt", () => {
  assert.equal(fold([unreadable]), null);
  assert.equal(fold([st("PENDING_DEPOSIT")]), null);
  assert.equal(prompt(fold([st("PENDING_DEPOSIT")]), st("PENDING_DEPOSIT")), null);
});
