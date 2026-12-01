/**
 * RT-20261128-2, the program-side fix (Next up 104, approved 2026-11-29): the Solana `borrow` takes the most debt the
 * owner expects after it, and refuses `DebtAboveExpected` above it. The page's RPC can end the hold on a borrow whose
 * send threw (redteam/RT-20261128-2-bypass @ e9231b6, whose scene and rig this file reuses), and the page may then hand
 * the wallet a second borrow — but each signs a bound the two together exceed, so the second fails on chain.
 * The on-chain refusal itself is proved on localnet (solana/tests/owner-path.spec.ts, the RT-20261128-2 case).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { BORROW_BOUND_SLACK_BPS, BORROW_BOUND_SLACK_FLOOR_UNITS, borrowDebtBound, decideAfterExpiry, planSolanaOpen, type OpenStepId } from "../lib/solana/plan";
import { ixBorrow } from "../lib/solana/instructions";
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

function rig(answeredLastValid: number) {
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
  const plan = planSolanaOpen({ collateralZec: 10, entryHf: 4, view: demoSolanaBorrow() })!;
  const base = { oracles: TODAY_ORACLES, conn, wallet, programId: PROGRAM, account: accountPda(PROGRAM, owner), keeper, plan, nowS: NOW_S };
  const borrowIxs = () => handed.flatMap((tx) => tx.instructions.filter(isBorrow));
  return { conn, base, plan, borrows: () => borrowIxs().length, borrowIxs };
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
  await assert.rejects(runSolanaOpen({ ...r.base, accountExists: false, emit: (e) => events.push(e) }));
  const progress = progressOf(["init", "deposit", "borrow", "grant"], events);
  let landed: Set<OpenStepId>;
  let maybeSent: OpenStepId | null;
  try {
    landed = await settleOpenProgress(r.conn, progress);
    maybeSent = maybeSentStep(progress);
  } catch {
    return; // the resume refuses before any prompt: nothing more is signed
  }
  // the honest position at the pinned slot: init and deposit landed, the borrow not (yet) broadcast
  const fresh = { debtUsdcUnits: 0n, collateralZecUnits: r.plan.collateralUnits, liveGrant: null };
  const decided = decideAfterExpiry(undefined, r.plan, landed, maybeSent, fresh);
  if (decided === null) return;
  try {
    await runSolanaOpen({ ...r.base, accountExists: true, existing: fresh, landed: decided, emit: () => {} });
  } catch {
    /* a refusal on the resume is the safe outcome; what counts is what the wallet was handed */
  }
}

const u64At = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(o, true);

test("RT-20261128-2 (program-side fix): even when the page's RPC ends the hold early, every borrow handed to the wallet signs a debt bound the two together exceed — the duplicate fails on chain", async () => {
  const r = rig(101);
  await openThenContinue(r);
  const ixs = r.borrowIxs();
  assert.ok(ixs.length >= 1);
  for (const ix of ixs) {
    const amount = u64At(ix.data, 8);
    const bound = u64At(ix.data, 16);
    assert.equal(amount, r.plan.borrowUnits);
    assert.equal(bound, borrowDebtBound(0n, r.plan.borrowUnits), "debt read at signing (0) + the borrow + the slack");
    assert.ok(bound >= amount, "the honest borrow lands");
    assert.ok(2n * amount > bound, `two of these borrows (${2n * amount}) exceed what either signed for (${bound}): the program refuses the second (DebtAboveExpected)`);
  }
});

test("borrowDebtBound: the debt read, the borrow, and 0.1 % of the debt with a 1 USDC floor — always strictly under the borrow (the founder's slack, 2026-11-29)", () => {
  assert.equal(borrowDebtBound(0n, 5_000_000n), 5_000_000n + BORROW_BOUND_SLACK_FLOOR_UNITS);
  assert.equal(borrowDebtBound(100_000_000_000n, 500_000_000n), 100_000_000_000n + 500_000_000n + 100_000_000n, "0.1 % of 100,000 USDC, under a 500 USDC borrow");
  assert.equal(borrowDebtBound(100_000_000_000n, 9_150_000n), 100_000_000_000n + 9_150_000n + 9_149_999n, "capped one unit under a 9.15 USDC top-up (the review's scene 2)");
  assert.equal(borrowDebtBound(500_000_000n, 1n), 500_000_000n + 1n, "a 1-unit borrow gets no slack");
  for (const [debt, b] of [[0n, 1_000_000n], [100_000_000_000n, 9_150_000n], [3n, 7n]] as const) {
    assert.ok(debt + 2n * b > borrowDebtBound(debt, b), `two borrows of ${b} exceed the bound on a debt of ${debt}`);
  }
  assert.equal(BORROW_BOUND_SLACK_BPS, 10n);
});

test("ixBorrow encodes the amount and the bound after the discriminator, as the IDL's two u64 args", () => {
  const ix = ixBorrow({ program: PROGRAM, owner: PROGRAM, account: PROGRAM }, 7n, 9n, { farm: null }, TODAY_ORACLES);
  assert.equal(ix.data.length, 24);
  assert.equal(u64At(ix.data, 8), 7n);
  assert.equal(u64At(ix.data, 16), 9n);
  const args = (OILSKIN_SOLANA_IDL.instructions.borrow as unknown as { args: [string, string][] }).args.map((a) => a[0]);
  assert.deepEqual(args, ["amount_usdc", "max_debt_after_usdc"]);
});
