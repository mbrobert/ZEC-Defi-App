// RT-20261128-16: behind a load-balanced RPC, a lagging node's "not found" must never meet a leading node's block
// height: the status read is taken from a node at least as far on as the slot the height was read at, or refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Connection } from "@solana/web3.js";
import { settleOpenProgress, SolanaStepPendingError } from "../lib/solana/execute";

/** Two backends: the epoch answer comes from a node at `leadSlot` (height past expiry), the status answer from one at `statusSlot`. */
function twoBackends(o: { leadSlot: number; statusSlot: number; status?: { err: unknown; confirmationStatus: string } | null }) {
  return {
    getEpochInfo: async () => ({ blockHeight: 200, absoluteSlot: o.leadSlot, epoch: 1, slotIndex: 0, slotsInEpoch: 432_000 }),
    getSignatureStatuses: async (sigs: string[]) => ({ context: { slot: o.statusSlot }, value: sigs.map(() => o.status ?? null) }),
  } as unknown as Connection;
}
const progress = { init: { state: "done" as const, signature: "i" }, borrow: { state: "submitted" as const, signature: "b", lastValidBlockHeight: 150 } };

test("RT-20261128-16: a 'not found' from a node behind the slot the expiring height was read at is not taken as 'can never land'", async () => {
  await assert.rejects(settleOpenProgress(twoBackends({ leadSlot: 5_000, statusSlot: 4_900 }), progress), SolanaStepPendingError);
});

test("RT-20261128-16 control: the same 'not found' from a node at or past that slot means the borrow can no longer land", async () => {
  assert.deepEqual([...(await settleOpenProgress(twoBackends({ leadSlot: 5_000, statusSlot: 5_000 }), progress))], ["init"]);
  assert.deepEqual([...(await settleOpenProgress(twoBackends({ leadSlot: 5_000, statusSlot: 5_100 }), progress))], ["init"]);
});

test("RT-20261128-16 control: a confirmed status is landed whichever node answered", async () => {
  const landed = await settleOpenProgress(twoBackends({ leadSlot: 5_000, statusSlot: 4_900, status: { err: null, confirmationStatus: "confirmed" } }), progress);
  assert.deepEqual([...landed].sort(), ["borrow", "init"]);
});
