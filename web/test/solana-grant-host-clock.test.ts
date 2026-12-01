/**
 * Next up 51 (RT-20261124-24): the Solana keeper grant's 30 days are counted on this computer's clock, never on the
 * time the Solana connection reports; and when the two differ by 30 days or more, either way, nothing is signed
 * (founder, 2026-11-30: the grant's own length is the only tolerance). Both callers: the open and Resize protection.
 * In-memory fakes only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction } from "@solana/web3.js";
import { runSolanaGrantOnly, runSolanaOpen, type SolanaWalletLike } from "../lib/solana/execute";
import { planSolanaOpen } from "../lib/solana/plan";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { bannedWordsIn } from "../lib/copy";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const DAY = 86_400;
const GRANT_DISC = Buffer.from(OILSKIN_SOLANA_IDL.instructions.grant.discriminator);
const EXISTING = { debtUsdcUnits: 0n, collateralZecUnits: 0n, liveGrant: null };
const host = () => Math.floor(Date.now() / 1000);

const conn = {
  getSlot: async () => 1,
  getBlockTime: async () => null,
  getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }),
  confirmTransaction: async () => ({ value: { err: null } }),
  getTransaction: async () => null,
} as unknown as Connection;

function wallet(owner: PublicKey, captured: Transaction[]): SolanaWalletLike {
  return { publicKey: owner, sendTransaction: async (tx: Transaction) => (captured.push(tx), `sig${captured.length}`) };
}
function expiryOf(captured: Transaction[]): number | null {
  for (const tx of captured) for (const ix of tx.instructions) {
    if (ix.data.length >= 48 && Buffer.from(ix.data.subarray(0, 8)).equals(GRANT_DISC)) return Number(Buffer.from(ix.data).readBigInt64LE(40));
  }
  return null;
}

async function open(nowS: number, landed?: Set<"init" | "deposit" | "borrow" | "grant">) {
  const owner = Keypair.generate().publicKey;
  const plan = planSolanaOpen({ collateralZec: 10, entryHf: 1.629, view: demoSolanaBorrow() })!;
  const captured: Transaction[] = [];
  let rejected: Error | null = null;
  try {
    await runSolanaOpen({ conn, wallet: wallet(owner, captured), programId: PROGRAM, account: accountPda(PROGRAM, owner), keeper: Keypair.generate().publicKey, plan, accountExists: true, nowS, existing: EXISTING, oracles: TODAY_ORACLES, landed, emit: () => {} });
  } catch (e) {
    rejected = e as Error;
  }
  return { captured, expiry: expiryOf(captured), rejected };
}
async function resize(nowS: number) {
  const owner = Keypair.generate().publicKey;
  const captured: Transaction[] = [];
  let rejected: Error | null = null;
  try {
    await runSolanaGrantOnly({ conn, wallet: wallet(owner, captured), programId: PROGRAM, account: accountPda(PROGRAM, owner), keeper: Keypair.generate().publicKey, existing: { debtUsdcUnits: 1_000_000n, collateralZecUnits: 100_000_000n, liveGrant: null }, nowS, emit: () => {} });
  } catch (e) {
    rejected = e as Error;
  }
  return { captured, expiry: expiryOf(captured), rejected };
}
const near30d = (expiry: number | null) => expiry !== null && Math.abs(expiry - (host() + 30 * DAY)) <= 120;

test("control: an honest chain time signs a grant ending 30 days from now on this computer's clock", async () => {
  const r = await open(host());
  assert.equal(r.rejected, null);
  assert.ok(near30d(r.expiry), `expiry ${r.expiry}`);
});

test("an open whose connection reports a stale time still signs 30 days from this computer's clock", async () => {
  const r = await open(host() - 30 * DAY + 600);
  assert.equal(r.rejected, null);
  assert.ok(near30d(r.expiry), `expiry ${r.expiry ? r.expiry - host() : null} s from now`);
});

test("an open whose connection reports a far-future time is refused before any wallet prompt", async () => {
  const r = await open(2 ** 40);
  assert.equal(r.rejected?.name, "SolanaGrantClockError");
  assert.equal(r.captured.length, 0, "nothing was put in front of the wallet: no deposit, no borrow, no grant");
});

test("a resumed open (deposit and borrow landed) signs its grant on this computer's clock", async () => {
  const r = await open(host() - 30 * DAY + 600, new Set(["deposit", "borrow"]));
  assert.equal(r.rejected, null);
  assert.equal(r.captured.length, 1, "only the grant is left");
  assert.ok(near30d(r.expiry));
});

test("Resize protection: a stale time signs 30 days from this computer's clock; a far-future one is refused with nothing sent", async () => {
  const stale = await resize(host() - 30 * DAY + 600);
  assert.equal(stale.rejected, null);
  assert.ok(near30d(stale.expiry));
  const far = await resize(2 ** 40);
  assert.equal(far.rejected?.name, "SolanaGrantClockError");
  assert.equal(far.captured.length, 0);
});

test("the boundary: 30 days apart or more, either way, refuses; just inside signs", async () => {
  for (const nowS of [host() + 30 * DAY + 60, host() - 30 * DAY - 60]) {
    const r = await open(nowS);
    assert.equal(r.rejected?.name, "SolanaGrantClockError", `chain ${nowS - host()} s from this computer`);
    assert.equal(r.captured.length, 0);
  }
  for (const nowS of [host() + 30 * DAY - 600, host() - 30 * DAY + 600]) {
    const r = await open(nowS);
    assert.equal(r.rejected, null, `chain ${nowS - host()} s from this computer`);
    assert.ok(near30d(r.expiry));
  }
});

test("the refusal names both causes, says nothing was signed, and uses no banned word", async () => {
  const r = await open(2 ** 40);
  assert.match(r.rejected!.message, /computer's (date and time|clock)/);
  assert.match(r.rejected!.message, /Solana connection/);
  assert.match(r.rejected!.message, /Nothing was signed/);
  assert.match(r.rejected!.message, /cannot tell when the keeper's permission would really end/);
  assert.deepEqual(bannedWordsIn(r.rejected!.message), []);
});


test("review: the clocks are compared once, before the first prompt — time spent signing the deposit and borrow never refuses the grant", async () => {
  const realNow = Date.now;
  const start = realNow();
  let shift = 0;
  Date.now = () => start + shift;
  try {
    const owner = Keypair.generate().publicKey;
    const plan = planSolanaOpen({ collateralZec: 10, entryHf: 1.629, view: demoSolanaBorrow() })!;
    const captured: Transaction[] = [];
    const slow: SolanaWalletLike = { publicKey: owner, sendTransaction: async (tx: Transaction) => { captured.push(tx); shift += 30_000; return `sig${captured.length}`; } };
    const chainNow = Math.floor(start / 1000) - 30 * DAY + 5; // 5 s inside the window when the open starts
    await runSolanaOpen({ conn, wallet: slow, programId: PROGRAM, account: accountPda(PROGRAM, owner), keeper: Keypair.generate().publicKey, plan, accountExists: true, nowS: chainNow, existing: EXISTING, oracles: TODAY_ORACLES, emit: () => {} });
    const expiry = expiryOf(captured);
    assert.ok(expiry !== null, "the grant was signed after the slow deposit and borrow");
    assert.ok(Math.abs(expiry - (Math.floor((start + shift) / 1000) + 30 * DAY)) <= 60, "30 days from the grant's own prompt, on this computer's clock");
  } finally {
    Date.now = realNow;
  }
});
