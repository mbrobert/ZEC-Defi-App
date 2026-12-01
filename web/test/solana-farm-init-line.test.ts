/**
 * Next up 29 (Low, review of 6ae2a76): a missing Kamino farm user state is created by klend's permissionless init,
 * in its own transaction, before the step that needs it (the open's borrow, the close). That transaction used to be
 * reported under the next step's number: its wallet prompt read as the borrow's, and its failure was written on the
 * borrow as a refusal, even when the init may have gone out, or lost a race the re-read then forgave. Now every event
 * of the init carries `setup: "farms"` and goes on its own line under that step, and the sign state keeps it apart
 * from the steps, so it can never enter a resume's progress. A fake connection and wallet, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction } from "@solana/web3.js";
import { accountPda, obligationPda, PK } from "../lib/solana/addresses";
import { farmUserStatePda, readObligationFarms } from "../lib/solana/farms";
import { RESERVE_LEN, type SolanaPosition } from "../lib/solana/reads";
import { runSolanaClose, runSolanaOpen, type SolanaStepEvent } from "../lib/solana/execute";
import { SOLANA_FARM_SETUP, SOLANA_SEND_UNCERTAIN } from "../lib/solana/copy";
import { applySignEvent, EMPTY_SIGN, progressOf, signSentAny, type SignState } from "../lib/solana/signState";
import { planSolanaOpen, type OpenStep } from "../lib/solana/plan";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const COMPUTE = new PublicKey("ComputeBudget111111111111111111111111111111");
type Info = { owner: PublicKey; data: Uint8Array } | null;

function reserve(collateralFarm: PublicKey | null, debtFarm: PublicKey | null): Uint8Array {
  const b = new Uint8Array(RESERVE_LEN);
  if (collateralFarm) b.set(collateralFarm.toBytes(), 64);
  if (debtFarm) b.set(debtFarm.toBytes(), 96);
  return b;
}
const isInit = (tx: Transaction) => tx.instructions.some((ix) => ix.programId.equals(PK.klend));

/**
 * A chain with a debt farm (and optionally a collateral farm) whose user states do not exist yet. `initFails`:
 * "chain" — the init lands with an error (someone else created the state first, and the state then exists);
 * "send" — the wallet's send throws in a way that may have sent it, and the state stays missing.
 */
function scene(o: { initFails?: "chain" | "send"; collateralFarm?: boolean } = {}) {
  const owner = Keypair.generate().publicKey;
  const account = accountPda(PROGRAM, owner);
  const obligation = obligationPda(account);
  const cf = o.collateralFarm ? Keypair.generate().publicKey : null;
  const df = Keypair.generate().publicKey;
  const m = new Map<string, Info>([
    [PK.zecReserve.toBase58(), { owner: PK.klend, data: reserve(cf, null) }],
    [PK.usdcReserve.toBase58(), { owner: PK.klend, data: reserve(null, df) }],
  ]);
  const created = () => {
    m.set(farmUserStatePda(df, obligation).toBase58(), { owner: PK.farms, data: new Uint8Array(8) });
    if (cf) m.set(farmUserStatePda(cf, obligation).toBase58(), { owner: PK.farms, data: new Uint8Array(8) });
  };
  const sent: Transaction[] = [];
  const failing = new Set<string>();
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => m.get(k.toBase58()) ?? null),
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 77 }),
    confirmTransaction: async ({ signature }: { signature: string }) => ({ value: { err: failing.has(signature) ? { InstructionError: [1, { Custom: 0 }] } : null } }),
    getTransaction: async () => null,
  } as unknown as Connection;
  const wallet = {
    publicKey: owner,
    sendTransaction: async (tx: Transaction) => {
      if (isInit(tx) && o.initFails === "send") throw new Error("504 Gateway Timeout");
      sent.push(tx);
      const sig = `sig${sent.length}`;
      if (isInit(tx) && o.initFails === "chain") {
        created(); // lost the race: another payer's init landed first, and ours fails on chain
        failing.add(sig);
      }
      return sig;
    },
  };
  return { owner, account, obligation, conn, wallet, sent, m };
}

