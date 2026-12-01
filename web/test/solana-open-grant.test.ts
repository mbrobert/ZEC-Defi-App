/**
 * RT-20261124-21 (High): the Solana open's grant, sized from the position after the open and never guessed. A grant
 * REPLACES the keeper's budgets (`grant.rs`, init_if_needed), so a returning account's open must know the position
 * it already has; without that read it refuses before any wallet prompt (the red team's own exploit test is
 * `redteam-solana-returning-grant.test.ts`). No network: a fake connection and wallet capture the transactions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { planSolanaOpen, SolanaGrantUnsizedError } from "../lib/solana/plan";
import { runSolanaOpen } from "../lib/solana/execute";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const NOW_S = Math.floor(Date.now() / 1000); // this computer's clock: a chain time 30 days or more from it refuses the grant (Next up 51)

function isGrantIx(ix: TransactionInstruction): boolean {
  const d = OILSKIN_SOLANA_IDL.instructions.grant.discriminator as readonly number[];
  return ix.programId.equals(PROGRAM) && ix.data.length >= 8 && d.every((b, i) => ix.data[i] === b);
}

/** repay_usdc_per_period / sell_zec_per_period: disc(8) + keeper(32) + expiry i64(8) + period u64(8), then the two u64s. */
function grantBudgets(ix: TransactionInstruction): { repay: bigint; sell: bigint } {
  const dv = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  return { repay: dv.getBigUint64(56, true), sell: dv.getBigUint64(64, true) };
}

function rig() {
  const owner = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const sent: Transaction[] = [];
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }),
    confirmTransaction: async () => ({ value: { err: null } }),
  } as unknown as Connection;
  const wallet = { publicKey: owner, sendTransaction: async (tx: Transaction) => (sent.push(tx), `sig${sent.length}`) };
  return { keeper, sent, conn, wallet, account: accountPda(PROGRAM, owner) };
}

const plan = () => planSolanaOpen({ collateralZec: 1, entryHf: 1.629, view: demoSolanaBorrow() })!;

test("an existing account whose position was not read: the open refuses by name before ANY wallet prompt", async () => {
  const r = rig();
  await assert.rejects(
    runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan: plan(), accountExists: true, nowS: NOW_S, emit: () => {} }),
    (e: unknown) => e instanceof SolanaGrantUnsizedError && /could not read your current position/.test(e.message)
  );
  assert.equal(r.sent.length, 0, "nothing was sent: no deposit, no borrow, no grant");
});

test("an existing account with its position read: the grant covers the whole loan and collateral after the open", async () => {
  const r = rig();
  const p = plan();
  const existing = { debtUsdcUnits: 10_000n * 10n ** 6n, collateralZecUnits: 100n * 10n ** 8n };
  await runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan: p, accountExists: true, nowS: NOW_S, emit: () => {}, existing });
  const grants = r.sent.flatMap((tx) => tx.instructions.filter(isGrantIx)).map(grantBudgets);
  assert.equal(grants.length, 1);
  assert.equal(grants[0]!.repay, existing.debtUsdcUnits + p.borrowUnits);
  assert.equal(grants[0]!.sell, existing.collateralZecUnits + p.collateralUnits);
});

test("no keeper configured, or a deposit-only top-up: no grant is signed, so nothing needs the position read", async () => {
  const r = rig();
  await runSolanaOpen({ oracles: TODAY_ORACLES, conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: null, plan: plan(), accountExists: true, nowS: NOW_S, emit: () => {} });
  assert.equal(r.sent.flatMap((tx) => tx.instructions.filter(isGrantIx)).length, 0);
  const r2 = rig();
  const depositOnly = planSolanaOpen({ collateralZec: 1, entryHf: Number.POSITIVE_INFINITY, view: demoSolanaBorrow() })!;
  await runSolanaOpen({ oracles: TODAY_ORACLES, conn: r2.conn, wallet: r2.wallet, programId: PROGRAM, account: r2.account, keeper: r2.keeper, plan: depositOnly, accountExists: true, nowS: NOW_S, emit: () => {} });
  assert.equal(r2.sent.length, 1, "the deposit alone; the live grant stays as it is");
});
