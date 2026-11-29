/**
 * Red team 2026-11-21 — the Solana side: the W-A sign gate, what the yield service can and cannot set, and
 * whether any instruction can be pointed at an address the page did not derive. Passing = the attack fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { canSignWithMarketSource, canSignWithView } from "../lib/solana/sign-gate";
import { demoSolanaBorrow, normalizeSolanaBorrow } from "../lib/solana/yield";
import { accountPda, ata, PK } from "../lib/solana/addresses";
import { encodeGrantParams, ixBorrow, ixTransferOut, u64le } from "../lib/solana/instructions";
import { TODAY_ORACLES } from "./solanaOraclesFixture";
import { grantParamsFor, planSolanaOpen } from "../lib/solana/plan";
import { crossingSteps, planLoop, type LoopPlan } from "../lib/solana/loop";
import * as loop from "../lib/solana/loop";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const owner = Keypair.generate().publicKey;
const attacker = Keypair.generate().publicKey;

test("attack (W-A): the service's JSON says source 'live' while the page fell back to the snapshot → the source is the caller's, not the payload's", () => {
  const v = normalizeSolanaBorrow({ source: "live", stale: false, configured: true }, "demo");
  assert.equal(v.source, "demo");
  assert.equal(canSignWithView(v, "live", Date.now()), false);
});

test("attack (W-A): a payload that omits `stale`, or sends it as a string, to pass as fresh → stale unless exactly false", () => {
  assert.equal(normalizeSolanaBorrow({}, "live").stale, true);
  assert.equal(normalizeSolanaBorrow({ stale: "false" }, "live").stale, true);
  assert.equal(normalizeSolanaBorrow({ stale: 0 }, "live").stale, true);
  assert.equal(canSignWithView(normalizeSolanaBorrow({ stale: "false" }, "live"), "live", Date.now()), false);
});

test("attack (W-A): the Base page signs a loan sized from the bundled snapshot while live → refused", () => {
  assert.equal(canSignWithMarketSource("snapshot", "live"), false);
  assert.equal(canSignWithMarketSource("live", "live"), true);
});

test("attack: a service marks a refused borrow allowed → `allowed` needs both the flag and an empty refusal list", () => {
  assert.equal(normalizeSolanaBorrow({ allowed: true, refusals: ["oracle_stale"] }, "live").allowed, false);
});

test("attack: a service sends a negative ZEC price to make the borrow negative or wrap a u64 → no borrow can be encoded", () => {
  const base = demoSolanaBorrow();
  const plan = planSolanaOpen({ collateralZec: 1, entryHf: 1.55, view: { ...base, zecPriceUsd: -100 } });
  assert.ok(plan === null || plan.borrowUsdc <= 0, "a negative price gives no positive borrow");
  assert.throws(() => u64le(-1n), RangeError);
  assert.throws(() => u64le(2n ** 64n), RangeError);
});

test("attack: the user's Solana account is taken from an RPC or service answer → it is a PDA derived here from the owner, and differs for anyone else", () => {
  assert.ok(accountPda(PROGRAM, owner).equals(accountPda(PROGRAM, owner)));
  assert.ok(!accountPda(PROGRAM, owner).equals(accountPda(PROGRAM, attacker)));
});

test("attack: transfer_out is pointed at the attacker's token account → the destination is always the signer's own ATA", () => {
  const account = accountPda(PROGRAM, owner);
  const ix = ixTransferOut({ program: PROGRAM, owner, account }, PK.usdcMint, 5n);
  assert.ok(ix.keys[0]!.pubkey.equals(owner) && ix.keys[0]!.isSigner);
  assert.ok(ix.keys[4]!.pubkey.equals(ata(owner, PK.usdcMint)));
  assert.ok(!ix.keys.some((k) => k.pubkey.equals(ata(attacker, PK.usdcMint))));
});

test("attack: a borrow instruction that lands the USDC outside the user's Account → the only USDC account in it is the Account's own", () => {
  const account = accountPda(PROGRAM, owner);
  const ix = ixBorrow({ program: PROGRAM, owner, account }, 1n, 1n, { farm: null }, TODAY_ORACLES); // RT-20261124-27: the debt farm slot (none)
  assert.ok(ix.keys.some((k) => k.pubkey.equals(ata(account, PK.usdcMint)) && k.isWritable));
  assert.ok(!ix.keys.some((k) => k.pubkey.equals(ata(owner, PK.usdcMint))));
});

test("attack: the owner turns 'keeper may sell' off but the grant still carries a sell budget → zero", () => {
  const plan = planSolanaOpen({ collateralZec: 10, entryHf: 1.55, view: demoSolanaBorrow() })!;
  assert.ok(plan);
  const g = grantParamsFor(plan, 1_700_000_000, { keeperMaySell: false });
  assert.equal(g.sellZecPerPeriod, 0n);
  assert.equal(g.repayUsdcPerPeriod, plan.borrowUnits, "repay budget is this position's debt, not more");
});

test("attack: a grant with rungs outside the 4-bit mask or a slippage past u16 → refused at encode", () => {
  const p = { expiryTs: 1n, periodSecs: 1n, repayUsdcPerPeriod: 1n, sellZecPerPeriod: 0n, maxSellSlippageBps: 200, allowedRungs: 0b1111 };
  assert.throws(() => encodeGrantParams({ ...p, allowedRungs: 256 }), RangeError);
  assert.throws(() => encodeGrantParams({ ...p, maxSellSlippageBps: 70_000 }), RangeError);
});

test("attack: get the browser to sign a CCTP burn with a Base recipient it was handed → this build builds no burn; the crossing is listed, not signed", () => {
  const exported = Object.keys(loop);
  assert.ok(!exported.some((k) => /burn|deposit_for_burn|setBaseAccount|ix/i.test(k) && k !== "crossingSteps"), exported.join(","));
  const lp = { kind: "base", cell: { pool: { token0: "WETH", token1: "USDC" } }, crossUsdc: 1, reserveUsdc: 1 } as unknown as LoopPlan;
  for (const s of crossingSteps(lp)) assert.deepEqual(Object.keys(s).sort(), ["id", "sentence", "title"]);
  assert.equal(typeof planLoop, "function");
});
