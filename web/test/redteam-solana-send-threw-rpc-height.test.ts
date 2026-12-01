/**
 * Red team 2026-11-29 (second session), RT-20261128-2 bypass of 74acc32: the hold on a borrow whose send threw ends at
 * a `lastValidBlockHeight` that the page's RPC — the finding's own attacker — chose.
 *
 * `sendStep` (web/lib/solana/execute.ts) takes `lastValidBlockHeight` unchecked from `conn.getLatestBlockhash`, and
 * `settleOpenProgress` compares it with `getEpochInfo`'s height from the same connection. The page's RPC answers the
 * borrow's blockhash with a REAL recent blockhash (valid ~150 blocks: here to height 250) but `lastValidBlockHeight`
 * = 101; it keeps the signed borrow and throws on the broadcast (wallet-adapter's signer path:
 * WalletSendTransactionError). One block later every answer is honest: height 102 > 101, so the hold clears; the
 * position read is honest too (the borrow was never broadcast yet), so `decideAfterExpiry` says it did not land and
 * "Continue" hands the wallet a second borrow. The RPC then broadcasts both: the first is still valid to height 250.
 *
 * Passing = the attack fails: the wallet is handed ONE borrow while the first can still land. Control: the same scene
 * with the true height (250) refuses the resume. No network: a fake connection and wallet capture the transactions.
 * Re-issued 2026-11-29 for the program-side fix (Next up 104, agreed with the cursor owner): the page may still hand a
 * second borrow under this RPC, so what is asserted is the bound each handed borrow signs — the chain refuses it when
 * the debt after it exceeds that bound, so the two borrows must together exceed it: bound < debt read + 2 × amount,
 * and bound ≥ debt read + amount (the honest one lands). Scene 2 is the same attack on a top-up of a large loan.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { decideAfterExpiry, openSteps, planSolanaOpen, type OpenStepId, type SolanaExistingPosition } from "../lib/solana/plan";
import { maybeSentStep, runSolanaOpen, settleOpenProgress, type OpenProgress, type SolanaStepEvent } from "../lib/solana/execute";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const NOW_S = Math.floor(Date.now() / 1000); // this computer's clock: a chain time 30 days or more from it refuses the grant (Next up 51)
const TRUE_LAST_VALID = 250; // the real blockhash's last valid height (height at fetch ≈ 100, + 150)
const HEIGHT_AT_RESUME = 102;

const isBorrow = (ix: TransactionInstruction): boolean => {
  const d = OILSKIN_SOLANA_IDL.instructions.borrow.discriminator as readonly number[];
  return ix.programId.equals(PROGRAM) && ix.data.length >= 8 && d.every((b, i) => ix.data[i] === b);
};

function rig(answeredLastValid: number, existing?: SolanaExistingPosition, collateralZec = 10) {
  const owner = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const handed: Transaction[] = [];
  let armed = true;
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: answeredLastValid }),
    confirmTransaction: async () => ({ value: { err: null } }),
    getSignatureStatuses: async (s: string[]) => ({ context: { slot: 500 }, value: s.map(() => null) }),
    // honest from here on: the chain really is at height 102
    getEpochInfo: async () => ({ blockHeight: HEIGHT_AT_RESUME, absoluteSlot: 500, epoch: 1, slotIndex: 0, slotsInEpoch: 432_000 }),
    getBlockHeight: async () => HEIGHT_AT_RESUME,
  } as unknown as Connection;
  const wallet = {
    publicKey: owner,
    sendTransaction: async (tx: Transaction) => {
      handed.push(tx);
      if (armed && tx.instructions.some(isBorrow)) {
        armed = false;
        // the adapter's wrap of the page RPC's sendRawTransaction error, after the RPC kept the signed borrow
        throw Object.assign(new Error("failed to send transaction: 503 Service Unavailable"), { name: "WalletSendTransactionError" });
      }
      return `sig${handed.length}`;
    },
  };
  const plan = planSolanaOpen({ collateralZec, entryHf: 4, view: demoSolanaBorrow() })!;
  const base = { oracles: TODAY_ORACLES, conn, wallet, programId: PROGRAM, account: accountPda(PROGRAM, owner), keeper, plan, nowS: NOW_S };
  const borrowIxs = () => handed.flatMap((tx) => tx.instructions.filter(isBorrow));
  return { conn, base, plan, existing, borrows: () => borrowIxs().length, borrowIxs };
}

/** SolanaSignStep's reducer and `progressOf` as of 74acc32, over the step ids. */
type StepState = { state: string; signature?: string; lastValidBlockHeight?: number; refused?: boolean };
function progressOf(ids: OpenStepId[], events: SolanaStepEvent[]): OpenProgress {
  const states: Record<number, StepState> = {};
  for (const e of events) {
    const x = e as { signature?: string; lastValidBlockHeight?: number; refused?: boolean };
    states[e.step] =
      e.type === "signing" ? { state: "signing" }
      : e.type === "submitted" ? { state: "submitted", signature: e.signature, lastValidBlockHeight: e.lastValidBlockHeight }
      : e.type === "done" ? { state: "done", signature: e.signature }
      : { ...states[e.step], state: "failed", ...(x.signature ? { signature: x.signature } : {}), ...(x.lastValidBlockHeight !== undefined ? { lastValidBlockHeight: x.lastValidBlockHeight } : {}), refused: !!x.refused };
  }
  const p: OpenProgress = {};
  ids.forEach((id, i) => {
    const x = states[i];
    if (!x) return;
    if (x.state === "done") p[id] = { state: "done", signature: x.signature };
    else if (x.state === "submitted") p[id] = { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight };
    else if (x.state === "failed" && x.signature) p[id] = { state: "submitted", signature: x.signature, lastValidBlockHeight: x.lastValidBlockHeight };
    else if (x.state === "failed" && !x.refused) p[id] = { state: "failed", lastValidBlockHeight: x.lastValidBlockHeight };
  });
  return p;
}

