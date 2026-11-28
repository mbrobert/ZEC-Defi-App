/**
 * Door 1's Solana send (MASTER-PLAN Next up 20): after the Solana close, the holder's OWN wallet sends exactly the
 * quote's `amountIn` of Solana ZEC or Solana USDC to the deposit address 1Click issued, in one transaction. The
 * deposit address is taken to be a wallet whose associated token account receives the coins (the founder's choice
 * of 2026-11-27, an open question until a real quote is read; Door 1's lock stays shut until then): the
 * transaction creates that token account if it is missing (the holder pays its rent) and transfers into it.
 */
import { PublicKey, SystemProgram, type Connection, type TransactionInstruction } from "@solana/web3.js";
import type { ExitDepositForbidden, ExitQuote } from "@zyo/shared";
import { exitDeadlineRefusal } from "../exit";
import { PK, ata } from "./addresses";
import { ixCreateAtaIdempotent, ixSplTransfer } from "./instructions";
import { sendStep, type SolanaEmit, type SolanaWalletLike } from "./execute";

function mintOf(q: ExitQuote): PublicKey {
  if (q.origin === "zecSolana") return PK.zecMint;
  if (q.origin === "usdcSolana") return PK.usdcMint;
  throw new Error("not a Solana exit");
}

/** Who a Solana deposit address may never be, besides the mints and the wallet: the holder's own token accounts. */
export function solanaExitForbidden(owner: PublicKey): ExitDepositForbidden {
  return { addresses: [ata(owner, PK.zecMint).toBase58(), ata(owner, PK.usdcMint).toBase58()] };
}

/** The two instructions: create the deposit wallet's token account if missing, then the one transfer for exactly `amountIn`. */
export function solanaExitIxs(owner: PublicKey, q: ExitQuote): TransactionInstruction[] {
  if (q.dry || !q.depositAddress) throw new Error("a preview has no deposit address");
  if (q.refundTo !== owner.toBase58()) throw new Error("this quote refunds to another wallet");
  const mint = mintOf(q);
  const deposit = new PublicKey(q.depositAddress);
  return [ixCreateAtaIdempotent(owner, deposit, mint), ixSplTransfer(ata(owner, mint), ata(deposit, mint), owner, BigInt(q.amountIn))];
}

/**
 * Whether the deposit address can be what the founder's choice assumes — a plain wallet — read on chain (fresh-eyes
 * review M1). A token account or a program-owned account as the "wallet" would send the coins to a token account of
 * a token account, which nothing can spend. A key off the ed25519 curve is a program address, not a wallet. A wallet
 * the chain has never seen (no account yet) is fine: 1Click's deposit wallets need hold no SOL.
 */
export async function solanaDepositRefusal(conn: Connection, depositAddress: string): Promise<string | null> {
  const refuse = "The deposit address the bridge returned is not a plain Solana wallet, so nothing is sent to it. Nothing has been sent.";
  let key: PublicKey;
  try {
    key = new PublicKey(depositAddress);
  } catch {
    return refuse;
  }
  if (!PublicKey.isOnCurve(key.toBytes())) return refuse;
  let info;
  try {
    info = await conn.getAccountInfo(key, "confirmed");
  } catch {
    return "This page could not read the deposit address on the Solana chain, so nothing is sent. Try again. Nothing has been sent.";
  }
  if (info && (!info.owner.equals(SystemProgram.programId) || info.data.length !== 0 || info.executable)) return refuse;
  return null;
}

/** Sign and send the exit from the connected wallet, after the deposit address is read as a plain wallet. One prompt, one transaction. */
export async function runSolanaExit(conn: Connection, wallet: SolanaWalletLike, q: ExitQuote, emit: SolanaEmit, onSubmitted: (id: string) => void = () => {}): Promise<string> {
  if (!q.depositAddress) throw new Error("a preview has no deposit address");
  const late = exitDeadlineRefusal(q, Date.now());
  if (late) {
    emit({ type: "failed", step: 1, error: late, errorName: null });
    throw new Error(late);
  }
  const refused = await solanaDepositRefusal(conn, q.depositAddress);
  if (refused) {
    emit({ type: "failed", step: 1, error: refused, errorName: null });
    throw new Error(refused);
  }
  // The read above has no time limit of its own: measure the deadline again right before the wallet is asked (RT-20261128-7).
  const lateAfterRead = exitDeadlineRefusal(q, Date.now());
  if (lateAfterRead) {
    emit({ type: "failed", step: 1, error: lateAfterRead, errorName: null });
    throw new Error(lateAfterRead);
  }
  // The transfer is out the moment it is submitted, whatever its confirmation does (fresh-eyes review H1).
  const tap: SolanaEmit = (e) => {
    if (e.type === "submitted") onSubmitted(e.signature);
    emit(e);
  };
  return sendStep(conn, wallet, solanaExitIxs(wallet.publicKey, q), 1, tap);
}
