/**
 * Red team 2026-11-29 — RT-20261129-3 (Low, 924dfc0): on the Solana dashboard's Close, a farm-setup failure that is
 * then forgiven ("already set up") is counted as "said", so a later error before the close's prompt (an oracle read that
 * throws) is swallowed by act(): the close silently never happens and no reason is shown. This copies the page's
 * predicate (web/app/solana/page.tsx) verbatim — the fix should lift it into web/lib so this reads the real code.
 * Passing = the attack fails: the reason the close stopped is shown.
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

test("dashboard: a forgiven setup failure then a read error before the close's prompt -> the reason is shown", async () => {
  const owner = Keypair.generate().publicKey;
  const account = accountPda(PROGRAM, owner);
  const obligation = obligationPda(account);
  const df = Keypair.generate().publicKey;
  const m = new Map<string, { owner: PublicKey; data: Uint8Array } | null>([
    [PK.zecReserve.toBase58(), { owner: PK.klend, data: reserve(null, null) }],
    [PK.usdcReserve.toBase58(), { owner: PK.klend, data: reserve(null, df) }],
  ]);
  const failing = new Set<string>();
  let n = 0; let reads = 0;
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => { if (++reads === 5) throw new Error("429 Too Many Requests"); return keys.map((k) => m.get(k.toBase58()) ?? null); },
    getAccountInfo: async (k: PublicKey) => m.get(k.toBase58()) ?? null,
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 77 }),
    confirmTransaction: async ({ signature }: { signature: string }) => ({ value: { err: failing.has(signature) ? { InstructionError: [1, { Custom: 0 }] } : null } }),
    getTransaction: async () => null,
  } as unknown as Connection;
  const wallet = {
    publicKey: owner,
    sendTransaction: async (tx: Transaction) => {
      const sig = `sig${++n}`;
      if (isInit(tx)) { m.set(farmUserStatePda(df, obligation).toBase58(), { owner: PK.farms, data: new Uint8Array(8) }); failing.add(sig); }
      return sig;
    },
  };
  const usdc = 10_000_000n;
  const ta = (amount: bigint) => ({ amount }) as unknown as SolanaPosition["accountZec"];
  const position = { owner, account, exists: true, obligation: {} as SolanaPosition["obligation"], collateralZecUnits: 100_000_000n, debtUsdcUnits: usdc, debtUsdcAccruedUnits: usdc, accountZec: ta(0n), accountUsdc: ta(usdc * 2n) } as unknown as SolanaPosition;
  // the dashboard's act()/emit: the predicate is lifted into web/lib (solanaRunSaidWhy), so this reads the real code
  const events: SolanaStepEvent[] = [];
  const emit = (e: SolanaStepEvent) => { events.push(e); };
  let problem: string | null = null;
  let thrown: unknown = null;
  try { await runSolanaClose({ conn, wallet, programId: PROGRAM, position, emit }); } catch (e) { thrown = e; if (!solanaRunSaidWhy(events)) problem = e instanceof Error ? e.message : String(e); }
  console.log("events:", events.map((e) => `${e.setup ?? "step"}:${e.type}`).join(", "));
  console.log("thrown:", thrown instanceof Error ? thrown.message : thrown);
  assert.ok(thrown, "the close stopped before its own prompt");
  assert.ok(!events.some((e) => !e.setup), "no event of the close itself");
  assert.notEqual(problem, null, "the reason the close stopped is shown");
});

test("RT-20261129-3 fix: what counts as said — a step's own line, or a setup failure still last; never a forgiven one", () => {
  const f = { type: "failed", step: 0, error: "x", errorName: null } as const;
  assert.equal(solanaRunSaidWhy([]), false, "nothing on screen");
  assert.equal(solanaRunSaidWhy([{ type: "signing", step: 0, setup: "farms" }, { type: "done", step: 0, signature: "s", setup: "farms" }]), false, "a landed setup says nothing");
  assert.equal(solanaRunSaidWhy([{ ...f, setup: "farms" }]), true, "a setup failure left last is the reason");
  assert.equal(solanaRunSaidWhy([{ ...f, setup: "farms" }, { type: "done", step: 0, signature: "", setup: "farms" }]), false, "a forgiven setup failure is not the reason");
  assert.equal(solanaRunSaidWhy([{ type: "signing", step: 0 }, f]), true, "the step's own failure");
});
