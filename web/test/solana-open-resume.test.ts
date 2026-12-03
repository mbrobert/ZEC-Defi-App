/**
 * Next up 18 (fresh-eyes review of c5e44f5, Medium): a failed Solana open's retry replayed steps that landed. "Try
 * again" re-ran init → deposit → borrow → grant from the top, so a grant rejected after the deposit and borrow
 * deposited and borrowed a second time. The resume now skips every step that landed — decided by each step's own
 * signature status, never by the position (collateral and debt are cumulative) — and sizes the grant from the whole
 * position as it stands. A grant-only action re-sizes the keeper's permission on its own. No network: a fake
 * connection and wallet capture the transactions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectedAfterLanded, grantStep, NOTHING_ADDED, planSolanaOpen, positionMoved, protectionShort, resumeBorrowProblem, SolanaGrantUnsizedError } from "../lib/solana/plan";
import type { SolanaStepEvent } from "../lib/solana/execute";
import { BANNED_WORDS } from "../lib/copy";
import { runSolanaGrantOnly, runSolanaOpen, settleOpenProgress, SolanaStepPendingError, type OpenProgress } from "../lib/solana/execute";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const NOW_S = Math.floor(Date.now() / 1000); // this computer's clock: a chain time 30 days or more from it refuses the grant (Next up 51)

function ixIs(name: keyof typeof OILSKIN_SOLANA_IDL.instructions) {
  return (ix: TransactionInstruction): boolean => {
    const d = OILSKIN_SOLANA_IDL.instructions[name].discriminator as readonly number[];
    return ix.programId.equals(PROGRAM) && ix.data.length >= 8 && d.every((b, i) => ix.data[i] === b);
  };
}
const isGrant = ixIs("grant");
const isDeposit = ixIs("deposit");
const isBorrow = ixIs("borrow");
const isInit = ixIs("init_account");

function grantBudgets(ix: TransactionInstruction): { repay: bigint; sell: bigint } {
  const dv = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  return { repay: dv.getBigUint64(56, true), sell: dv.getBigUint64(64, true) };
}

type Status = { err: unknown; confirmationStatus?: "processed" | "confirmed" | "finalized" } | null;
function rig(o: { statuses?: Record<string, Status>; blockHeight?: number; statusesThrow?: boolean; blockhashThrowsOnCall?: number } = {}) {
  let blockhashCalls = 0;
  const owner = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const sent: Transaction[] = [];
  const conn = {
    getLatestBlockhash: async () => {
      if (++blockhashCalls === o.blockhashThrowsOnCall) throw new Error("429 Too Many Requests");
      return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 };
    },
    confirmTransaction: async () => ({ value: { err: null } }),
    getSignatureStatuses: async (sigs: string[]) => {
      if (o.statusesThrow) throw new Error("429 Too Many Requests");
      return { context: { slot: 4_242 }, value: sigs.map((s) => o.statuses?.[s] ?? null) }; // the same slot getEpochInfo answers (RT-20261128-16)
    },
    getBlockHeight: async () => o.blockHeight ?? 100,
    getEpochInfo: async () => ({ blockHeight: o.blockHeight ?? 100, absoluteSlot: 4_242, epoch: 1, slotIndex: 0, slotsInEpoch: 432_000 }),
  } as unknown as Connection;
  const wallet = { publicKey: owner, sendTransaction: async (tx: Transaction) => (sent.push(tx), `sig${sent.length}`) };
  const all = () => sent.flatMap((tx) => tx.instructions);
  return { keeper, sent, all, conn, wallet, account: accountPda(PROGRAM, owner) };
}

const plan = () => planSolanaOpen({ collateralZec: 1, entryHf: 1.629, view: demoSolanaBorrow() })!;

test("the grant was rejected after the deposit and borrow landed: the resume signs ONLY the grant, sized from the whole position as it now stands", async () => {
  const r = rig();
  const p = plan();
  // the fresh read already includes what landed
  const fresh = { debtUsdcUnits: 10_000n * 10n ** 6n + p.borrowUnits, collateralZecUnits: 100n * 10n ** 8n + p.collateralUnits };
  await runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan: p, accountExists: true, nowS: NOW_S, emit: () => {}, existing: fresh, landed: new Set(["deposit", "borrow"]) });
  assert.equal(r.all().filter(isDeposit).length, 0, "no second deposit");
  assert.equal(r.all().filter(isBorrow).length, 0, "no second borrow");
  const grants = r.all().filter(isGrant).map(grantBudgets);
  assert.equal(grants.length, 1);
  assert.equal(grants[0]!.repay, fresh.debtUsdcUnits, "the whole loan, not the loan plus this open again");
  assert.equal(grants[0]!.sell, fresh.collateralZecUnits);
});

test("a fresh account whose init, deposit and borrow landed: the resume sends no init, no deposit, no borrow — only the grant", async () => {
  const r = rig();
  const p = plan();
  const fresh = { debtUsdcUnits: p.borrowUnits, collateralZecUnits: p.collateralUnits };
  await runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan: p, accountExists: true, nowS: NOW_S, emit: () => {}, existing: fresh, landed: new Set(["init", "deposit", "borrow"]) });
  assert.equal(r.all().filter(isInit).length, 0);
  assert.equal(r.all().filter(isDeposit).length, 0);
  assert.equal(r.all().filter(isBorrow).length, 0);
  assert.deepEqual(r.all().filter(isGrant).map(grantBudgets), [{ repay: p.borrowUnits, sell: p.collateralUnits }]);
});

test("only the deposit landed: the resume borrows the planned amount and the grant covers the position after it", async () => {
  const r = rig();
  const p = plan();
  const fresh = { debtUsdcUnits: 0n, collateralZecUnits: p.collateralUnits };
  await runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan: p, accountExists: true, nowS: NOW_S, emit: () => {}, existing: fresh, landed: new Set(["init", "deposit"]) });
  assert.equal(r.all().filter(isDeposit).length, 0);
  assert.equal(r.all().filter(isBorrow).length, 1);
  assert.deepEqual(r.all().filter(isGrant).map(grantBudgets), [{ repay: p.borrowUnits, sell: p.collateralUnits }]);
});

test("a step whose fate is unknown is decided by its signature status: confirmed is landed, an error is not, not-found-yet refuses, not-found-after-expiry is not", async () => {
  const done: OpenProgress = { init: { state: "done", signature: "a" }, deposit: { state: "submitted", signature: "d", lastValidBlockHeight: 50 } };
  assert.deepEqual([...(await settleOpenProgress(rig({ statuses: { d: { err: null, confirmationStatus: "confirmed" } } }).conn, done))].sort(), ["deposit", "init"]);
  assert.deepEqual([...(await settleOpenProgress(rig({ statuses: { d: { err: { InstructionError: [1, "Custom"] }, confirmationStatus: "confirmed" } } }).conn, done))], ["init"]);
  // processed only: not yet final enough to call landed, and still able to land — refuse
  await assert.rejects(settleOpenProgress(rig({ statuses: { d: { err: null, confirmationStatus: "processed" } }, blockHeight: 10 }).conn, done), SolanaStepPendingError);
  // not found, blockhash still valid (height 10 ≤ 50): it may still land — refuse, nothing decided
  await assert.rejects(settleOpenProgress(rig({ blockHeight: 10 }).conn, done), (e: unknown) => e instanceof SolanaStepPendingError && /still on its way/.test((e as Error).message) && /Nothing was signed/.test((e as Error).message));
  // not found, blockhash expired (height 51 > 50): it can never land
  assert.deepEqual([...(await settleOpenProgress(rig({ blockHeight: 51 }).conn, done))], ["init"]);
  // processed but already failed on chain: not landed, whatever its confirmation level
  assert.deepEqual([...(await settleOpenProgress(rig({ statuses: { d: { err: { InstructionError: [1, "Custom"] }, confirmationStatus: "processed" } }, blockHeight: 10 }).conn, done))], ["init"]);
  // the status read fails: fail closed
  await assert.rejects(settleOpenProgress(rig({ statusesThrow: true }).conn, done), SolanaStepPendingError);
  // RT-20261128-2: a `failed` step with no signature is a send that threw — it may have gone out. A wallet refusal is
  // left out of the progress (nothing sent), and a program refusal carries its signature, so a bare `failed` step is
  // never "not landed, no read": with no height it holds for good, with one it holds until the height passes.
  await assert.rejects(settleOpenProgress(rig({ statusesThrow: true }).conn, { deposit: { state: "failed" } }), SolanaStepPendingError);
  await assert.rejects(settleOpenProgress(rig({ blockHeight: 50 }).conn, { deposit: { state: "failed", lastValidBlockHeight: 50 } }), (e: unknown) => e instanceof SolanaStepPendingError && /may still land/.test((e as Error).message));
  assert.deepEqual([...(await settleOpenProgress(rig({ blockHeight: 51 }).conn, { deposit: { state: "failed", lastValidBlockHeight: 50 } }))], [], "past its height it can no longer land: not landed by signature; the fresh-position check decides");
  await assert.rejects(settleOpenProgress(rig({ blockHeight: 51, statusesThrow: true }).conn, { deposit: { state: "failed", lastValidBlockHeight: 50 }, borrow: { state: "submitted", signature: "b", lastValidBlockHeight: 60 } }), SolanaStepPendingError, "a status read that fails still fails closed");
});

test("RT-20261128-2: only a wallet refusal says nothing moved and leaves the step to be signed again; any other send error holds it until it can no longer land", async () => {
  const { isWalletRefusal } = await import("../lib/solana/execute");
  for (const e of [{ code: 4001, message: "x" }, { name: "WalletSignTransactionError", message: "x" }, new Error("User rejected the request."), { error: { code: 4001 }, message: "x" }]) assert.equal(isWalletRefusal(e), true, JSON.stringify(e));
  for (const e of [new Error("failed to send transaction: 503 Service Unavailable"), new Error("Transaction rejected: node timeout"), new Error("Request cancelled by the RPC"), null, "x"]) assert.equal(isWalletRefusal(e), false, String(e));
  const p = plan();
  const owner = Keypair.generate().publicKey;
  for (const [thrown, refused] of [[new Error("User rejected the request."), true], [new Error("timeout of 30000ms exceeded"), false]] as const) {
    const events: SolanaStepEvent[] = [];
    const conn = { getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 77 }) } as unknown as Connection;
    const wallet = { publicKey: owner, sendTransaction: async () => { throw thrown; } };
    // the thrown error says the same: `maybeSentUntilHeight` only on a send that may have gone out (the exit's Send latch tests `in`)
    await assert.rejects(runSolanaOpen({ oracles: TODAY_ORACLES, conn, wallet, programId: PROGRAM, account: accountPda(PROGRAM, owner), keeper: null, plan: p, nowS: NOW_S, accountExists: false, emit: (e) => events.push(e) }), (e: unknown) =>
      refused ? !(e !== null && typeof e === "object" && "maybeSentUntilHeight" in e) : (e as { maybeSentUntilHeight?: number }).maybeSentUntilHeight === 77
    );
    const f = events.find((e): e is Extract<SolanaStepEvent, { type: "failed" }> => e.type === "failed")!;
    if (refused) {
      assert.equal(f.refused, true);
      assert.match(f.error, /declined/);
      assert.equal(f.lastValidBlockHeight, undefined);
    } else {
      assert.equal(f.refused, undefined);
      assert.doesNotMatch(f.error, /nothing moved/i);
      assert.equal(f.lastValidBlockHeight, 77, "the height until which it may still land is kept");
    }
  }
  // after the height: a maybe-sent borrow that DID land shows in the fresh position, and the page's check refuses
  const landed = await settleOpenProgress(rig({ blockHeight: 78 }).conn, { init: { state: "done", signature: "a" }, deposit: { state: "done", signature: "d" }, borrow: { state: "failed", lastValidBlockHeight: 77 } });
  assert.deepEqual([...landed].sort(), ["deposit", "init"]);
  const moved = { debtUsdcUnits: p.borrowUnits, collateralZecUnits: p.collateralUnits, liveGrant: null };
  assert.equal(positionMoved(expectedAfterLanded(undefined, p, landed), moved), true, "the borrow landed although its send threw: the resume refuses");
  assert.equal(positionMoved(expectedAfterLanded(undefined, p, landed), { ...moved, debtUsdcUnits: 0n }), false, "it never landed: the resume continues from the borrow");
});

test("RT-20261128-2 review: a send error's message can be the RPC's, so a WalletSendTransactionError is a refusal only by its code", async () => {
  const { isWalletRefusal } = await import("../lib/solana/execute");
  assert.equal(isWalletRefusal({ name: "WalletSendTransactionError", message: "User rejected the request." }), false, "an RPC that relays and answers 'User rejected' is not believed");
  assert.equal(isWalletRefusal({ name: "WalletSendTransactionError", message: "User rejected the request.", error: { code: 4001 } }), true);
});

test("RT-20261128-2 review: after its expiry a step whose send threw counts as not landed only when the position shows nothing of it; anything else refuses, and nothing is ever guessed landed", async () => {
  const { decideAfterExpiry } = await import("../lib/solana/plan");
  const { maybeSentStep } = await import("../lib/solana/execute");
  const p = plan();
  const base = { debtUsdcUnits: 1_000_000n * 10n ** 6n, collateralZecUnits: 10n * 10n ** 8n, liveGrant: null };
  const small = { collateralUnits: 0n, borrowUnits: 500n * 10n ** 6n }; // 0.05 % of the debt: inside positionMoved's 0.1 %
  const sorted = (x: Set<string> | null) => (x === null ? null : [...x].sort());
  // nothing of it shows: continue from it
  assert.deepEqual(sorted(decideAfterExpiry(base, small, new Set(), "borrow", base)), []);
  // a small borrow that landed is not hidden by the accrual tolerance: refuse (never "not landed", which signs it again)
  assert.equal(decideAfterExpiry(base, small, new Set(), "borrow", { ...base, debtUsdcUnits: base.debtUsdcUnits + small.borrowUnits }), null);
  // interest alone reaching half the borrow also refuses — it is never read as the borrow having landed
  assert.equal(decideAfterExpiry(base, small, new Set(), "borrow", { ...base, debtUsdcUnits: base.debtUsdcUnits + small.borrowUnits / 2n }), null);
  // a landed init or deposit is refused, not guessed landed
  assert.equal(decideAfterExpiry(undefined, p, new Set(), "init", { debtUsdcUnits: 0n, collateralZecUnits: 0n, liveGrant: null }), null);
  assert.deepEqual(sorted(decideAfterExpiry(undefined, p, new Set(), "init", undefined)), []);
  assert.equal(decideAfterExpiry(undefined, p, new Set(["init"]), "deposit", { debtUsdcUnits: 0n, collateralZecUnits: p.collateralUnits, liveGrant: null }), null);
  // no such step: the plain check
  assert.deepEqual(sorted(decideAfterExpiry(base, small, new Set(), null, base)), []);
  assert.equal(decideAfterExpiry(base, small, new Set(), null, { ...base, collateralZecUnits: 1n }), null);
  // at most one step may have gone out
  assert.equal(maybeSentStep({ init: { state: "done", signature: "a" }, deposit: { state: "failed", lastValidBlockHeight: 5 } }), "deposit");
  assert.throws(() => maybeSentStep({ deposit: { state: "failed", lastValidBlockHeight: 5 }, borrow: { state: "failed", lastValidBlockHeight: 6 } }), SolanaStepPendingError);
  // the wizard reads the deciding position no earlier than the slot the expiry was seen at, decides with this, says so
  const page = readFileSync(join(__dirname, "../app/solana/new/page.tsx"), "utf8");
  assert.match(page, /const fresh = await readSolanaPosition\(connection, programId, s\.publicKey, .*\{ minContextSlot: settled\.atSlot \}\);/);
  assert.match(page, /decideAfterExpiry\(b\.existing, b\.plan, landed, maybeSent, freshExisting\)/);
  assert.match(page, /if \(maybeSent !== null\) throw new Error\("A step whose sending reported an error may have gone through/);
  assert.deepEqual((await settleOpenProgress(rig({ blockHeight: 9 }).conn, { deposit: { state: "failed", lastValidBlockHeight: 8 } })).atSlot, 4_242);
});

test("the grant-only action signs one grant sized from the whole position, and refuses with nothing sent when the position was not read", async () => {
  const r = rig();
  const existing = { debtUsdcUnits: 2_500n * 10n ** 6n, collateralZecUnits: 7n * 10n ** 8n, liveGrant: { repaySpentUnits: 100n * 10n ** 6n, sellSpentUnits: 0n, sellZecPerPeriod: 7n * 10n ** 8n } };
  await runSolanaGrantOnly({ conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, existing, nowS: NOW_S, emit: () => {} });
  assert.equal(r.sent.length, 1);
  assert.equal(r.all().filter((ix) => ix.programId.equals(PROGRAM)).length, 1, "one program instruction: the grant");
  assert.deepEqual(r.all().filter(isGrant).map(grantBudgets), [{ repay: existing.debtUsdcUnits + 100n * 10n ** 6n, sell: existing.collateralZecUnits }], "the whole position plus what the carried period already spent");
  const r2 = rig();
  await assert.rejects(runSolanaGrantOnly({ conn: r2.conn, wallet: r2.wallet, programId: PROGRAM, account: r2.account, keeper: r2.keeper, existing: undefined, nowS: NOW_S, emit: () => {} }), SolanaGrantUnsizedError);
  assert.equal(r2.sent.length, 0);
  // repay-only choice is honoured
  const r3 = rig();
  await runSolanaGrantOnly({ conn: r3.conn, wallet: r3.wallet, programId: PROGRAM, account: r3.account, keeper: r3.keeper, existing, nowS: NOW_S, grantChoice: { keeperMaySell: false }, emit: () => {} });
  assert.equal(r3.all().filter(isGrant).map(grantBudgets)[0]!.sell, 0n);
});

test("the resume's moved-check expects the review's position plus exactly what landed", () => {
  const p = plan();
  const base = { debtUsdcUnits: 5n, collateralZecUnits: 7n, liveGrant: null };
  assert.equal(expectedAfterLanded(base, p, new Set()), base, "nothing landed: the review's own position");
  assert.deepEqual(expectedAfterLanded(base, p, new Set(["deposit"])), { debtUsdcUnits: 5n, collateralZecUnits: 7n + p.collateralUnits, liveGrant: null });
  assert.deepEqual(expectedAfterLanded(base, p, new Set(["deposit", "borrow"])), { debtUsdcUnits: 5n + p.borrowUnits, collateralZecUnits: 7n + p.collateralUnits, liveGrant: null });
  assert.deepEqual(expectedAfterLanded(undefined, p, new Set(["init"])), { debtUsdcUnits: 0n, collateralZecUnits: 0n, liveGrant: null }, "a fresh account whose init landed: an empty account");
});

test("the dashboard offers to re-size protection only for a real shortfall, not for interest", () => {
  const NOW = 1_700_000_000;
  const user = { grantEpoch: 1n } as never;
  const grant = (repay: bigint, sell: bigint) => ({ version: 1, epoch: 1n, expiryTs: BigInt(NOW + 86_400), periodStartTs: BigInt(NOW - 10), periodSecs: 86_400n, repayUsdcPerPeriod: repay, repayUsdcSpent: 0n, sellZecPerPeriod: sell, sellZecSpent: 0n }) as never;
  const pos = (debt: bigint, coll: bigint, g: unknown) => ({ exists: true, user, grant: g, debtUsdcAccruedUnits: debt, collateralZecUnits: coll }) as never;
  assert.equal(protectionShort(pos(1_000n * 10n ** 6n, 10n ** 8n, null), NOW), true, "a loan with no grant");
  assert.equal(protectionShort(pos(1_005n * 10n ** 6n, 10n ** 8n, grant(1_000n * 10n ** 6n, 10n ** 8n)), NOW), false, "0.5 % of interest is not a shortfall");
  assert.equal(protectionShort(pos(2_000n * 10n ** 6n, 10n ** 8n, grant(1_000n * 10n ** 6n, 10n ** 8n)), NOW), true, "a loan twice the repay budget");
  assert.equal(protectionShort(pos(1_000n * 10n ** 6n, 2n * 10n ** 8n, grant(1_000n * 10n ** 6n, 10n ** 8n)), NOW), true, "collateral beyond the sell budget");
  assert.equal(protectionShort(pos(1_000n * 10n ** 6n, 2n * 10n ** 8n, grant(1_000n * 10n ** 6n, 0n)), NOW), false, "a repay-only grant is the owner's choice, not a shortfall");
  assert.equal(protectionShort(pos(0n, 10n ** 8n, null), NOW), false, "no loan, nothing to protect");
  const revoked = { ...(grant(1n, 1n) as object), epoch: 0n } as never;
  assert.equal(protectionShort(pos(1_000n * 10n ** 6n, 10n ** 8n, revoked), NOW), false, "revoked with revoke-all: the owner's decision");
  const expired = { ...(grant(1_000n * 10n ** 6n, 10n ** 8n) as object), expiryTs: BigInt(NOW - 1) } as never;
  assert.equal(protectionShort(pos(1_000n * 10n ** 6n, 10n ** 8n, expired), NOW), true, "an expired grant is a shortfall");
});

test("the grant-only sentence says the limits for the position as it stands, in plain words", () => {
  const existing = { debtUsdcUnits: 2_500n * 10n ** 6n, collateralZecUnits: 7n * 10n ** 8n, liveGrant: null };
  const t = grantStep(NOTHING_ADDED, { accountExists: true, existing, keeperMaySell: true, now: true }).sentence;
  assert.match(t, /repay up to 2500\.00 USDC/);
  assert.match(t, /sell up to 7 ZEC per day/);
  assert.match(t, /as they stand now/);
  assert.doesNotMatch(t, /after this deposit/);
  for (const w of BANNED_WORDS) assert.ok(!t.toLowerCase().includes(w.toLowerCase()), `banned word: ${w}`);
});

// ---- the fresh-eyes review of this change ----

test("the debt farm's init, sent on the borrow's step, never reports as the borrow: a borrow that then fails leaves no landed-looking record", async () => {
  const r = rig({ blockhashThrowsOnCall: 2 }); // the farm init goes out; the borrow's own blockhash read then fails
  const p = plan();
  const events: SolanaStepEvent[] = [];
  const farms = { zec: { farm: null }, usdc: { farm: Keypair.generate().publicKey, userState: Keypair.generate().publicKey, userExists: false } } as const;
  await assert.rejects(
    runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan: p, accountExists: true, nowS: NOW_S, emit: (e) => events.push(e), existing: { debtUsdcUnits: 0n, collateralZecUnits: p.collateralUnits }, farms, landed: new Set(["deposit"]), shownOrder: ["deposit", "borrow", "grant"] }),
    /429/
  );
  assert.equal(r.sent.length, 1, "only the farm init was sent");
  // Next up 29: the init's events are tagged `setup` and said on their own line under the borrow, never as the borrow
  const onBorrow = events.filter((e) => e.step === 1 && !e.setup);
  assert.ok(events.some((e) => e.step === 1 && e.setup === "farms" && e.type === "signing"), "its prompt is shown on its own line under the borrow");
  assert.deepEqual(onBorrow.filter((e) => e.type === "submitted" || e.type === "done"), [], "no signature of the farm init is ever recorded as the borrow's");
});

test("a step the page did not show is refused before any prompt", async () => {
  const r = rig();
  await assert.rejects(
    runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan: plan(), accountExists: false, nowS: NOW_S, emit: () => {}, shownOrder: ["deposit", "borrow", "grant"] }),
    /did not show you \("init"\)\. Nothing was signed/
  );
  assert.equal(r.sent.length, 0);
});

test("a resumed borrow goes ahead only while today's price still gives at least the reviewed borrow", () => {
  assert.equal(resumeBorrowProblem({ borrowUnits: 100n }, { borrowUnits: 100n }), null);
  assert.equal(resumeBorrowProblem({ borrowUnits: 100n }, { borrowUnits: 120n }), null, "ZEC rose: the reviewed borrow is now at a higher health factor");
  assert.match(resumeBorrowProblem({ borrowUnits: 100n }, { borrowUnits: 99n })!, /price fell .* Nothing more was signed/);
  assert.match(resumeBorrowProblem({ borrowUnits: 100n }, null)!, /cannot read ZEC's price/);
});

test("positionMoved (moved to plan.ts unchanged): the account appearing, collateral, the grant, and debt past 0.1 %", () => {
  const a = { debtUsdcUnits: 1_000_000n, collateralZecUnits: 5n, liveGrant: null };
  assert.equal(positionMoved(a, { ...a }), false);
  assert.equal(positionMoved(undefined, a), true);
  assert.equal(positionMoved(a, { ...a, collateralZecUnits: 6n }), true);
  assert.equal(positionMoved(a, { ...a, debtUsdcUnits: 1_000_900n }), false, "interest");
  assert.equal(positionMoved(a, { ...a, debtUsdcUnits: 1_001_100n }), true);
  assert.equal(positionMoved(a, { ...a, liveGrant: { repaySpentUnits: 0n, sellSpentUnits: 0n, sellZecPerPeriod: 0n } }), true);
});

const OPEN_PAGE = readFileSync(join(__dirname, "..", "app", "solana", "new", "page.tsx"), "utf8");
const DASH_PAGE = readFileSync(join(__dirname, "..", "app", "solana", "page.tsx"), "utf8");
test("the open page keeps the sign progress and the review's baseline across attempts and remounts, and holds a resume to the first attempt's checks", () => {
  assert.match(OPEN_PAGE, /const \[sign, setSign\] = useState<SignState>\(EMPTY_SIGN\)/, "the progress lives in the page");
  assert.match(OPEN_PAGE, /sign=\{sign\} onSign=\{setSign\}/);
  assert.match(OPEN_PAGE, /baseline\.current \?\?= \{ owner: s\.publicKey\.toBase58\(\), existing, plan, steps, keeperMaySell, account \}/, "captured once, never replaced by a re-read");
  assert.match(OPEN_PAGE, /if \(b\.owner !== s\.publicKey\.toBase58\(\)\)/, "another wallet cannot resume this open");
  assert.match(OPEN_PAGE, /if \(left\.length === 0\) return \[\];/, "every step landed: done, nothing signed");
  assert.match(OPEN_PAGE, /if \(left\.includes\("deposit"\) \|\| left\.includes\("borrow"\)\) \{\s*if \(!viewOk\)/, "every attempt that still deposits or borrows needs a fresh view");
  assert.match(OPEN_PAGE, /if \(left\.includes\("borrow"\)\) \{\s*const today = planSolanaOpen\(\{ collateralZec: b\.plan\.collateralZec, entryHf: b\.plan\.entryHf, view: poolView \}\);\s*const p = resumeBorrowProblem\(b\.plan, today\);/, "every attempt that still borrows, resume or retry, at the reviewed health factor");
  assert.match(OPEN_PAGE, /if \(resume && baseline\.current === null\) throw new Error\("Oilskin lost track of this open/, "checked first");
  assert.match(OPEN_PAGE, /step === 5 && \(baseline\.current \|\| plan\) && <SolanaSignStep/, "shown as signed even while the live plan is momentarily gone");
  assert.match(OPEN_PAGE, /\{step < 5 && \(/, "no Back on the sign step");
});
test("a refusal before anything was sent clears the open and returns to the review with the reason, never a dead end", () => {
  assert.match(OPEN_PAGE, /if \(!resume\) \{[^}]*baseline\.current = null;\s*setSign\(EMPTY_SIGN\);\s*setAckReview\(false\);\s*setReviewNote\(msg\);\s*setStep\(4\);\s*throw new SolanaReviewAgainError\(msg\);/);
  assert.match(OPEN_PAGE, /data-testid="sol-review-again"/);
  const SIGN = readFileSync(join(__dirname, "..", "components", "solana", "wizard", "SolanaSignStep.tsx"), "utf8");
  assert.match(SIGN, /e\.name === "SolanaReviewAgainError"/);
});

test("the dashboard signs the size it showed, says a refusal before any prompt, and never turns selling on by itself", () => {
  // RT-20261128-10: the shown side is read at the click's clock too
  assert.match(DASH_PAGE, /if \(positionMoved\(position && position\.exists \? existingFromPosition\(position, t\) : undefined, existingFromPosition\(fresh, t\)\)\) throw/);
  assert.match(DASH_PAGE, /if \(!solanaRunSaidWhy\(said\.current\)\) setProblem\(/); // RT-20261129-3: the lifted predicate
  // RT-20261128-11: the same reading, now one helper both pages use
  assert.match(DASH_PAGE, /const priorNoSell = priorNoSellOf\(position\);/);
  // Next up 18b: the signed choice is keeperMaySellFor's — the earlier "no" in Simple mode, the owner's own choice in
  // Advanced (solana-resize-choice.test.ts pins the rule and that the same value is shown and signed).
  assert.match(DASH_PAGE, /const keeperMaySell = keeperMaySellFor\(\{ productMode, chosen: resizeSellChoice, priorNoSell \}\);/);
  assert.match(DASH_PAGE, /grantChoice: \{ keeperMaySell: signed \}/);
});
