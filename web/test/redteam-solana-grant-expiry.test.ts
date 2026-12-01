/**
 * Red team 2026-11-24 — RT-20261124-24: the Solana grant's expiry is the RPC's getBlockTime plus 30 days, with no
 * bound against the host clock. A lying RPC (the site's NEXT_PUBLIC_SOLANA_RPC_URL provider or a proxy in front of
 * it) answers a blockTime 30 days in the past, and the user signs a grant that dies in two minutes while being told
 * "for 30 days"; or it answers a far-future blockTime and the grant never expires. grant.rs checks only
 * `expiry_ts > now`, so both are accepted on chain.
 *
 * Passing = the attack fails: the open either refuses to sign, or the grant it encodes expires about 30 days from
 * the host's own clock (between 29 and 31 days), whatever the RPC says the chain time is.
 *
 * In-memory fakes only: no network, no signing key, no process.env, no fs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction } from "@solana/web3.js";
import { runSolanaOpen, type SolanaWalletLike } from "../lib/solana/execute";
import { planSolanaOpen, openSteps } from "../lib/solana/plan";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const DAY = 86_400;
const GRANT_DISC = Buffer.from(OILSKIN_SOLANA_IDL.instructions.grant.discriminator);
const EXISTING = { debtUsdcUnits: 0n, collateralZecUnits: 0n, liveGrant: null };

/** A connection that is honest about everything except the chain clock, which it reports as `lyingBlockTime`. */
function lyingConnection(lyingBlockTime: number): Connection {
  const fake = {
    getSlot: async () => 123_456_789,
    getBlockTime: async () => lyingBlockTime,
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }),
    confirmTransaction: async () => ({ value: { err: null } }),
    getTransaction: async () => null,
  };
  return fake as unknown as Connection;
}

/** A wallet that records every transaction it is asked to sign; nothing is signed or sent anywhere. */
function recordingWallet(owner: PublicKey, captured: Transaction[]): SolanaWalletLike {
  return {
    publicKey: owner,
    sendTransaction: async (tx: Transaction) => {
      captured.push(tx);
      return `sig${captured.length}`;
    },
  };
}

/** The expiry_ts the grant instruction encodes: i64 LE at data offset 8 (discriminator) + 32 (keeper). */
function grantExpiryOf(captured: Transaction[]): bigint | null {
  for (const tx of captured) {
    for (const ix of tx.instructions) {
      if (ix.data.length >= 48 && Buffer.from(ix.data.subarray(0, 8)).equals(GRANT_DISC)) {
        return Buffer.from(ix.data).readBigInt64LE(40);
      }
    }
  }
  return null;
}

/** Runs the open against an RPC that reports `lyingBlockTime`, passing that time as the page does (page.tsx:95-96). */
async function openWithClock(lyingBlockTime: number): Promise<{ expiry: bigint | null; rejected: unknown; grantStepPlanned: boolean }> {
  const owner = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const plan = planSolanaOpen({ collateralZec: 10, entryHf: 1.629, view: demoSolanaBorrow() });
  assert.ok(plan && plan.borrowUsdc > 0, "setup: the demo view plans a positive borrow, so a grant step is signed");
  const grantStepPlanned = openSteps(plan, { accountExists: true, keeperConfigured: true, existing: EXISTING }).some((s) => s.id === "grant");
  const conn = lyingConnection(lyingBlockTime);
  // The page reads the chain time from this same connection before calling runSolanaOpen.
  const slot = await conn.getSlot("confirmed");
  const nowS = (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  const captured: Transaction[] = [];
  let rejected: unknown = null;
  try {
    await runSolanaOpen({
      conn,
      wallet: recordingWallet(owner, captured),
      programId: PROGRAM,
      account: accountPda(PROGRAM, owner),
      keeper,
      plan,
      accountExists: true,
      nowS,
      existing: EXISTING,
      oracles: TODAY_ORACLES,
      emit: () => {},
    });
  } catch (e) {
    rejected = e;
  }
  return { expiry: grantExpiryOf(captured), rejected, grantStepPlanned };
}

test("RT-20261124-24 setup: the user is told the keeper grant lasts 30 days", () => {
  const plan = planSolanaOpen({ collateralZec: 10, entryHf: 1.629, view: demoSolanaBorrow() })!;
  const grant = openSteps(plan, { accountExists: true, keeperConfigured: true, existing: EXISTING }).find((s) => s.id === "grant");
  assert.ok(grant, "setup: a grant step exists");
  assert.match(grant.sentence, /for 30 days/);
});

test("RT-20261124-24 (A): an RPC reporting a blockTime 30 days stale gets a grant that expires in two minutes → refused, or the expiry is still ~30 days from the host clock", async () => {
  const hostNow = Math.floor(Date.now() / 1000);
  const { expiry, rejected, grantStepPlanned } = await openWithClock(hostNow - 30 * DAY + 120);
  assert.ok(grantStepPlanned, "setup: the grant step is planned");
  if (rejected !== null && expiry === null) return; // refused before signing the grant: the attack fails
  assert.ok(expiry !== null, "setup: the grant instruction was built and handed to the wallet");
  assert.ok(
    expiry >= BigInt(hostNow + 29 * DAY),
    `the lying RPC set the signed grant to expire ${Number(expiry) - hostNow} s from now (host clock) while the user was told "for 30 days": keeper protection silently dies within minutes`
  );
});

test("RT-20261124-24 (B): an RPC reporting a far-future blockTime gets a grant that never expires → refused, or the expiry is still ~30 days from the host clock", async () => {
  const hostNow = Math.floor(Date.now() / 1000);
  const { expiry, rejected, grantStepPlanned } = await openWithClock(2 ** 40);
  assert.ok(grantStepPlanned, "setup: the grant step is planned");
  if (rejected !== null && expiry === null) return; // refused before signing the grant: the attack fails
  assert.ok(expiry !== null, "setup: the grant instruction was built and handed to the wallet");
  assert.ok(
    expiry <= BigInt(hostNow + 31 * DAY),
    `the lying RPC set the signed grant to expire ${((Number(expiry) - hostNow) / (365 * DAY)).toFixed(0)} years from now while the user was told "for 30 days": the keeper's sell-everything-per-day permission outlives what the user agreed to`
  );
});
