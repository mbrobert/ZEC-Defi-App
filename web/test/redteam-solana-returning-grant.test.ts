/**
 * Red team 2026-11-24, RT-20261124-21 (hunt3 WEB-8; WEB-1b and READS-3 are the same bug): a returning Solana user's
 * open through /solana/new re-signs the keeper grant sized to the NEW increment only. grant.rs is init_if_needed on
 * the one (account, keeper) PDA and overwrites both per-period budgets, so the keeper's protection of the whole
 * existing loan shrinks to the top-up's size (AUDIT-2026-11-22 FS-4, fixed on Base only).
 *
 * Passing = the attack fails: a top-up on an account that already carries debt either signs no shrinking grant or
 * signs one that covers the position after the open (existing debt + new borrow, existing collateral + new deposit),
 * or refuses before any wallet prompt. No network: a fake connection and a fake wallet capture the transactions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Connection, type Transaction, type TransactionInstruction } from "@solana/web3.js";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { accountPda } from "../lib/solana/addresses";
import { OILSKIN_SOLANA_IDL } from "../lib/solana/idl.generated";
import { grantParamsFor, planSolanaOpen } from "../lib/solana/plan";
import { runSolanaOpen } from "../lib/solana/execute";
import type { SolanaPosition } from "../lib/solana/reads";
import { TODAY_ORACLES } from "./solanaOraclesFixture";

const PROGRAM = new PublicKey("11111111111111111111111111111112");
const NOW_S = Math.floor(Date.now() / 1000); // this computer's clock: a chain time 30 days or more from it refuses the grant (Next up 51)

/** The byte offset of each GrantParams field in the grant instruction's data: disc(8) + keeper(32) + borsh fields in IDL order. */
function grantFieldOffsets(): Record<string, number> {
  const size: Record<string, number> = { i64: 8, u64: 8, u16: 2, u8: 1 };
  const out: Record<string, number> = {};
  let o = 8 + 32;
  for (const [name, ty] of OILSKIN_SOLANA_IDL.types.GrantParams as unknown as [string, string][]) {
    out[name] = o;
    const n = size[ty];
    if (n === undefined) throw new Error(`unexpected GrantParams type ${ty}`);
    o += n;
  }
  return out;
}

function decodeGrantIx(ix: TransactionInstruction): { repay: bigint; sell: bigint } {
  const off = grantFieldOffsets();
  const dv = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  return { repay: dv.getBigUint64(off.repay_usdc_per_period!, true), sell: dv.getBigUint64(off.sell_zec_per_period!, true) };
}

function isGrantIx(ix: TransactionInstruction): boolean {
  const d = OILSKIN_SOLANA_IDL.instructions.grant.discriminator as readonly number[];
  return ix.programId.equals(PROGRAM) && ix.data.length >= 8 && d.every((b, i) => ix.data[i] === b);
}

function rig() {
  const owner = Keypair.generate().publicKey;
  const keeper = Keypair.generate().publicKey;
  const sent: Transaction[] = [];
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }),
    confirmTransaction: async () => ({ value: { err: null } }),
  } as unknown as Connection;
  const wallet = {
    publicKey: owner,
    sendTransaction: async (tx: Transaction) => {
      sent.push(tx);
      return `sig${sent.length}`;
    },
  };
  return { owner, keeper, sent, conn, wallet, account: accountPda(PROGRAM, owner) };
}

const tok = (amount: bigint) => ({ amount, delegate: null, delegatedAmount: 0n });

/** The position /solana/new already reads (useSolanaPosition): 100 ZEC deposited, 10,000 USDC owed, a live grant sized for it. */
function existingPosition(owner: PublicKey, account: PublicKey, keeper: PublicKey): SolanaPosition {
  const collateral = 100n * 10n ** 8n;
  const debt = 10_000n * 10n ** 6n;
  return {
    owner,
    account,
    exists: true,
    user: null,
    obligation: {} as never,
    collateralZecUnits: collateral,
    debtUsdcUnits: debt,
    debtUsdcAccruedUnits: debt,
    accountZec: tok(0n),
    accountUsdc: tok(0n),
    walletZec: tok(5n * 10n ** 8n),
    walletUsdc: tok(0n),
    grant: {
      account,
      keeper,
      version: 1,
      epoch: 0n,
      expiryTs: BigInt(NOW_S + 20 * 86_400),
      periodSecs: 86_400n,
      periodStartTs: BigInt(NOW_S - 3_600),
      repayUsdcPerPeriod: debt,
      repayUsdcSpent: 0n,
      sellZecPerPeriod: collateral,
      sellZecSpent: 0n,
      maxSellSlippageBps: 200,
      allowedRungs: 0b1111,
    },
    readSlot: 1,
  };
}

