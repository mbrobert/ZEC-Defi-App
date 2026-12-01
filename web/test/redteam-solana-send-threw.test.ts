/**
 * Red team 2026-11-28, RT-20261128-2 (Medium): a Solana open's borrow whose `wallet.sendTransaction` call threw a
 * non-rejection error is signed a second time on "Continue".
 *
 * `sendStep` (web/lib/solana/execute.ts) catches any error from `wallet.sendTransaction` and emits `failed` with no
 * signature. A wallet adapter that signs, then relays through an RPC that answers an error (a 503, a timeout) after the
 * transaction went out, lands here — the transaction may be on its way. Today the step says "The transaction failed.
 * Nothing moved." (web/lib/solana/copy.ts), SolanaSignStep's `progressOf` keeps it as `{ state: "failed" }`,
 * `settleOpenProgress` reads that as not landed, and the resume signs the borrow again: two borrows of the planned
 * USDC once the first lands.
 *
 * What this proves: with a wallet that records every transaction it is handed and throws
 * "failed to send transaction: 503 Service Unavailable" on the first borrow, the open → progressOf → settle → resume
 * sequence the page runs hands the wallet exactly ONE borrow, and no `failed` event for such an error tells the owner
 * "Nothing moved". Control: a wallet that throws "User rejected the request" (nothing was broadcast) may say it was
 * declined and may be retried.
 *
 * Passing = the attack fails. No network: a fake connection and wallet capture the transactions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { expectedAfterLanded, planSolanaOpen, positionMoved, type OpenStepId } from "../lib/solana/plan";
import { runSolanaOpen, settleOpenProgress, type OpenProgress, type SolanaStepEvent } from "../lib/solana/execute";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const NOW_S = Math.floor(Date.now() / 1000); // this computer's clock: a chain time 30 days or more from it refuses the grant (Next up 51)
const SEND_503 = "failed to send transaction: 503 Service Unavailable";

const isBorrow = (ix: TransactionInstruction): boolean => {
  const d = OILSKIN_SOLANA_IDL.instructions.borrow.discriminator as readonly number[];
  return ix.programId.equals(PROGRAM) && ix.data.length >= 8 && d.every((b, i) => ix.data[i] === b);
};

function rig(throwOnFirstBorrow: string) {
  const owner = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const handed: Transaction[] = [];
  let armed = true;
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000 }),
    confirmTransaction: async () => ({ value: { err: null } }),
    // the first borrow has not landed when the page re-reads, and its blockhash is still valid: it can still land
    getSignatureStatuses: async (s: string[]) => ({ context: { slot: 1 }, value: s.map(() => null) }),
    getBlockHeight: async () => 10,
  } as unknown as Connection;
  const wallet = {
    publicKey: owner,
    sendTransaction: async (tx: Transaction) => {
      handed.push(tx);
      if (armed && tx.instructions.some(isBorrow)) {
        armed = false;
        throw new Error(throwOnFirstBorrow);
      }
      return `sig${handed.length}`;
    },
  };
  const plan = planSolanaOpen({ collateralZec: 10, entryHf: 4, view: demoSolanaBorrow() })!;
  const base = { oracles: TODAY_ORACLES, conn, wallet, programId: PROGRAM, account: accountPda(PROGRAM, owner), keeper, plan, nowS: NOW_S };
  return { conn, base, plan, handed, borrows: () => handed.filter((tx) => tx.instructions.some(isBorrow)).length };
}

/** SolanaSignStep's emit reducer and `progressOf` (web/components/solana/wizard/SolanaSignStep.tsx), over the step ids. */
type StepState = { state: string; signature?: string; lastValidBlockHeight?: number };
function progressOf(ids: OpenStepId[], events: SolanaStepEvent[]): OpenProgress {
  const states: Record<number, StepState> = {};
  for (const e of events) {
    const sig = (e as { signature?: string }).signature;
    states[e.step] =
      e.type === "signing" ? { state: "signing" }
      : e.type === "submitted" ? { state: "submitted", signature: e.signature, lastValidBlockHeight: e.lastValidBlockHeight }
      : e.type === "done" ? { state: "done", signature: e.signature }
      : { ...states[e.step], state: "failed", ...(sig ? { signature: sig } : {}) };
  }
  const p: OpenProgress = {};
  ids.forEach((id, i) => {
    const x = states[i];
    if (!x) return;
    if (x.state === "done") p[id] = { state: "done", signature: x.signature };
    else if (x.state === "submitted") p[id] = { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight };
    else if (x.state === "failed") p[id] = x.signature ? { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight } : { state: "failed" };
  });
  return p;
}

/** The page's open, then "Continue": progressOf → settleOpenProgress → resume with what landed. Refusals end the run. */
async function openThenContinue(r: ReturnType<typeof rig>): Promise<SolanaStepEvent[]> {
  const events: SolanaStepEvent[] = [];
  await assert.rejects(runSolanaOpen({ ...r.base, accountExists: false, emit: (e) => events.push(e) }));
  const ids: OpenStepId[] = ["init", "deposit", "borrow", "grant"];
  let landed: Set<OpenStepId>;
  try {
    landed = await settleOpenProgress(r.conn, progressOf(ids, events));
  } catch {
    return events; // the resume refuses before any prompt (fate unknown): nothing more is signed
  }
  const fresh = { debtUsdcUnits: 0n, collateralZecUnits: r.plan.collateralUnits, liveGrant: null };
  if (positionMoved(expectedAfterLanded(undefined, r.plan, landed), fresh)) return events; // the page refuses to resume
  try {
    await runSolanaOpen({ ...r.base, accountExists: true, existing: fresh, landed, emit: (e) => events.push(e) });
  } catch {
    /* a refusal on the resume is the safe outcome; what counts is what the wallet was handed */
  }
  return events;
}

test("RT-20261128-2: a borrow whose send threw a non-rejection error is handed to the wallet once, never again on 'Continue'", async () => {
  const r = rig(SEND_503);
  await openThenContinue(r);
  assert.equal(r.borrows(), 1, `the wallet was asked to sign ${r.borrows()} borrows of ${r.plan.borrowUsdc} USDC; the first may still land`);
});

test("RT-20261128-2: a send that threw a non-rejection error never tells the owner 'Nothing moved'", async () => {
  const r = rig(SEND_503);
  const events: SolanaStepEvent[] = [];
  await assert.rejects(runSolanaOpen({ ...r.base, accountExists: false, emit: (e) => events.push(e) }));
  const failed = events.filter((e): e is Extract<SolanaStepEvent, { type: "failed" }> => e.type === "failed");
  assert.ok(failed.length > 0, "the step's outcome is said");
  for (const f of failed) assert.doesNotMatch(f.error, /nothing moved/i, `the owner is told "${f.error}" though the borrow may have been broadcast`);
});

test("control: a wallet rejection broadcast nothing, says declined, and may be signed again", async () => {
  const r = rig("User rejected the request.");
  const events = await openThenContinue(r);
  const failed = events.find((e): e is Extract<SolanaStepEvent, { type: "failed" }> => e.type === "failed");
  assert.ok(failed);
  assert.match(failed.error, /declined/i);
  // the rejected borrow never left the wallet; the resume asks for it again (the first was the rejected request)
  assert.ok(r.borrows() >= 1);
});
