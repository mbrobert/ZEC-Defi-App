/**
 * RT-20261129-3, review of 99e0b47: `solanaRunSaidWhy` counted ANY non-setup line as "said", so on a Close that
 * starts with a top-up, the top-up's own signing/submitted/done lines hid a later forgiven farm-setup failure and an
 * oracle read that throws — the variant the row names ("a top-up before it may already have moved USDC"). The rule
 * now looks at the step in progress: the run said why only when its LAST line is a failure (a step's or a setup's).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction } from "@solana/web3.js";
import { accountPda, obligationPda, PK } from "../lib/solana/addresses";
import { farmUserStatePda } from "../lib/solana/farms";
import { RESERVE_LEN, type SolanaPosition } from "../lib/solana/reads";
import { runSolanaClose, solanaRunSaidWhy, type SolanaStepEvent } from "../lib/solana/execute";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
function reserve(cf: PublicKey | null, df: PublicKey | null): Uint8Array {
  const b = new Uint8Array(RESERVE_LEN);
  if (cf) b.set(cf.toBytes(), 64);
  if (df) b.set(df.toBytes(), 96);
  return b;
}
const isInit = (tx: Transaction) => tx.instructions.some((ix) => ix.programId.equals(PK.klend));

test("RT-20261129-3: a top-up landed, then a forgiven farm-setup failure and an oracle read that throws -> the reason is shown", async () => {
  const owner = Keypair.generate().publicKey;
  const account = accountPda(PROGRAM, owner);
  const obligation = obligationPda(account);
  const df = Keypair.generate().publicKey;
  const m = new Map<string, { owner: PublicKey; data: Uint8Array } | null>([
    [PK.zecReserve.toBase58(), { owner: PK.klend, data: reserve(null, null) }],
    [PK.usdcReserve.toBase58(), { owner: PK.klend, data: reserve(null, df) }],
  ]);
  const failing = new Set<string>();
  let n = 0;
  let reads = 0;
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => {
      if (++reads === 5) throw new Error("429 Too Many Requests");
      return keys.map((k) => m.get(k.toBase58()) ?? null);
    },
    getAccountInfo: async (k: PublicKey) => m.get(k.toBase58()) ?? null,
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 77 }),
    confirmTransaction: async ({ signature }: { signature: string }) => ({ value: { err: failing.has(signature) ? { InstructionError: [1, { Custom: 0 }] } : null } }),
    getTransaction: async () => null,
  } as unknown as Connection;
  const wallet = {
    publicKey: owner,
    sendTransaction: async (tx: Transaction) => {
      const sig = `sig${++n}`;
      if (isInit(tx)) {
        m.set(farmUserStatePda(df, obligation).toBase58(), { owner: PK.farms, data: new Uint8Array(8) });
        failing.add(sig);
      }
      return sig;
    },
  };
  const usdc = 10_000_000n;
  const ta = (amount: bigint) => ({ amount }) as unknown as SolanaPosition["accountZec"];
  // The account holds no USDC, so the close starts with a top-up from the wallet.
  const position = { owner, account, exists: true, obligation: {} as SolanaPosition["obligation"], collateralZecUnits: 100_000_000n, debtUsdcUnits: usdc, debtUsdcAccruedUnits: usdc, accountZec: ta(0n), accountUsdc: ta(0n) } as unknown as SolanaPosition;
  const events: SolanaStepEvent[] = [];
  let problem: string | null = null;
  let thrown: unknown = null;
  try {
    await runSolanaClose({ conn, wallet, programId: PROGRAM, position, emit: (e) => events.push(e) });
  } catch (e) {
    thrown = e;
    if (!solanaRunSaidWhy(events)) problem = e instanceof Error ? e.message : String(e);
  }
  assert.ok(thrown, "the close stopped before its own prompt");
  assert.ok(events.some((e) => !e.setup && e.step === 0 && e.type === "done"), "the top-up landed first");
  assert.ok(events.some((e) => e.setup === "farms" && e.type === "failed"), "the farm setup failed, then was forgiven");
  assert.notEqual(problem, null, "the reason the close stopped is shown");
});

test("RT-20261129-3: what counts as said — only a failure on the last line", () => {
  const f = { type: "failed", step: 1, error: "x", errorName: null } as const;
  const topup: SolanaStepEvent[] = [{ type: "signing", step: 0 }, { type: "submitted", step: 0, signature: "a" }, { type: "done", step: 0, signature: "a" }];
  assert.equal(solanaRunSaidWhy(topup), false, "an earlier step landed, then a read threw before the next prompt");
  assert.equal(solanaRunSaidWhy([...topup, { type: "signing", step: 1, setup: "farms" }, { ...f, setup: "farms" }, { type: "done", step: 1, signature: "", setup: "farms" }]), false, "the reviewer's sequence");
  assert.equal(solanaRunSaidWhy([...topup, { type: "signing", step: 1 }, f]), true, "the step in progress failed on its own line");
  assert.equal(solanaRunSaidWhy([...topup, { ...f, setup: "farms" }]), true, "a setup failure left last");
  assert.equal(solanaRunSaidWhy([{ type: "signing", step: 0 }, { type: "submitted", step: 0, signature: "a" }]), false, "a step submitted, then a throw with no failed line");
});