const plan = () => planSolanaOpen({ collateralZec: 1, entryHf: 1.55, view: demoSolanaBorrow() })!;

async function open(s: ReturnType<typeof scene>, events: SolanaStepEvent[]) {
  const farms = await readObligationFarms(s.conn, s.obligation); // as /solana/new reads them at signing
  return runSolanaOpen({ conn: s.conn, wallet: s.wallet, programId: PROGRAM, account: s.account, keeper: null, plan: plan(), accountExists: true, nowS: Math.floor(Date.now() / 1000), emit: (e) => events.push(e), farms, oracles: TODAY_ORACLES });
}

test("the borrow's debt-farm init reports on its own line: every event of it is tagged, its signature included, and the borrow's own events start with the borrow's prompt", async () => {
  const s = scene();
  const events: SolanaStepEvent[] = [];
  await open(s, events);
  const bodies = s.sent.map((tx) => tx.instructions.filter((ix) => !ix.programId.equals(COMPUTE)));
  assert.equal(bodies.length, 3, "deposit, the init, the borrow");
  const setup = events.filter((e) => e.setup === "farms");
  assert.deepEqual(setup.map((e) => [e.type, e.step]), [["signing", 1], ["submitted", 1], ["done", 1]], "the init's prompt, send and landing, under the borrow's number");
  assert.equal((setup[2] as { signature: string }).signature, "sig2", "its own signature, on its own line");
  const borrow = events.filter((e) => e.step === 1 && !e.setup);
  assert.deepEqual(borrow.map((e) => e.type), ["signing", "submitted", "done"], "the borrow's line shows only the borrow");
  assert.equal((borrow[2] as { signature: string }).signature, "sig3");
});

test("an init that lost a race is said as already set up, never as a declined borrow; the borrow then goes out", async () => {
  const s = scene({ initFails: "chain" });
  const events: SolanaStepEvent[] = [];
  await open(s, events);
  const setup = events.filter((e) => e.setup === "farms");
  assert.deepEqual(setup.map((e) => e.type), ["signing", "submitted", "failed", "done"]);
  assert.deepEqual(setup.at(-1), { type: "done", step: 1, signature: "", setup: "farms" }, "forgiven: the state exists, nothing left to sign");
  const borrow = events.filter((e) => e.step === 1 && !e.setup);
  assert.equal(borrow.filter((e) => e.type === "failed").length, 0, "no refusal written on the borrow");
  assert.deepEqual(borrow.map((e) => e.type), ["signing", "submitted", "done"]);
  assert.equal(s.sent.length, 3);
});

test("an init whose send may have gone out, with the state still missing: its height is on its own line, the borrow carries nothing, and the open stops", async () => {
  const s = scene({ initFails: "send" });
  const events: SolanaStepEvent[] = [];
  await assert.rejects(open(s, events), /may|reach|sent|went/i);
  const setup = events.filter((e) => e.setup === "farms");
  const failed = setup.find((e) => e.type === "failed") as Extract<SolanaStepEvent, { type: "failed" }> | undefined;
  assert.ok(failed, "the init's failure is on its own line");
  assert.equal(failed.lastValidBlockHeight, 77, "the height until which it may still land");
  assert.notEqual(failed.refused, true, "a send that may have gone out is not called a refusal");
  assert.equal(failed.error, SOLANA_FARM_SETUP.uncertain, "said in the setup's own words: trying again cannot do it twice");
  assert.notEqual(failed.error, SOLANA_SEND_UNCERTAIN);
  assert.deepEqual(events.filter((e) => e.step === 1 && !e.setup), [], "the borrow was never prompted, so its line has no state");
  assert.equal(s.sent.length, 1, "only the deposit went out");
});