test("RT-20261124-21: a returning user's 1 ZEC top-up must not shrink the keeper grant protecting a 10,000 USDC / 100 ZEC loan", async () => {
  const r = rig();
  const plan = planSolanaOpen({ collateralZec: 1, entryHf: 1.629, view: demoSolanaBorrow() });
  assert.ok(plan && plan.borrowUnits > 0n, "precondition: the top-up borrows");
  const position = existingPosition(r.owner, r.account, r.keeper);

  let threw: unknown = null;
  try {
    // `position` / `existing` are what the wizard already holds; today's OpenRun has no slot for them and ignores them.
    await runSolanaOpen({
      oracles: TODAY_ORACLES, // RT-20261127-2 call shape: the reserves' oracles, read at signing
      conn: r.conn,
      wallet: r.wallet,
      programId: PROGRAM,
      account: r.account,
      keeper: r.keeper,
      plan,
      accountExists: true,
      nowS: NOW_S,
      emit: () => {},
      position,
      existing: { debtUsdcUnits: position.debtUsdcAccruedUnits, collateralZecUnits: position.collateralZecUnits },
    } as Parameters<typeof runSolanaOpen>[0] & { position: SolanaPosition; existing: unknown });
  } catch (e) {
    threw = e;
  }

  const grants = r.sent.flatMap((tx) => tx.instructions.filter(isGrantIx));
  if (threw !== null) {
    // Refusing is a safe outcome only if no shrinking grant was signed before the refusal.
    for (const g of grants.map(decodeGrantIx)) {
      assert.ok(g.repay >= position.debtUsdcAccruedUnits + plan.borrowUnits, `a shrinking grant (repay ${g.repay}) was signed before the refusal`);
    }
    return;
  }
  // Signing no grant at all keeps the live, whole-loan grant in place: also safe.
  for (const g of grants.map(decodeGrantIx)) {
    const needRepay = position.debtUsdcAccruedUnits + plan.borrowUnits;
    const needSell = position.collateralZecUnits + plan.collateralUnits;
    assert.ok(
      g.repay >= needRepay,
      `the defect overwrote the keeper's repay budget on a ${needRepay}-unit loan with ${g.repay} units/day (the top-up's borrow only, ${plan.borrowUnits}): the keeper can no longer pull the whole loan back above its rungs and Kamino liquidates it`
    );
    assert.ok(
      g.sell >= needSell,
      `the defect overwrote the keeper's sell budget on ${needSell} ZEC units of collateral with ${g.sell} units/day (the top-up's deposit only, ${plan.collateralUnits})`
    );
  }
});

test("control: a fresh account's open still signs the grant sized to this position (stays valid after the fix)", async () => {
  const r = rig();
  const plan = planSolanaOpen({ collateralZec: 1, entryHf: 1.629, view: demoSolanaBorrow() })!;
  await runSolanaOpen({ conn: r.conn, wallet: r.wallet, programId: PROGRAM, account: r.account, keeper: r.keeper, plan, accountExists: false, nowS: NOW_S, emit: () => {}, oracles: TODAY_ORACLES });
  const grants = r.sent.flatMap((tx) => tx.instructions.filter(isGrantIx)).map(decodeGrantIx);
  assert.equal(grants.length, 1, "one grant on a fresh open");
  const want = grantParamsFor(plan, NOW_S);
  assert.equal(grants[0]!.repay, want.repayUsdcPerPeriod);
  assert.equal(grants[0]!.sell, want.sellZecPerPeriod);
});
