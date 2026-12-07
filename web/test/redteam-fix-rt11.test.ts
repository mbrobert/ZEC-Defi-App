/**
 * RT-20261203-11 (Low) — the Solana Close said "Move your ZEC to your wallet: confirmed." while every ZEC was still in
 * the program account.
 *
 * `accountBalance` returned 0 on ANY error (a 429, a node a slot behind the close) and `runSolanaClose` read 0 as
 * "nothing to move": it emitted `done` with no signature and signed no transaction. The card also never showed the
 * account's own ZEC (`accountZec`).
 *
 * What this proves: an unreadable balance is not zero — the transfer step is prompted with the plan's amount and is
 * never reported confirmed without a transaction; a zero the plan says cannot be right (a stale node) is treated the
 * same way; a token account the chain proves does not exist stays a no-op; and the position card shows the account's
 * ZEC.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, type Connection, type Transaction } from "@solana/web3.js";
import { accountPda, ata, PK } from "../lib/solana/addresses";
import { runSolanaClose, type SolanaStepEvent } from "../lib/solana/execute";
import type { SolanaPosition } from "../lib/solana/reads";

const PROGRAM = new PublicKey("11111111111111111111111111111112");

function makePosition(over: { owner: PublicKey; account: PublicKey; zec: bigint; usdc: bigint; collateral: bigint }) {
  const ta = (amount: bigint) => ({ amount }) as unknown as SolanaPosition["accountZec"];
  return {
    owner: over.owner,
    account: over.account,
    exists: true,
    obligation: null,
    collateralZecUnits: over.collateral,
    debtUsdcUnits: 0n,
    debtUsdcAccruedUnits: 0n,
    accountZec: ta(over.zec),
    accountUsdc: ta(over.usdc),
  } as unknown as SolanaPosition;
}

/** Decode every `transfer_out` the run signed, by the mint in its account list and its u64 amount. */
function transfersOf(txs: Transaction[]): { mint: string; amount: bigint }[] {
  const out: { mint: string; amount: bigint }[] = [];
  for (const tx of txs) {
    for (const ix of tx.instructions) {
      if (!ix.programId.equals(PROGRAM) || ix.data.length !== 16) continue;
      const dv = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
      out.push({ mint: ix.keys[2]!.pubkey.toBase58(), amount: dv.getBigUint64(8, true) });
    }
  }
  return out;
}

function fakeChain(i: { owner: PublicKey; account: PublicKey; balance: (mint: PublicKey) => bigint | Error }) {
  const txs: Transaction[] = [];
  let n = 0;
  const conn = {
    async getTokenAccountBalance(a: PublicKey) {
      const mint = a.equals(ata(i.account, PK.zecMint)) ? PK.zecMint : a.equals(ata(i.account, PK.usdcMint)) ? PK.usdcMint : null;
      if (!mint) throw new Error(`unexpected token account ${a.toBase58()}`);
      const b = i.balance(mint);
      if (b instanceof Error) throw b;
      return { value: { amount: b.toString() } };
    },
    async getLatestBlockhash() {
      return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 99 };
    },
    async confirmTransaction() {
      return { value: { err: null } };
    },
    async getTransaction() {
      return null;
    },
  } as unknown as Connection;
  const wallet = {
    publicKey: i.owner,
    async sendTransaction(tx: Transaction) {
      txs.push(tx);
      return `sig${++n}`;
    },
  };
  return { conn, wallet, txs };
}

test("RT-20261203-11: an unreadable balance prompts the move and never reports confirmed with no transaction", async () => {
  const owner = Keypair.generate().publicKey;
  const account = accountPda(PROGRAM, owner);
  const position = makePosition({ owner, account, zec: 100_000_000n, usdc: 1_000_000n, collateral: 200_000_000n });
  const c = fakeChain({ owner, account, balance: () => new Error("429 Too Many Requests") });
  const events: SolanaStepEvent[] = [];
  await runSolanaClose({ conn: c.conn, wallet: c.wallet, programId: PROGRAM, position, emit: (e) => events.push(e) });

  // The plan says the account holds 3 ZEC (1 idle + 2 withdrawn) and 1 USDC: the move is signed for both.
  const t = transfersOf(c.txs);
  assert.deepEqual(t.find((x) => x.mint === PK.zecMint.toBase58()), { mint: PK.zecMint.toBase58(), amount: 300_000_000n });
  assert.deepEqual(t.find((x) => x.mint === PK.usdcMint.toBase58()), { mint: PK.usdcMint.toBase58(), amount: 1_000_000n });
  // Every `done` line is a real transaction, never the empty signature the bug showed as "confirmed".
  assert.ok(!events.some((e) => e.type === "done" && e.signature === ""), JSON.stringify(events));
  assert.ok(events.some((e) => e.type === "done" && e.signature !== ""), "the moves landed");
});

test("RT-20261203-11: a zero the plan says cannot be right (a node behind the close) prompts the move too", async () => {
  const owner = Keypair.generate().publicKey;
  const account = accountPda(PROGRAM, owner);
  const position = makePosition({ owner, account, zec: 100_000_000n, usdc: 0n, collateral: 200_000_000n });
  const c = fakeChain({ owner, account, balance: () => 0n });
  const events: SolanaStepEvent[] = [];
  await runSolanaClose({ conn: c.conn, wallet: c.wallet, programId: PROGRAM, position, emit: (e) => events.push(e) });
  const zec = transfersOf(c.txs).find((x) => x.mint === PK.zecMint.toBase58());
  assert.deepEqual(zec, { mint: PK.zecMint.toBase58(), amount: 300_000_000n });
  assert.ok(!events.some((e) => e.type === "done" && e.step === 0 && e.signature === ""), JSON.stringify(events));
});

test("RT-20261203-11 control: a token account the chain proves does not exist is a real no-op", async () => {
  const owner = Keypair.generate().publicKey;
  const account = accountPda(PROGRAM, owner);
  const position = makePosition({ owner, account, zec: 0n, usdc: 0n, collateral: 0n });
  const missing = Object.assign(new Error("Invalid param: could not find account"), { code: -32602 });
  const c = fakeChain({ owner, account, balance: () => missing });
  const events: SolanaStepEvent[] = [];
  await runSolanaClose({ conn: c.conn, wallet: c.wallet, programId: PROGRAM, position, emit: (e) => events.push(e) });
  assert.deepEqual(transfersOf(c.txs), [], "nothing to sign");
  assert.ok(events.some((e) => e.type === "done" && e.signature === ""), JSON.stringify(events));
});

test("RT-20261203-11: the card shows the account's own ZEC, not only its collateral", () => {
  const src = readFileSync(new URL("../components/solana/SolanaPositionCard.tsx", import.meta.url), "utf8");
  assert.match(src, /p\.accountZec\.amount/, "the account's ZEC balance is read");
  assert.match(src, /ZEC in the account/, "and shown in the card");
});