test("the close's farm inits report on their own line too", async () => {
  const s = scene({ initFails: "send", collateralFarm: true });
  const events: SolanaStepEvent[] = [];
  const usdc = 10_000_000n;
  const ta = (amount: bigint) => ({ amount }) as unknown as SolanaPosition["accountZec"];
  const position = {
    owner: s.owner,
    account: s.account,
    exists: true,
    obligation: {} as SolanaPosition["obligation"],
    collateralZecUnits: 100_000_000n,
    debtUsdcUnits: usdc,
    debtUsdcAccruedUnits: usdc,
    accountZec: ta(0n),
    accountUsdc: ta(usdc * 2n), // enough to repay: no top-up step, so the close is step 0
  } as unknown as SolanaPosition;
  await assert.rejects(runSolanaClose({ conn: s.conn, wallet: s.wallet, programId: PROGRAM, position, emit: (e) => events.push(e) }));
  assert.ok(events.length > 0);
  assert.ok(events.every((e) => e.setup === "farms" && e.step === 0), "every event so far is the init's, on the close's line");
  assert.equal(s.sent.length, 0);
});

// ---- the sign state: a setup line never reaches the steps, so a resume can neither skip nor freeze a step for it ----

const STEPS: OpenStep[] = [
  { id: "deposit", title: "d", sentence: "d" },
  { id: "borrow", title: "b", sentence: "b" },
  { id: "grant", title: "g", sentence: "g" },
];

test("setup events change only the setup line: never the steps, the resume's progress or whether anything was sent", () => {
  let s: SignState = applySignEvent(EMPTY_SIGN, { type: "done", step: 0, signature: "dep" });
  const before = s;
  for (const e of [
    { type: "signing", step: 1, setup: "farms" },
    { type: "submitted", step: 1, signature: "init", lastValidBlockHeight: 9, setup: "farms" },
    { type: "done", step: 1, signature: "init", setup: "farms" },
    { type: "failed", step: 1, error: "x", errorName: null, lastValidBlockHeight: 9, setup: "farms" },
  ] as SolanaStepEvent[]) {
    s = applySignEvent(s, e);
    assert.deepEqual(s.states, before.states, `${e.type} on the setup line leaves the steps alone`);
  }
  assert.deepEqual(progressOf(s, STEPS), { deposit: { state: "done", signature: "dep" } }, "the borrow is not in the progress: the next attempt signs it");
  assert.equal(s.setup[1]!.state, "failed");
  assert.equal(s.setup[1]!.signature, "init", "the line keeps the signature it was sent with");
  // the same events untagged still drive the step exactly as before
  const plain = applySignEvent(applySignEvent(EMPTY_SIGN, { type: "submitted", step: 1, signature: "bor", lastValidBlockHeight: 9 }), { type: "failed", step: 1, error: "x", errorName: null });
  assert.deepEqual(progressOf(plain, STEPS), { borrow: { state: "submitted", signature: "bor", lastValidBlockHeight: 9 } });
  assert.equal(signSentAny(plain), true);
  assert.equal(signSentAny(applySignEvent(EMPTY_SIGN, { type: "done", step: 1, signature: "init", setup: "farms" })), false, "a landed init alone is not a sent step");
  const refused = applySignEvent(EMPTY_SIGN, { type: "failed", step: 1, error: "no", errorName: null, refused: true });
  assert.deepEqual(progressOf(refused, STEPS), {}, "a wallet refusal is left out, as before");
});

test("a forgiven init keeps the transaction the owner signed on its line, and says it was set up by another", () => {
  let s = applySignEvent(EMPTY_SIGN, { type: "submitted", step: 1, signature: "lost", lastValidBlockHeight: 9, setup: "farms" });
  s = applySignEvent(s, { type: "failed", step: 1, error: "refused on chain", errorName: null, setup: "farms" });
  s = applySignEvent(s, { type: "done", step: 1, signature: "", setup: "farms" });
  assert.deepEqual(s.setup[1], { state: "done", signature: "lost", already: true });
  assert.deepEqual(applySignEvent(EMPTY_SIGN, { type: "done", step: 1, signature: "", setup: "farms" }).setup[1], { state: "done", already: true });
  assert.deepEqual(s.states, {});
  assert.match(SOLANA_FARM_SETUP.already, /another transaction/);
});
