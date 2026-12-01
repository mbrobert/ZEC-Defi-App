/**
 * Next up 54 (RT-20261126-3, K-8 on Solana): the observe-only dispatcher leaves a keeper-mode process's work alone — a
 * signature or a Base burn's nonce, a rung the keeper already tried, an open crossing — and refuses only what it would
 * have to send itself.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OBSERVE_ONLY_LEFT_FOR_KEEPER, OBSERVE_ONLY_REFUSAL, OBSERVE_ONLY_SENT_NOTE } from "../src/dispatch/observeOnly.js";
import { Logger, memorySink } from "../src/log.js";
import { SolanaObserveOnlyDispatcher, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";

const t = "2026-11-30T01:00:00.000Z";
const rec = (over: Partial<SolanaDispatchRecord> = {}): SolanaDispatchRecord =>
  ({ key: "acct:1:1:keeper-derisk", account: "acct", episode: 1, seq: 1, action: "keeper-derisk", rung: "derisk", hf: 1.06, status: "PENDING", attempts: 0, createdAt: t, updatedAt: t, ...over }) as SolanaDispatchRecord;
const d = () => new SolanaObserveOnlyDispatcher(new Logger(memorySink().sink, "error"));
const intent = (record: SolanaDispatchRecord) => ({ record, owner: "owner" }) as never;

describe("Next up 54 — the Solana observe-only dispatcher", () => {
  it("a fresh rung is refused permanently, by name", async () => {
    const r = await d().dispatch(intent(rec()));
    assert.equal(r.status, "REFUSED");
    assert.equal((r as { permanent?: boolean }).permanent, true);
    assert.ok((r as { reason: string }).reason.startsWith(OBSERVE_ONLY_REFUSAL));
  });

  for (const [what, over] of [
    ["a signature a keeper sent", { txHash: "5".repeat(64), status: "FAILED" }],
    ["a Base burn's nonce written before its broadcast", { sentNonce: 9 }],
    ["a rung the keeper already tried (a wait, or a failure before any send)", { attempts: 1, status: "REFUSED" }],
  ] as const) {
    it(`${what} is left for a keeper: waiting, never permanent`, async () => {
      const r = await d().dispatch(intent(rec(over as Partial<SolanaDispatchRecord>)));
      assert.deepEqual(r, { status: "FAILED", waiting: true, error: OBSERVE_ONLY_LEFT_FOR_KEEPER });
    });
  }

  it("confirm answers SENT with the note for a keeper's signature or an open crossing's Base hash; never 'nothing was ever sent'", async () => {
    const sig = "5".repeat(64);
    assert.deepEqual(await d().confirm(rec({ status: "SENT", txHash: sig })), { status: "SENT", signature: sig, note: OBSERVE_ONLY_SENT_NOTE });
    const burn = "0x" + "ab".repeat(32);
    const crossing = rec({ status: "SENT", bridge: { chain: "base", stage: "burn-confirmed", burnTxHash: burn, amountUsdc: "1" } as never });
    assert.deepEqual(await d().confirm(crossing), { status: "SENT", signature: burn, note: OBSERVE_ONLY_SENT_NOTE });
  });
});
