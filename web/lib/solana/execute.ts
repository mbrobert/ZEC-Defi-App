/**
 * Sends the Solana steps: one transaction per step (together they exceed the packet size), each with a compute
 * budget wide enough for Kamino's refreshes, signed by the connected wallet, confirmed at `confirmed`. Every failure
 * is decoded to the program's error name and said in plain words; nothing is retried on the user's behalf.
 */
import { ComputeBudgetProgram, Transaction, type Connection, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { grantPda, obligationPda, PK } from "./addresses";
import { FARM_MODE, initFarmIxs, NO_FARMS, readObligationFarms, type ObligationFarms } from "./farms";
import { readReserveOracles, type ReserveOracles } from "./oracles";
import { anchorErrorName, ixBorrow, ixClosePosition, ixCreateAtaIdempotent, ixDeposit, ixGrant, ixInitAccount, ixRevokeAll, ixSplTransfer, ixTransferOut, type AccountKeys } from "./instructions";
import { borrowDebtBound, DEFAULT_GRANT_CHOICE, grantParamsFor, NOTHING_ADDED, openSteps, remainingPlan, SOLANA_GRANT, SolanaGrantUnsizedError, type OpenStepId, type SolanaExistingPosition, type SolanaGrantChoice, type SolanaOpenPlan } from "./plan";
import type { SolanaPosition } from "./reads";
import { SOLANA_FARM_SETUP, SOLANA_SEND_DECLINED, SOLANA_SEND_UNCERTAIN, solanaErrorPlain } from "./copy";

/** The compute budget every Kamino-touching instruction carries on localnet and mainnet alike (the specs' value). */
export const SOLANA_CU_LIMIT = 1_400_000;

export interface SolanaWalletLike {
  publicKey: PublicKey;
  sendTransaction: (tx: Transaction, connection: Connection) => Promise<string>;
}
/**
 * `setup: "farms"` (Next up 29): the event is klend's farm-state init, a transaction of its own sent BEFORE `step`
 * (`createFarmStatesFirst`), never `step` itself. A reader shows it on its own line under that step and never lets it
 * change the step's state: a landed init is not a landed borrow, and an init that may have gone out does not hold one.
 */
export type SolanaStepEvent = (
  | { type: "signing"; step: number }
  | { type: "submitted"; step: number; signature: string; lastValidBlockHeight?: number }
  | { type: "done"; step: number; signature: string }
  /**
   * `refused`: the wallet refused, nothing was sent. `lastValidBlockHeight` on a failure with no signature: the send
   * threw in a way that may have sent it (RT-20261128-2), so it may land until that block height passes.
   */
  | { type: "failed"; step: number; error: string; errorName: string | null; refused?: true; lastValidBlockHeight?: number }
) & { setup?: "farms" };
export type SolanaEmit = (e: SolanaStepEvent) => void;

/**
 * Has a run that then threw already said why on its event lines (RT-20261129-3)? Only when its LAST line is a
 * failure — the step in progress's own (`sendStep` emits `failed` before every throw) or a setup's left standing.
 * Anything else on the last line says nothing about the error: an earlier step that landed (a Close's top-up, which
 * may already have moved USDC), or a setup failure that was forgiven after it ("already set up", a `done` setup
 * line), followed by a read that throws before the next prompt (review of 99e0b47). The caller then says the error.
 */
export function solanaRunSaidWhy(events: readonly SolanaStepEvent[]): boolean {
  const last = events[events.length - 1];
  return !!last && last.type === "failed";
}

export class SolanaStepError extends Error {
  /**
   * Present only when the send threw in a way that may have sent it (RT-20261128-2): the block height until which it
   * may still land. Callers test `"maybeSentUntilHeight" in e` (the bridge-out's Send latch), so it is never set on a
   * refusal.
   */
  declare readonly maybeSentUntilHeight?: number;
  constructor(
    readonly step: number,
    readonly errorName: string | null,
    message: string,
    maybeSentUntilHeight?: number
  ) {
    super(message);
    this.name = "SolanaStepError";
    if (maybeSentUntilHeight !== undefined) Object.defineProperty(this, "maybeSentUntilHeight", { value: maybeSentUntilHeight, enumerable: true });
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

/**
 * A send error that means the wallet sent nothing (RT-20261128-2): the user refused in the wallet (EIP-1193's 4001,
 * the wording wallets use for it), or signing itself failed (wallet-adapter's `WalletSignTransactionError` comes
 * before any broadcast). Anything else may have been sent.
 */
export function isWalletRefusal(e: unknown): boolean {
  const x = e as { name?: unknown; code?: unknown; message?: unknown; error?: { code?: unknown } } | null;
  if (!x || typeof x !== "object") return false;
  if (x.name === "WalletSignTransactionError") return true;
  if (x.code === 4001 || x.error?.code === 4001) return true;
  // A send error's message can be the RPC's own text (wallet-adapter's signer path broadcasts through the page's
  // connection), so for one only the code counts (fresh-eyes review of RT-20261128-2's fix).
  if (x.name === "WalletSendTransactionError") return false;
  return typeof x.message === "string" && /\buser (rejected|declined|cancel(l?ed)?)\b/i.test(x.message);
}

/**
 * The one step of an attempt whose send threw in a way that may have sent it (`failed`, no signature) — an attempt
 * stops at its first failure, so there is at most one; two is a state this page did not make, refused as unknown.
 */
export function maybeSentStep(progress: OpenProgress): OpenStepId | null {
  const ids = (Object.entries(progress) as [OpenStepId, NonNullable<OpenProgress[OpenStepId]>][]).filter(([, p]) => p.state === "failed" && !p.signature).map(([id]) => id);
  if (ids.length > 1) throw new SolanaStepPendingError(`more than one step (${ids.join(", ")}) may have gone out`);
  return ids[0] ?? null;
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
    // RT-20261128-2: only a wallet refusal sent nothing. Any other error — an RPC that relayed the signed transaction
    // and then answered 5xx, a wallet whose own send timed out — may have sent it: the step is held until its
    // blockhash runs out, and never said to have moved nothing.
    if (isWalletRefusal(e)) {
      emit({ type: "failed", step, error: SOLANA_SEND_DECLINED, errorName: name, refused: true });
      throw new SolanaStepError(step, name, SOLANA_SEND_DECLINED);
    }
    const msg = name !== null ? solanaErrorPlain(name) : SOLANA_SEND_UNCERTAIN;
    emit({ type: "failed", step, error: msg, errorName: name, lastValidBlockHeight });
    throw new SolanaStepError(step, name, msg, lastValidBlockHeight);
  }
  emit({ type: "submitted", step, signature, lastValidBlockHeight });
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

/**
 * What one attempt at the open left behind, by step (Next up 18): `done` landed; `submitted` was sent and its fate is
 * unknown (the confirmation was lost); `failed` is a send that threw with no signature recorded (RT-20261128-2): it
 * may have gone out, so it holds until its `lastValidBlockHeight` passes (a failure with no height holds for good). A
 * wallet refusal sent nothing and is left out of the progress altogether. A resume is decided from this, never from
 * the position: collateral and debt are cumulative, so a landed deposit cannot be told from one that was already
 * there — except a `failed` step once it can no longer land, which the caller's fresh-position check then decides.
 */
export type OpenProgress = Partial<Record<OpenStepId, { state: "done" | "submitted" | "failed"; signature?: string; lastValidBlockHeight?: number }>>;

export class SolanaStepPendingError extends Error {
  constructor(detail: string) {
    super(`A transaction from your last attempt is still on its way, or its result could not be read (${detail}). Nothing was signed. Try again in a minute.`);
    this.name = "SolanaStepPendingError";
  }
}

/**
 * The steps that landed, from each step's own signature status (searching history). A step left `submitted` is
 * landed when the chain shows it confirmed without error, not landed when it failed or when it is not found and its
 * blockhash has expired by block height (it can never land). Not found while its blockhash is still valid, only
 * processed, or a status that cannot be read: it may still land, so the resume refuses (fail closed) rather than
 * send that step a second time.
 */
/** What landed; `atSlot` is the slot the block height was read at, for a position read that must not come from behind it. */
export type SettledSteps = Set<OpenStepId> & { atSlot?: number };

export async function settleOpenProgress(conn: Connection, progress: OpenProgress): Promise<SettledSteps> {
  const landed: SettledSteps = new Set<OpenStepId>();
  const unknown: { id: OpenStepId; signature: string; lastValidBlockHeight?: number }[] = [];
  // RT-20261128-2: a send that threw may have gone out with no signature to look up. It holds until its blockhash
  // can no longer land; after that it is not counted as landed, and the caller's fresh-position check decides.
  const maybeSent: { id: OpenStepId; lastValidBlockHeight: number }[] = [];
  for (const [id, p] of Object.entries(progress) as [OpenStepId, NonNullable<OpenProgress[OpenStepId]>][]) {
    if (p.state === "done") landed.add(id);
    else if (p.state === "submitted" || (p.state === "failed" && p.signature)) {
      if (!p.signature) throw new SolanaStepPendingError(`step "${id}" was sent with no signature recorded`);
      unknown.push({ id, signature: p.signature, lastValidBlockHeight: p.lastValidBlockHeight });
    } else if (p.state === "failed") {
      if (p.lastValidBlockHeight === undefined) throw new SolanaStepPendingError(`step "${id}" reported an error while sending, so it may have gone out, and when it stops being able to land is not known`);
      maybeSent.push({ id, lastValidBlockHeight: p.lastValidBlockHeight });
    }
  }
  if (unknown.length === 0 && maybeSent.length === 0) return landed;
  let statuses: ({ err: unknown; confirmationStatus?: string | null } | null)[] = [];
  let height: number;
  let statusSlot: number | null = null;
  try {
    // height and slot from ONE answer: the position read that decides a step whose send threw is pinned to this slot
    const epoch = await conn.getEpochInfo("confirmed");
    if (typeof epoch.blockHeight !== "number") throw new Error("the node gave no block height");
    height = epoch.blockHeight;
    landed.atSlot = epoch.absoluteSlot;
    // RT-20261128-16: the statuses are read AFTER the height, and their answer's slot is kept. Behind a load-balanced
    // RPC a lagging node can answer "not found" for a step that landed after its slot; "not found" only means "can
    // never land" from a node at least as far on as the slot the expired height was read at (checked below).
    if (unknown.length > 0) {
      const r = await conn.getSignatureStatuses(unknown.map((u) => u.signature), { searchTransactionHistory: true });
      statuses = r.value;
      statusSlot = typeof r.context?.slot === "number" ? r.context.slot : null;
    }
  } catch (e) {
    throw new SolanaStepPendingError(`the status read failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  for (const m of maybeSent) {
    if (!(height > m.lastValidBlockHeight)) throw new SolanaStepPendingError(`step "${m.id}" reported an error while sending and may still land`);
  }
  unknown.forEach((u, i) => {
    const st = statuses[i] ?? null;
    if (st && st.err) return; // it failed on chain: not landed
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
      landed.add(u.id);
      return;
    }
    const expired = u.lastValidBlockHeight !== undefined && height > u.lastValidBlockHeight;
    const caughtUp = statusSlot !== null && landed.atSlot !== undefined && statusSlot >= landed.atSlot;
    if (!st && expired && caughtUp) return; // never seen by a node past the expiry's slot: it can no longer land
    if (!st && expired) throw new SolanaStepPendingError(`step "${u.id}" is not found by a node that is behind the block height it was checked against`);
    throw new SolanaStepPendingError(`step "${u.id}" ${st ? "is only processed" : "is not found yet"}`);
  });
  return landed;
}

export interface OpenRun {
  conn: Connection;
  wallet: SolanaWalletLike;
  programId: PublicKey;
  account: PublicKey;
  keeper: PublicKey | null;
  plan: SolanaOpenPlan;
  accountExists: boolean;
  /**
   * The chain time the Solana connection reports, used to read whether the live grant still carries (sizing). The
   * grant's own expiry is counted on this computer's clock (`grantClockS`, RT-20261124-24), never on this value.
   */
  nowS: number;
  /** The owner's one choice inside the grant (Advanced mode); Oilskin's default lets the keeper sell. */
  grantChoice?: SolanaGrantChoice;
  /**
   * What an existing account already holds, read on chain before the open. Required when the account exists and a
   * grant will be signed: the grant replaces the keeper's budgets, so it is sized from this plus the open
   * (RT-20261124-21). Absent on such an open → `SolanaGrantUnsizedError` before any wallet prompt.
   */
  existing?: SolanaExistingPosition;
  /**
   * Both reserves' Kamino farms and this obligation's farm user states, read at signing (RT-20261124-27;
   * `readObligationFarms`). Absent → no farm on either: if one IS on, the program refuses the step by name
   * (`FarmAccountMismatch`) before touching Kamino — a refusal, never a lock.
   */
  farms?: ObligationFarms;
  /**
   * Both reserves' price oracles, read at signing (RT-20261127-2; `readReserveOracles`). Required: the program takes
   * the accounts each reserve's own config names, so there is no safe default to fall back on.
   */
  oracles: ReserveOracles;
  emit: SolanaEmit;
  /**
   * Steps a previous attempt landed (`settleOpenProgress`): skipped, and the grant is sized from what is LEFT of the
   * plan plus `existing` read after them — the whole position, never a landed step counted twice (Next up 18).
   */
  landed?: ReadonlySet<OpenStepId>;
  /** The order the page shows the steps in (frozen at the first Sign), so each event names the step shown. */
  shownOrder?: readonly OpenStepId[];
}
/**
 * Creates this obligation's missing Kamino farm user state(s) — klend's permissionless init — in their OWN
 * transaction, before the step that needs them: inlined, a close carrying both inits passes the legacy size limit
 * (RT-20261124-27, measured 1,308 > 1,232 bytes on localnet). The init is permissionless, so if it fails because
 * someone else created the state in between, a re-read that finds every state present lets the step go on.
 */
async function createFarmStatesFirst(conn: Connection, wallet: SolanaWalletLike, inits: TransactionInstruction[], obligation: PublicKey, step: number, emit: SolanaEmit): Promise<void> {
  if (inits.length === 0) return;
  // This transaction is sent before the step it precedes, but it is NOT that step (Next up 29): every event of it —
  // its prompt, its signature, its failure and the height until which a failed send may still land — is tagged
  // `setup` and said on its own line under that step. Untagged, a landed init would read as a landed borrow on a
  // resume (fresh-eyes review of Next up 18), and a height on the borrow froze it for good (review of RT-20261128-2).
  // A setup send that may have gone out is said in its own words: unlike a step's, signing it again cannot do anything twice.
  const tagged: SolanaEmit = (e) => emit(e.type === "failed" && e.error === SOLANA_SEND_UNCERTAIN ? { ...e, error: SOLANA_FARM_SETUP.uncertain, setup: "farms" } : { ...e, setup: "farms" });
  try {
    await sendStep(conn, wallet, inits, step, tagged);
  } catch (e) {
    const again = await readObligationFarms(conn, obligation).catch(() => null);
    const ready = (s: ObligationFarms["zec"]) => s.farm === null || s.userExists;
    if (again && ready(again.zec) && ready(again.usdc)) {
      // someone else's init landed first: the state is there, so nothing is left to sign on this line
      emit({ type: "done", step, signature: "", setup: "farms" });
      return;
    }
    throw e;
  }
}

/**
 * The Solana connection's clock and this computer's differ by the grant's own length or more (RT-20261124-24): a grant
 * counted on either would not last the 30 days the page shows.
 */
export class SolanaGrantClockError extends Error {
  constructor() {
    super(
      "This computer's clock and the time the Solana connection reports differ by 30 days or more, so Oilskin cannot tell when the keeper's permission would really end. Nothing was signed. Check your computer's date and time, then try again; if it is right, the Solana connection this site uses may be faulty.",
    );
    this.name = "SolanaGrantClockError";
  }
}

/**
 * The clock a keeper grant's 30 days are counted on: this computer's (RT-20261124-24). The connection's reported time
 * alone could make the owner sign "for 30 days" a grant that ends in minutes, or never (`grant.rs` checks only
 * `expiry_ts > now`). When the two clocks differ by the grant's own length or more, either way, nothing is signed
 * (founder, 2026-11-30): a lying connection can only cause a refusal, and a wrong computer clock cannot give a grant
 * longer than twice its length on chain.
 */
function grantClockS(chainNowS: number): number {
  const hostS = Math.floor(Date.now() / 1000);
  if (Math.abs(hostS - chainNowS) >= SOLANA_GRANT.expiryDays * 86_400) throw new SolanaGrantClockError();
  return hostS;
}

/** The open: init (if needed) → deposit → borrow → grant, one prompt each (plus one for a missing debt-farm user state); stops at the first refusal. */
export async function runSolanaOpen(r: OpenRun): Promise<string[]> {
  const k: AccountKeys = { program: r.programId, owner: r.wallet.publicKey, account: r.account };
  const choice = r.grantChoice ?? DEFAULT_GRANT_CHOICE;
  const landed = r.landed ?? new Set<OpenStepId>();
  const steps = openSteps(r.plan, { accountExists: r.accountExists, keeperConfigured: r.keeper !== null, keeperMaySell: choice.keeperMaySell, existing: r.existing }).filter((s) => !landed.has(s.id));
  const left = remainingPlan(r.plan, landed);
  // A returning account's grant cannot be sized without the position it already holds: refuse before the first prompt,
  // never after a deposit and a borrow have been signed (RT-20261124-21).
  if (r.accountExists && !r.existing && steps.some((s) => s.id === "grant")) throw new SolanaGrantUnsizedError();
  // RT-20261124-24: the clocks are compared ONCE, before the first prompt — never after a deposit and a borrow were
  // signed (review: a second comparison counted the time spent signing as clock gap, and refused mid-open). The grant's
  // expiry is read from this computer's clock when the grant is built: 30 days from that prompt.
  if (steps.some((s) => s.id === "grant")) grantClockS(r.nowS);
  const sigs: string[] = [];
  const obligation = obligationPda(r.account);
  const farmInit = { payer: r.wallet.publicKey, account: r.account, obligation };
  // RT-20261124-27: the farm accounts as read at signing; a missing user state is created first, in its own transaction.
  const f = r.farms ?? NO_FARMS;
  const ixsFor = async (id: string): Promise<TransactionInstruction[]> => {
    if (id === "init") return [ixInitAccount(k)];
    if (id === "deposit") return [ixDeposit(k, r.plan.collateralUnits, f.zec, r.oracles)];
    // RT-20261127-2 review: the borrow comes one or two wallet prompts after the read at signing, so its oracles are
    // read again right before it (as the close does); if that read fails, the read at signing is used — a stale one
    // is refused by the program by name (OracleAccountMissing), never a lock. The deposit uses the read at signing.
    // RT-20261128-2: the borrow carries the most debt the owner expects after it — the debt read at signing (the landed
    // steps' plan added: a deposit adds none), this borrow, and the founder's slack — so a duplicate fails on chain.
    if (id === "borrow") return [ixBorrow(k, r.plan.borrowUnits, borrowDebtBound(r.existing?.debtUsdcUnits ?? 0n, r.plan.borrowUnits), f.usdc, await readReserveOracles(r.conn).catch(() => r.oracles))];
    return [ixGrant(k, r.keeper!, grantPda(r.programId, r.account, r.keeper!), grantParamsFor(left, Math.floor(Date.now() / 1000), choice, r.existing))];
  };
  // A step the page does not show has nowhere honest to go: refuse before any prompt.
  const unshown = r.shownOrder ? steps.find((x) => !r.shownOrder!.includes(x.id)) : undefined;
  if (unshown) throw new Error(`The open would sign a step this page did not show you ("${unshown.id}"). Nothing was signed. Check your position on the Solana page.`);
  for (let n = 0; n < steps.length; n++) {
    const id = steps[n]!.id;
    // Events name the step as the page shows it (checked for every step before the first prompt, below).
    const i = r.shownOrder ? r.shownOrder.indexOf(id) : n;
    // The deposit sends no init of its own: the program creates the collateral farm's user state itself when it is
    // missing (a position closed before the farm was switched on has no obligation yet for a client-side init).
    if (id === "borrow") await createFarmStatesFirst(r.conn, r.wallet, initFarmIxs(f.usdc, { ...farmInit, reserve: PK.usdcReserve, mode: FARM_MODE.debt }), obligation, i, r.emit);
    sigs.push(await sendStep(r.conn, r.wallet, await ixsFor(id), i, r.emit));
  }
  return sigs;
}

/**
 * The keeper's permission alone, re-sized to the whole position as it stands (Next up 18): the repair for an open whose
 * grant step never landed, and for a position that outgrew its grant. Like the open, it refuses before any prompt
 * without the position read — a grant replaces the keeper's budgets, so a guessed size would cut what protects the
 * loan (RT-20261124-21).
 */
export async function runSolanaGrantOnly(r: {
  conn: Connection;
  wallet: SolanaWalletLike;
  programId: PublicKey;
  account: PublicKey;
  keeper: PublicKey;
  existing: SolanaExistingPosition | undefined;
  nowS: number;
  grantChoice?: SolanaGrantChoice;
  emit: SolanaEmit;
}): Promise<string> {
  if (!r.existing) throw new SolanaGrantUnsizedError();
  const k: AccountKeys = { program: r.programId, owner: r.wallet.publicKey, account: r.account };
  const params = grantParamsFor(NOTHING_ADDED, grantClockS(r.nowS), r.grantChoice ?? DEFAULT_GRANT_CHOICE, r.existing);
  return sendStep(r.conn, r.wallet, [ixGrant(k, r.keeper, grantPda(r.programId, r.account, r.keeper), params)], 0, r.emit);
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
/** The RPC's "there is no such token account" answer, which is a proven zero — never a transport failure. */
function tokenAccountMissing(e: unknown): boolean {
  const x = e as { name?: unknown; code?: unknown; message?: unknown } | null;
  if (!x || typeof x !== "object") return false;
  if (x.name === "TokenAccountNotFoundError") return true;
  const msg = typeof x.message === "string" ? x.message : "";
  return (x.code === -32602 || x.code === -32600) && /could not find account|not a Token account|invalid param/i.test(msg);
}

/**
 * The account's balance of one token as the chain holds it now; `null` when the read failed. An unreadable balance is
 * NOT zero (RT-20261203-11): one 429, or a node a slot behind the close, used to read as "nothing to move" and the
 * Close said "confirmed." with every ZEC still in the program account. A token account the chain proves does not
 * exist stays a real zero.
 */
async function accountBalance(conn: Connection, account: PublicKey, mint: PublicKey): Promise<bigint | null> {
  try {
    const b = await conn.getTokenAccountBalance(ataOf(account, mint), "confirmed");
    return BigInt(b.value.amount);
  } catch (e) {
    return tokenAccountMissing(e) ? 0n : null;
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
      case "close": {
        // RT-20261124-27: both farms, read fresh; a missing user state is created first, in its own transaction.
        const obligation = obligationPda(r.position.account);
        const f = await readObligationFarms(r.conn, obligation);
        const base = { payer: owner, account: r.position.account, obligation };
        const inits = [...initFarmIxs(f.usdc, { ...base, reserve: PK.usdcReserve, mode: FARM_MODE.debt }), ...initFarmIxs(f.zec, { ...base, reserve: PK.zecReserve, mode: FARM_MODE.collateral })];
        await createFarmStatesFirst(r.conn, r.wallet, inits, obligation, i, r.emit);
        // RT-20261127-2: the reserves' price oracles, read fresh with the farms.
        ixs = [ixClosePosition(k, f, await readReserveOracles(r.conn))];
        break;
      }
      case "transfer_zec":
      case "transfer_usdc": {
        const mint = s.id === "transfer_zec" ? PK.zecMint : PK.usdcMint;
        const held = await accountBalance(r.conn, r.position.account, mint);
        // RT-20261203-11: a proven zero is a no-op, but an unreadable balance is not zero — and neither is a zero the
        // plan says cannot be right (a node behind the close's confirmed transaction). Both prompt the move with the
        // plan's amount rather than report `done` with no transaction, which read as "confirmed." with the ZEC still in
        // the program account. If the plan has no amount to move, say why and stop; never claim it moved.
        if (held === 0n && s.amount === 0n) {
          r.emit({ type: "done", step: i, signature: "" });
          sigs.push("");
          continue;
        }
        if (held === null || held === 0n) {
          if (s.amount > 0n) {
            ixs = [ixCreateAtaIdempotent(owner, owner, mint), ixTransferOut(k, mint, s.amount)];
            break;
          }
          const reason = `This page could not read what your Oilskin account holds, so it cannot move it. Nothing was signed. Press Close again in a minute to retry.`;
          r.emit({ type: "failed", step: i, error: reason, errorName: null });
          throw new SolanaStepError(i, null, reason);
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
