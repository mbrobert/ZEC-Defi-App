/**
 * Sends the Solana steps: one transaction per step (together they exceed the packet size), each with a compute
 * budget wide enough for Kamino's refreshes, signed by the connected wallet, confirmed at `confirmed`. Every failure
 * is decoded to the program's error name and said in plain words; nothing is retried on the user's behalf.
 */
import { ComputeBudgetProgram, Transaction, type Connection, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { grantPda, PK } from "./addresses";
import { anchorErrorName, ixBorrow, ixClosePosition, ixCreateAtaIdempotent, ixDeposit, ixGrant, ixInitAccount, ixRevokeAll, ixSplTransfer, ixTransferOut, type AccountKeys } from "./instructions";
import { DEFAULT_GRANT_CHOICE, grantParamsFor, openSteps, SolanaGrantUnsizedError, type SolanaExistingPosition, type SolanaGrantChoice, type SolanaOpenPlan } from "./plan";
import type { SolanaPosition } from "./reads";
import { solanaErrorPlain } from "./copy";

/** The compute budget every Kamino-touching instruction carries on localnet and mainnet alike (the specs' value). */
export const SOLANA_CU_LIMIT = 1_400_000;

export interface SolanaWalletLike {
  publicKey: PublicKey;
  sendTransaction: (tx: Transaction, connection: Connection) => Promise<string>;
}
export type SolanaStepEvent =
  | { type: "signing"; step: number }
  | { type: "submitted"; step: number; signature: string }
  | { type: "done"; step: number; signature: string }
  | { type: "failed"; step: number; error: string; errorName: string | null };
export type SolanaEmit = (e: SolanaStepEvent) => void;

export class SolanaStepError extends Error {
  constructor(
    readonly step: number,
    readonly errorName: string | null,
    message: string
  ) {
    super(message);
    this.name = "SolanaStepError";
  }
}

async function logsOf(e: unknown, conn: Connection): Promise<string[] | null> {
  const any = e as { logs?: string[]; getLogs?: (c: Connection) => Promise<string[]> };
  if (Array.isArray(any?.logs)) return any.logs;
  if (typeof any?.getLogs === "function") {
    try {
      return await any.getLogs(conn);
    } catch {
      return null;
    }
  }
  return null;
}

/** Build, sign, send, confirm one step. */
export async function sendStep(conn: Connection, wallet: SolanaWalletLike, ixs: TransactionInstruction[], step: number, emit: SolanaEmit): Promise<string> {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: SOLANA_CU_LIMIT }), ...ixs);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = wallet.publicKey;
  emit({ type: "signing", step });
  let signature: string;
  try {
    signature = await wallet.sendTransaction(tx, conn);
  } catch (e) {
    const name = anchorErrorName(await logsOf(e, conn));
    const msg = e instanceof Error && /reject|cancel|denied/i.test(e.message) ? "You declined the transaction in your wallet. Nothing moved." : solanaErrorPlain(name);
    emit({ type: "failed", step, error: msg, errorName: name });
    throw new SolanaStepError(step, name, msg);
  }
  emit({ type: "submitted", step, signature });
  const conf = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (conf.value.err) {
    let name: string | null = null;
    try {
      const t = await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      name = anchorErrorName(t?.meta?.logMessages);
    } catch {
      /* the name stays null; the refusal is still said */
    }
    const msg = solanaErrorPlain(name);
    emit({ type: "failed", step, error: msg, errorName: name });
    throw new SolanaStepError(step, name, msg);
  }
  emit({ type: "done", step, signature });
  return signature;
}

export interface OpenRun {
  conn: Connection;
  wallet: SolanaWalletLike;
  programId: PublicKey;
  account: PublicKey;
  keeper: PublicKey | null;
  plan: SolanaOpenPlan;
  accountExists: boolean;
  /** Chain time for the grant's expiry (the chain clock, not the host's). */
  nowS: number;
  /** The owner's one choice inside the grant (Advanced mode); Oilskin's default lets the keeper sell. */
  grantChoice?: SolanaGrantChoice;
  /**
   * What an existing account already holds, read on chain before the open. Required when the account exists and a
   * grant will be signed: the grant replaces the keeper's budgets, so it is sized from this plus the open
   * (RT-20261124-21). Absent on such an open → `SolanaGrantUnsizedError` before any wallet prompt.
   */
  existing?: SolanaExistingPosition;
  emit: SolanaEmit;
}
/** The open: init (if needed) → deposit → borrow → grant, one prompt each; stops at the first refusal. */
export async function runSolanaOpen(r: OpenRun): Promise<string[]> {
  const k: AccountKeys = { program: r.programId, owner: r.wallet.publicKey, account: r.account };
  const choice = r.grantChoice ?? DEFAULT_GRANT_CHOICE;
  const steps = openSteps(r.plan, { accountExists: r.accountExists, keeperConfigured: r.keeper !== null, keeperMaySell: choice.keeperMaySell, existing: r.existing });
  // A returning account's grant cannot be sized without the position it already holds: refuse before the first prompt,
  // never after a deposit and a borrow have been signed (RT-20261124-21).
  if (r.accountExists && !r.existing && steps.some((s) => s.id === "grant")) throw new SolanaGrantUnsizedError();
  const sigs: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    const ixs: TransactionInstruction[] =
      s.id === "init"
        ? [ixInitAccount(k)]
        : s.id === "deposit"
          ? [ixDeposit(k, r.plan.collateralUnits)]
          : s.id === "borrow"
            ? [ixBorrow(k, r.plan.borrowUnits)]
            : [ixGrant(k, r.keeper!, grantPda(r.programId, r.account, r.keeper!), grantParamsFor(r.plan, r.nowS, choice, r.existing))];
    sigs.push(await sendStep(r.conn, r.wallet, ixs, i, r.emit));
  }
  return sigs;
}

