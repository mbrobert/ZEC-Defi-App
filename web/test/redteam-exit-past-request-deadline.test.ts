/**
 * Red team 2026-11-27 — Door 1 lets the holder send after the request's own deadline (Low, latent: the exit ships dark).
 *
 * The request asks for `deadline` = now + 2 h (`buildExitQuoteRequest`, ENTRY_REQUEST_DEADLINE_MS). 1Click's
 * specification (docs/ZEC-ROUTES-PARTIAL-2026-11-22.md:224) defines the REQUEST deadline as "when the user refund begins
 * if the swap isn't completed by then"; the QUOTE's `deadline` is when the deposit address goes inactive. The reader
 * (`packages/shared/src/nearIntentsExit.ts:216-227`) bounds the quote's deadline only from BELOW (now + the least deposit window (10 min since D39)), never
 * from above by the request's deadline, and the send gate (`web/lib/exit.ts:173-179`) measures only the quote's
 * deadline. So a quote whose deposit window outlives the request (e.g. 24 h) is accepted, and Send stays enabled
 * after the request's deadline has passed — a transfer the bridge's own rules say is refunded, not swapped (less the
 * refund fee, after an unmeasured delay). No real (not dry) out-direction quote has been read, so whether an honest
 * 1Click ever answers this way is unknown; the bound costs nothing.
 *
 * Passing = the attack fails: either the quote is refused when read, or Send is refused once the request's deadline
 * has passed. The flag is switched on by mutating the imported ENV object in this process only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ENV } from "../lib/env";
import { exitSendRefusal, requestExitQuote } from "../lib/exit";

(ENV as unknown as { zecExitEnabled: boolean }).zecExitEnabled = true;

const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const SIG = "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz";
const NOW = Date.parse("2026-11-27T12:00:00Z");
const HOUR = 60 * 60 * 1000;

const bridge = (depositDeadlineMs: number) =>
  (async (url: string, init?: { body?: string }) => {
    if (url.includes("/v1/exit-readiness")) return { status: 200, json: async () => ({ ready: true, blockedBy: null, reason: "" }) };
    const body = JSON.parse(init!.body!) as Record<string, unknown>;
    return {
      status: 201,
      json: async () => ({
        quote: { amountIn: body.amount, amountOut: "99968000", minAmountOut: "98968320", timeEstimate: 135, depositAddress: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", deadline: new Date(depositDeadlineMs).toISOString() },
        quoteRequest: { ...body, depositMode: "SIMPLE" },
        correlationId: "c1",
        timestamp: new Date(NOW).toISOString(),
        signature: SIG,
      }),
    };
  }) as unknown as typeof fetch;

const PENDING = { kind: "status" as const, status: "PENDING_DEPOSIT" as const, sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] };

test("a deposit window that outlives the request's refund deadline never lets Send go after that deadline", async () => {
  const r = await requestExitQuote(
    { origin: "zecSolana", amount: "100000000", recipient: DEST, wallet: "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK", forbidden: { addresses: [] }, dry: false },
    { fetchImpl: bridge(NOW + 24 * HOUR), now: () => NOW }
  );
  if (r.kind !== "quote") return; // refused at read: the attack fails
  const requestDeadline = NOW + 2 * HOUR; // what buildExitQuoteRequest asked for
  const refusal = exitSendRefusal({ quote: r.quote, status: PENDING, worseUnacknowledged: false, nowMs: requestDeadline + 5 * 60 * 1000 });
  assert.notEqual(refusal, null, "DEFECT: Send is enabled 5 minutes after the request's own deadline, when the bridge's rules say the refund has begun");
});