/** The page's open, then "Continue" (web/app/solana/new/page.tsx `run`): settle → maybeSent → decideAfterExpiry → resume. */
async function openThenContinue(r: ReturnType<typeof rig>): Promise<void> {
  const events: SolanaStepEvent[] = [];
  const accountExists = r.existing !== undefined;
  await assert.rejects(runSolanaOpen({ ...r.base, accountExists, existing: r.existing, emit: (e) => events.push(e) }));
  const ids = openSteps(r.plan, { accountExists, keeperConfigured: true, existing: r.existing }).map((x) => x.id);
  const progress = progressOf(ids, events);
  let landed: Set<OpenStepId>;
  let maybeSent: OpenStepId | null;
  try {
    landed = await settleOpenProgress(r.conn, progress);
    maybeSent = maybeSentStep(progress);
  } catch {
    return; // the resume refuses before any prompt: nothing more is signed
  }
  // the honest position at the pinned slot: init and deposit landed, the borrow not (yet) broadcast
  const fresh = { debtUsdcUnits: r.existing?.debtUsdcUnits ?? 0n, collateralZecUnits: (r.existing?.collateralZecUnits ?? 0n) + r.plan.collateralUnits, liveGrant: null };
  const decided = decideAfterExpiry(r.existing, r.plan, landed, maybeSent, fresh);
  if (decided === null) return;
  try {
    await runSolanaOpen({ ...r.base, accountExists: true, existing: fresh, landed: decided, emit: () => {} });
  } catch {
    /* a refusal on the resume is the safe outcome; what counts is what the wallet was handed */
  }
}

const u64At = (d: Uint8Array, o: number): bigint | undefined => (d.length >= o + 8 ? new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(o, true) : undefined);

/** Every borrow handed to the wallet signs a bound that one lands under and two together exceed (the chain refuses the second). */
function assertDuplicateRefused(r: ReturnType<typeof rig>, debtRead: bigint) {
  const ixs = r.borrowIxs();
  assert.ok(ixs.length >= 1, "the open borrows");
  for (const ix of ixs) {
    const amount = u64At(ix.data, 8)!;
    const bound = u64At(ix.data, 16);
    assert.ok(bound !== undefined, `the borrow signs no debt bound: a second borrow of ${amount} lands beside the first (${ixs.length} handed to the wallet)`);
    assert.ok(bound >= debtRead + amount, "the honest borrow lands under its own bound");
    assert.ok(bound < debtRead + 2n * amount, `a duplicate fits under the bound: debt read ${debtRead} + 2 × ${amount} = ${debtRead + 2n * amount} ≤ bound ${bound}, so the chain accepts both borrows`);
  }
}

test("RT-20261128-2 bypass (re-issued): with the hold ended early by an RPC-chosen lastValidBlockHeight, every borrow handed to the wallet signs a bound that refuses a duplicate", async () => {
  const r = rig(101);
  await openThenContinue(r);
  assert.ok(HEIGHT_AT_RESUME <= TRUE_LAST_VALID, "the first borrow's real blockhash is still valid");
  assertDuplicateRefused(r, 0n);
});

test("RT-20261128-2 bypass, scene 2 (re-issued): the same attack on a top-up of a 100,000 USDC loan — the duplicate must still be refused", async () => {
  const existing: SolanaExistingPosition = { debtUsdcUnits: 100_000_000_000n, collateralZecUnits: 10_000_000_000_000n, liveGrant: null };
  const r = rig(101, existing, 0.05);
  await openThenContinue(r);
  assertDuplicateRefused(r, existing.debtUsdcUnits);
});

test("control: with the true lastValidBlockHeight the resume is held and one borrow is handed to the wallet", async () => {
  const r = rig(TRUE_LAST_VALID);
  await openThenContinue(r);
  assert.equal(r.borrows(), 1);
});