export interface CloseRun {
  conn: Connection;
  wallet: SolanaWalletLike;
  programId: PublicKey;
  position: SolanaPosition;
  emit: SolanaEmit;
}
export type CloseStepId = "topup" | "close" | "transfer_zec" | "transfer_usdc";
/** The exit hatch, planned: top up USDC if the account is short, close (repay all + withdraw all), then move both tokens home. */
export function closeSteps(p: SolanaPosition): { id: CloseStepId; title: string; sentence: string; amount: bigint }[] {
  const steps: { id: CloseStepId; title: string; sentence: string; amount: bigint }[] = [];
  // What the close must cover is the debt ACCRUED to the reserve's rate (W-B), not the obligation's cached figure;
  // the 0.1 % margin then covers only what accrues between the reserve's last update and the close itself.
  const owed = p.debtUsdcAccruedUnits > p.debtUsdcUnits ? p.debtUsdcAccruedUnits : p.debtUsdcUnits;
  const margin = owed / 1000n + 1n;
  const short = owed + margin > p.accountUsdc.amount ? owed + margin - p.accountUsdc.amount : 0n;
  if (p.debtUsdcUnits > 0n && short > 0n) steps.push({ id: "topup", title: `Move ${(Number(short) / 1e6).toFixed(2)} USDC into your account`, sentence: `Your account holds ${(Number(p.accountUsdc.amount) / 1e6).toFixed(2)} USDC against ${(Number(p.debtUsdcUnits) / 1e6).toFixed(2)} of debt; this moves the difference, plus 0.1 % for interest accruing meanwhile, from your wallet.`, amount: short });
  if (p.obligation && (p.debtUsdcUnits > 0n || p.collateralZecUnits > 0n)) steps.push({ id: "close", title: "Repay everything and withdraw all ZEC", sentence: "Repays the whole USDC debt from your account and withdraws all your ZEC from Kamino into your account, in one instruction. Kamino closes the emptied position.", amount: 0n });
  const zecAfter = p.accountZec.amount + p.collateralZecUnits;
  if (zecAfter > 0n) steps.push({ id: "transfer_zec", title: "Move your ZEC to your wallet", sentence: `Moves all ZEC in your Oilskin account to your wallet.`, amount: zecAfter });
  const usdcLeft = p.accountUsdc.amount > owed ? p.accountUsdc.amount - owed : 0n;
  steps.push({ id: "transfer_usdc", title: "Move any USDC left to your wallet", sentence: `Moves whatever USDC remains in your Oilskin account (about ${(Number(usdcLeft) / 1e6).toFixed(2)}) to your wallet.`, amount: usdcLeft });
  return steps;
}
/** The account's balance of one token as the chain holds it now; 0 for a token account that does not exist. */
async function accountBalance(conn: Connection, account: PublicKey, mint: PublicKey): Promise<bigint> {
  try {
    const b = await conn.getTokenAccountBalance(ataOf(account, mint), "confirmed");
    return BigInt(b.value.amount);
  } catch {
    return 0n;
  }
}

/**
 * The close, step by step. The two transfers home move what the account holds WHEN THEY RUN, read from the
 * chain, not the amounts the plan estimated from the position before the close: the plan's USDC-left is the
 * pre-close balance less the debt (zero for a fresh position), while the close leaves the top-up margin less a
 * few seconds' interest, and `transfer_out(0)` is refused by the program — the signed-path test on localnet
 * found exactly that on 2026-09-20. A token the account no longer holds is a step with nothing to sign, reported
 * done with no signature.
 */
export async function runSolanaClose(r: CloseRun): Promise<string[]> {
  const k: AccountKeys = { program: r.programId, owner: r.wallet.publicKey, account: r.position.account };
  const owner = r.wallet.publicKey;
  const steps = closeSteps(r.position);
  const sigs: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    let ixs: TransactionInstruction[];
    switch (s.id) {
      case "topup":
        ixs = [ixSplTransfer(ataOf(owner, PK.usdcMint), ataOf(r.position.account, PK.usdcMint), owner, s.amount)];
        break;
      case "close":
        ixs = [ixClosePosition(k)];
        break;
      case "transfer_zec":
      case "transfer_usdc": {
        const mint = s.id === "transfer_zec" ? PK.zecMint : PK.usdcMint;
        const held = await accountBalance(r.conn, r.position.account, mint);
        if (held === 0n) {
          r.emit({ type: "done", step: i, signature: "" });
          sigs.push("");
          continue;
        }
        ixs = [ixCreateAtaIdempotent(owner, owner, mint), ixTransferOut(k, mint, held)];
        break;
      }
    }
    sigs.push(await sendStep(r.conn, r.wallet, ixs, i, r.emit));
  }
  return sigs;
}
import { ata as ataOf } from "./addresses";

export async function runSolanaRevokeAll(conn: Connection, wallet: SolanaWalletLike, programId: PublicKey, account: PublicKey, emit: SolanaEmit): Promise<string> {
  return sendStep(conn, wallet, [ixRevokeAll({ program: programId, owner: wallet.publicKey, account })], 0, emit);
}
