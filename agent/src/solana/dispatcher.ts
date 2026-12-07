/**
 * Dispatch on Solana — the twin of `dispatch/keeperDispatcher.ts` and `dispatch/observeOnly.ts`.
 *
 * The keeper's whole on-chain surface is one `keeper_protect` per rung, and this module:
 *   1. re-values the account NOW (a resumed record never acts on the valuation that created it);
 *   2. reads the keeper's grant as the program will judge it (live?, budgets after the period roll) and
 *      surfaces it to the store;
 *   3. sizes the action with `policy.ts` (repay-only from the Account's idle USDC, or a sale where the keeper
 *      pays USDC in and takes ZEC at the Scope price);
 *   4. builds ONE transaction: compute budget · keeper_protect (which pulls the keeper's USDC itself); signs it, SIMULATES
 *      it (a program refusal is read by name and classified — permanent when only the user can clear it),
 *      persists the signature BEFORE broadcasting, sends, and waits for confirmation inside the deadline;
 *   5. nothing after: a sale's ZEC is paid into the keeper's own ZEC token account INSIDE keeper_protect. Until
 *      2026-11-26 it was only delegated and pulled in a second transaction, and the owner's transfer_out took it
 *      in between (RT-20261124-19); a sale confirmed on a later tick was never pulled at all (RT-20261126-4).
 *      Both token accounts the instruction names are created first, in their own transaction, when missing.
 * Without a keeper key the observe-only dispatcher delivers `notify` rungs and REFUSES every action by name.
 */
import { ComputeBudgetProgram, Connection, Keypair, PACKET_DATA_SIZE, PublicKey, Transaction, TransactionMessage, VersionedTransaction, sendAndConfirmRawTransaction, type AddressLookupTableAccount, type Commitment, type TransactionInstruction } from "@solana/web3.js";
import { OBSERVE_ONLY_LEFT_FOR_KEEPER, OBSERVE_ONLY_REFUSAL, OBSERVE_ONLY_SENT_NOTE } from "../dispatch/observeOnly.js";
import { CCTP_DOMAINS, HF_LADDER, MIN_LADDER_ENTRY_HF, decodeCctpBurnMessageV2, ladderBpsFor } from "@zyo/shared";
import type { DispatchRecord, SentVersionRecord } from "../store/keeperStore.js";
import type { Logger } from "../log.js";
import { eventNow, type Notifier } from "../notify/notifier.js";
import { AbortedError, withDeadline } from "../services/deadline.js";
import type { BridgeInfo, BurnResult, PersistSentVersions } from "../dispatch/types.js";
import type { Address } from "../types/evm.js";
import { PK, REPAY_ALL_IDLE, accountPda, anchorErrorName, ata, grantPda, grantRemaining, ixCreateAtaIdempotent, ixKeeperProtect, obligationPda, oracleIsNone, type GrantView, type UserAccountView } from "./layouts.js";
import { FARM_MODE, anyFarm, initFarmIxs, readObligationFarms } from "./farms.js";
import { readReserveOracles } from "./oracles.js";
import type { CircleAttestationClient } from "./attestation.js";
import { CCTP, decodeFeeRecipient, deliveryCostToPayer, feeRecipientTokenAccount, ixReceiveMessage, tokenMessengerPda, usedNoncePda, type DeliveryTxView } from "./delivery.js";
import { baseAccountOf, bridgeDecision, expectedRecipientOf, TOPUP_SKIP_COVER_BPS, unreadPair, type PairReader, type PairView } from "./pair.js";
import { planProtect, usdcNeededFor, type ProtectPlan, type RungTarget } from "./policy.js";
import type { SolanaReader } from "./reader.js";
import { evaluateSolana, type SolanaSnapshot, type SolanaValuation, type SolanaValuationParams } from "./valuation.js";

export type SolanaDispatchRecord = DispatchRecord<string, string>;

export type SolanaDispatchResult =
  | { status: "NOTIFIED" }
  | { status: "LOGGED_ONLY"; reason: string }
  /** `bridge` is set when the rung was answered on Base (a burn home, A5.2); `signature` is then the Base hash. */
  /** `note` (K-8, Next up 54): `OBSERVE_ONLY_SENT_NOTE` when an observe-only process left the record for a keeper. */
  | { status: "SENT"; signature: string; bridge?: BridgeInfo; note?: string }
  | { status: "CONFIRMED"; signature: string; note?: string; bridge?: BridgeInfo }
  /**
   * `waiting` (Next up 38, PK-1 ported from perps): a refusal only time clears — a Base burn still crossing. Retried every
   * tick, never counted as an attempt.
   */
  | { status: "REFUSED"; reason: string; permanent?: boolean; waiting?: boolean }
  | { status: "SUPERSEDED"; reason: string }
  /**
   * `permanent` marks a failure that re-trying cannot fix, so the monitor abandons the record at once
   * instead of re-running it and re-logging the same error until the attempt cap
   * (`AUDIT-2026-09-13.md` O-5). The same word the REFUSED arm already uses, and the monitor gives
   * both arms the same treatment. Default false: a failure is transient unless something has
   * established that it is not, which is the direction that costs an outage nothing.
   */
  /**
   * `endCrossing` (Next up 42, RT-20261126-28): the Base burn this crossing tracked never left Base — it reverted in a
   * final block, burned nothing, or was dropped or replaced before it mined. The monitor closes the crossing (clears
   * the record's bridge) and treats the record as an ordinary failure, so the rung may be answered again.
   */
  | { status: "FAILED"; error: string; permanent?: boolean; waiting?: boolean; endCrossing?: boolean };

export interface SolanaGrantSnapshot {
  live: boolean;
  expiry: number;
  repayLeft: bigint;
  sellLeft: bigint;
  allowedRungs: number;
}

export interface SolanaDispatchIntent {
  record: SolanaDispatchRecord;
  /** Persist the signature BEFORE the broadcast (the twin of the persisted nonce). Rejecting fails closed. */
  persistBeforeSend?: (info: { signature: string; plan: ProtectPlan }) => Promise<void>;
  onGrantRead?: (g: SolanaGrantSnapshot) => void;
  /** The pair as read this dispatch, for the account record (A5.2). */
  onPairRead?: (p: PairView) => void;
  /** Age (s) of the youngest Base burn still in flight for this account, or null (the monitor reads the store). */
  inFlightAgeS?: number | null;
  /** The account's owner (base58), carried onto the events this dispatch emits so they can be routed (2026-11-23). */
  owner?: string;
  /**
   * For a rung answered on Base: persist the Base keeper's nonce and the ids the plan closes BEFORE the burn is
   * broadcast — the twin of the Base monitor's own pre-send write (audit C-MED-1). A crash between the send and
   * the store write then shows on resume as "a burn may already be out", and the re-dispatch re-sizes against
   * the LP state the first burn left rather than closing another slice (2026-09-25).
   */
  persistBeforeBurn?: (info: { nonce?: number; txHash?: `0x${string}`; versions?: SentVersionRecord[]; closeIds: bigint[]; leftOver?: number }) => Promise<void>;
  /** A re-priced version of the Base burn, on disk before its broadcast (review of 129002f, RT-20261126-34). */
  persistBaseVersions?: PersistSentVersions;
  /**
   * Review of RT-20261127-6: wall-clock ms after which this attempt's Base burn is not broadcast (the monitor's dispatch
   * deadline) — forwarded to the Base dispatcher, which checks it before and after its pre-send write.
   */
  sendByMs?: number;
  /**
   * Review of RT-20261126-35 (H): the search proved that no burn of this record left Base under its persisted nonce
   * (mined at the safe head without one) — the monitor clears the record's lost-burn state, so it stops counting as a
   * burn in flight and the cap applies to it as to any record.
   */
  onLostBurnResolved?: (why: string) => Promise<void>;
}

/**
 * Review of RT-20261126-35 (H): a record whose Base burn may be out — the Base nonce was persisted before a broadcast
 * whose answer was lost, and no crossing records it. Its burn is searched for on every dispatch, whatever route the
 * rung takes, before anything acts.
 */
export function lostBurnOf(d: Pick<SolanaDispatchRecord, "sentNonce" | "bridge">): boolean {
  return d.sentNonce !== undefined && !d.bridge;
}

/**
 * Seconds since a lost-answer burn's nonce was persisted (`sentNonceAt`; a record from before that field: its creation,
 * which is earlier — the hold then ends sooner, never later). The hold on the Solana side is bounded by the stall window:
 * a last resort is never held for ever by a burn nobody can find.
 * RT-20261126-35 (fourth triage bypass): measured from the record's FIRST burn (`firstSentAt`) when it has one — a burn
 * proven not sent and re-sent at a new nonce re-stamped `sentNonceAt`, and the window was renewed for hours.
 */
export function lostBurnAgeS(d: Pick<SolanaDispatchRecord, "sentNonceAt" | "createdAt" | "firstSentAt" | "latestSendAt">, nowMs: number, hold?: { stallS: number; validityS: number | null }): number {
  const first = Date.parse(d.firstSentAt ?? d.sentNonceAt ?? d.createdAt);
  if (!Number.isFinite(first)) return Number.POSITIVE_INFINITY;
  if (!hold) return Math.max(0, Math.floor((nowMs - first) / 1000));
  // Fifth triage bypass: the hold ends at max(first burn + stall window, LATEST burn + its own validity) — never before a
  // held burn can still land (else the Solana side acts and the burn lands after: both chains answer one need). Without
  // a known validity, the latest burn is held a whole stall window, as before 53ce649. Returned as an effective age, so
  // `age < stallS` is "still held" wherever it is compared.
  // Sixth triage bypass: the latest NEWLY PLANNED burn's own time (a re-plan at the same nonce has a new deadline), not
  // the nonce's first time.
  const last = Date.parse(d.latestSendAt ?? d.sentNonceAt ?? d.createdAt);
  const lastEnd = Number.isFinite(last) ? last + (hold.validityS ?? hold.stallS) * 1000 : first + hold.stallS * 1000;
  const endMs = Math.max(first + hold.stallS * 1000, lastEnd);
  return Math.max(0, Math.floor((nowMs - (endMs - hold.stallS * 1000)) / 1000));
}

/** What a lost-answer burn's search says, as the Solana dispatcher needs it (`KeeperBaseBurner.searchLost`). */
export type LostBurnOutcome = { kind: "landed"; result: BurnResult } | { kind: "not-sent"; why: string } | { kind: "unresolved"; why: string };

/**
 * The Base side of a paired account's rung (SOLANA-ARCHITECTURE §14.6–14.7): closes the Base leg and burns
 * USDC home. Injected — `KeeperBaseBurner` (`baseBurner.ts`) is the adapter over `KeeperDispatcher.dispatchBurn`
 * that chooses Fast or Standard from Circle's live schedule; a process holding a Base key beside the Solana
 * one constructs it and hands it to `runSolanaKeeper`. Absent = the single-chain path for every rung.
 */
export interface BaseBurner {
  dispatch(
    input: {
      record: SolanaDispatchRecord;
      baseAccount: Address;
      expectedRecipient: `0x${string}`;
      usdcNeeded: bigint;
      action: "burn-derisk" | "burn-emergency";
      /** Forwarded to the Base dispatcher's own pre-send write; absent = nothing is persisted before the broadcast. */
      persistBeforeSend?: (info: { nonce?: number; txHash?: `0x${string}`; versions?: SentVersionRecord[]; closeIds: bigint[]; leftOver?: number }) => Promise<void>;
      /** Forwarded to the Base dispatcher: a re-priced version of the burn, persisted before its broadcast. */
      persistVersions?: PersistSentVersions;
      /** Review of RT-20261127-6: no broadcast after this wall-clock ms (the monitor's attempt deadline). */
      sendByMs?: number;
    },
    signal?: AbortSignal
  ): Promise<BurnResult>;
  confirm(record: SolanaDispatchRecord, signal?: AbortSignal, opts?: { persistVersions?: PersistSentVersions }): Promise<BurnResult>;
  /**
   * Review of RT-20261126-35 (H): where a lost-answer burn of this record stands on Base (needs no grant, recipient or
   * factory read). Absent = it cannot be searched, and the record is held as unresolved for the stall window.
   */
  searchLost?(input: { record: SolanaDispatchRecord; baseAccount: Address; expectedRecipient: `0x${string}` }, signal?: AbortSignal): Promise<LostBurnOutcome>;
  /** RT-20261126-35 (fifth triage bypass): how long a burn it sends can still land after it is persisted; null = unknown. */
  burnValidityS?(): number | null;
}

export interface SolanaDispatcher {
  /** RT-20261126-35 (fifth triage bypass): how long a Base burn can still land after it is persisted; null/absent = unknown. */
  burnValidityS?(): number | null;
  dispatch(intent: SolanaDispatchIntent, signal?: AbortSignal): Promise<SolanaDispatchResult>;
  confirm(record: SolanaDispatchRecord, signal?: AbortSignal, opts?: { persistBaseVersions?: PersistSentVersions }): Promise<SolanaDispatchResult>;
  /** "observe-only" when this process holds no KEEPER_SOLANA_KEYPAIR (K-8, Next up 54). */
  readonly mode?: "keeper" | "observe-only";
}

/**
 * Consecutive "not our burn" answers from Circle before the rung is ended for a person to look at. A design
 * choice (2026-11-22), not a chain fact: one is a glitch's worth, three in a row on separate ticks is an answer.
 */
export const ATTESTATION_MISMATCH_LIMIT = 3;

/**
 * Program refusals no retry can clear; only the USER can (a re-grant, a new period). The Scope refusals are NOT
 * here (RT-20261127-2): the program now reads the feed and the index each reserve's own config names, so
 * `ScopeFeedMismatch` (the reserve names no Scope feed) and `ScopeChainMismatch` (a multi-link chain) follow
 * Kamino's configuration and clear when it changes back, and `OracleAccountMissing` clears at the next fresh read.
 * `ScopePriceStale` clears at the next Scope crank. All of them fall through to a transient FAILED.
 */
const PERMANENT_REFUSALS = new Set(["GrantNotLive", "RungNotAllowed", "RungIsNotifyOnly", "UnknownRung"]);
/** The world moved between valuation and send: re-evaluate rather than retry the same plan. */
const SUPERSEDING = new Set(["RungNotCrossed", "RungUnderstated"]);

export interface KeeperSolanaDispatcherDeps {
  connection: Connection;
  reader: SolanaReader;
  programId: PublicKey;
  keeper: Keypair;
  /** Program-side rung index → disarm level, from the shared ladder. */
  rungs: readonly RungTarget[];
  /** Rung id (string, e.g. "repay") → program rung index. */
  rungIndex: (rungId: string) => number | undefined;
  valuationParams: SolanaValuationParams;
  saleDiscountBps: number;
  keeperMaxSaleUsdc: bigint;
  planMarginBps: number;
  confirmTimeoutMs: number;
  idlErrors: readonly { code: number; name: string }[];
  log: Logger;
  notifier?: Notifier;
  now?: () => Date;
  /** Reads the Base half of the pair (`solanaRecipient` on the router); null = never read, every account "unknown"/"unlinked". */
  pair?: PairReader | null;
  /** The Base burner for linked pairs at rungs 3–4; null = the single-chain path. */
  baseBurner?: BaseBurner | null;
  /** Circle's attestation service; null = a burn can be sent and confirmed but never delivered (it waits). */
  attestation?: CircleAttestationClient | null;
  /**
   * The address lookup table a delivery rides. `receive_message` carries 21 accounts plus Circle's message and
   * signatures — **1,264 bytes as a legacy transaction against the 1,232 limit**, measured on localnet
   * 2026-09-13 — so it must be a v0 transaction. The table is created once at deploy (`SOLANA-DEPLOY.md`);
   * without one the delivery is refused by name rather than sent and rejected for its size.
   */
  cctpLookupTable?: PublicKey | null;
  /** How long a Base burn may be in flight before the single-chain path takes over (s). */
  bridgeStallS?: number;
  /**
   * RT-20261126-6 (Next up 43): a reader over a SECOND, independently operated Solana RPC (`SOLANA_CROSSCHECK_RPC_URL`).
   * Closing the Base LP and burning home is irreversible and nothing on either chain checks the rung before it, so the
   * burn is sent only when this source, read afresh, values the account the same way (`crossCheckBurn`). Absent or null
   * = no Base burn is ever sent; the single-chain path answers the rung.
   */
  crossCheck?: SolanaReader | null;
  commitment?: Commitment;
}

/** The clause a CONFIRMED delivery's note carries about what it cost the keeper (BACKLOG O-3). */
function costNote(cost: { lamports: bigint; feeLamports: bigint } | null, signature: string | undefined): string {
  if (cost) return `; the delivery cost the keeper ${cost.lamports} lamports (the fee ${cost.feeLamports}, and ${cost.lamports - cost.feeLamports} more: rent for the accounts it created)`;
  return signature ? "; what the delivery cost the keeper could not be read" : "; what the delivery cost the keeper is unknown";
}

/**
 * RT-20261126-36 (Solana twin): the disarm level of rung `rungIx` on the ladder the program judges this Account by NOW —
 * `ladderBpsFor(entry_hf_bps)` (the program's integer rule, the monitor's `resolveLadder`), the configured floor ladder
 * below MIN_LADDER_ENTRY_HF or when it cannot be derived. Undefined only for an index neither has.
 */
export function rungDisarmHf(entryHfBps: bigint | number, rungIx: number, floor: readonly RungTarget[]): number | undefined {
  const e = Number(entryHfBps);
  if (Number.isFinite(e) && e >= MIN_LADDER_ENTRY_HF * 10_000) {
    try {
      const r = ladderBpsFor(e)[rungIx];
      if (r) return r.disarmHfBps / 10_000;
    } catch {
      // the floor's ladder, as the program falls back
    }
  }
  return floor[rungIx]?.disarmHf;
}

/**
 * D29's small gap, for one source's valuation: on the record's first attempt, the Account's idle USDC covers at least
 * `TOPUP_SKIP_COVER_BPS` of the margined need and reaches the bare disarm level by Kamino's count — answered on Solana.
 * The need is sized with the keeper's own C·P·LT/D; the program judges with Kamino's HF, which the valuation lets differ
 * by up to `hfToleranceBps`, so the bare target is scaled by how far the keeper's figure sits ABOVE Kamino's.
 * (Shared by the route and its cross-check, RT-20261126-6 triage.)
 */
function hfOverstateOf(valuation: Extract<SolanaValuation, { kind: "OK" }>): number {
  const recomputedHf = (Number(valuation.collateralZec) / 1e8) * valuation.zecUsd * (valuation.liquidationThresholdBps / 10_000) / ((Number(valuation.debtUsdc) / 1e6) * (valuation.debtBorrowFactor ?? 1));
  return valuation.hf > 0 && Number.isFinite(recomputedHf) ? Math.max(1, recomputedHf / valuation.hf) : Number.POSITIVE_INFINITY;
}
function smallGapOf(valuation: Extract<SolanaValuation, { kind: "OK" }>, rung: RungTarget, needed: bigint, attempts: number): boolean {
  const overstate = hfOverstateOf(valuation);
  const bareNeeded = Number.isFinite(overstate) ? usdcNeededFor(valuation, rung.disarmHf * overstate) : needed + 1n;
  return attempts === 0 && needed > 0n && valuation.idleUsdc < needed && valuation.idleUsdc >= bareNeeded && valuation.idleUsdc * 10_000n >= needed * BigInt(TOPUP_SKIP_COVER_BPS);
}

/**
 * The level rung `rungIx` fires under on the ladder the program judges this Account by: derived from the entry HF the
 * Account recorded (`ladder_for_recorded`; the monitor's `resolveLadder` rule), the floor's below MIN_LADDER_ENTRY_HF
 * or when it cannot be derived. Undefined only for an index no ladder has. Review of RT-20261127-5: the policy plans a
 * partial repay on a wait-type refusal only when it lifts HF above this.
 */
export function rungFireHf(entryHfBps: bigint | number, rungIx: number): number | undefined {
  const e = Number(entryHfBps);
  if (Number.isFinite(e) && e >= MIN_LADDER_ENTRY_HF * 10_000) {
    try {
      const r = ladderBpsFor(e)[rungIx];
      if (r) return r.hfBps / 10_000;
    } catch {
      // the floor's ladder, as the program falls back
    }
  }
  return HF_LADDER[rungIx]?.hf;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

export class KeeperSolanaDispatcher implements SolanaDispatcher {
  private readonly now: () => Date;
  /** Records whose unresolved lost-answer burn a person was told about when the hold ended (in memory, once per process). */
  private readonly lostBurnTold = new Set<string>();
  /** RT-20261126-35 (fourth triage bypass): records whose Base burns kept failing past the stall window, told once. */
  private readonly burnsFailingTold = new Set<string>();
  /** Held records whose permanent Base refusal reached the owner (in memory): a hold's waits are uncounted (review). */
  private readonly permanentBaseTold = new Set<string>();
  constructor(private readonly d: KeeperSolanaDispatcherDeps) {
    this.now = d.now ?? (() => new Date());
  }

  /**
   * Review of RT-20261126-35 (H): ask Base where this record's lost-answer burn stands. The Base account is the one the
   * Solana Account records (the pair as the program holds it — the burn was made from it); with no burner, no search, an
   * unlinked Account or a search that throws, it is unresolved.
   */
  /** RT-20261126-35 (fifth triage bypass): how long a Base burn this process sends can still land, or null when unknown. */
  burnValidityS(): number | null {
    return this.d.baseBurner?.burnValidityS?.() ?? null;
  }

  private async searchLostBurn(record: SolanaDispatchRecord, account: PublicKey, view: UserAccountView, signal?: AbortSignal): Promise<LostBurnOutcome> {
    const baseAccount = baseAccountOf(view);
    if (!this.d.baseBurner?.searchLost) return { kind: "unresolved", why: "this process holds no Base burner that can search for it" };
    if (!baseAccount) return { kind: "unresolved", why: "the Solana Account records no Base account to search" };
    try {
      return await this.d.baseBurner.searchLost({ record, baseAccount, expectedRecipient: expectedRecipientOf(account) }, signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { kind: "unresolved", why: `the search failed: ${errMsg(e)}` };
    }
  }

  async dispatch(intent: SolanaDispatchIntent, signal?: AbortSignal): Promise<SolanaDispatchResult> {
    const { record } = intent;
    const log = this.d.log.child({ key: record.key, account: record.account });
    if (record.action === "notify") return this.notify(record, log, intent.owner);

    const account = new PublicKey(record.account);
    const rungIx = this.d.rungIndex(record.rung);
    if (rungIx === undefined) return { status: "REFUSED", permanent: true, reason: `unknown rung ${record.rung}` };
    // RT-20261126-15 (Solana twin): the record's action is its rung's — a store edit cannot turn a repay into an emergency
    // (a Base burn of the whole LP) — and a rung with no level on the ladder is never sized by the store's `disarmHf`.
    const rungAction = HF_LADDER.find((r) => r.id === record.rung)?.action;
    if (rungAction === undefined || record.action !== rungAction) {
      return { status: "REFUSED", permanent: true, reason: `the record's action "${record.action}" is not its rung's (${record.rung} acts "${rungAction ?? "nothing: not on the ladder"}") — the keeper store was edited, or written by another build; nothing is done on it` };
    }
    // 1. Re-value now.
    const view = await this.readUserAccount(account, signal);
    if (!view) return { status: "REFUSED", permanent: true, reason: "account no longer exists on chain" };
    // Review of RT-20261126-35 (H): TRACKING a burn whose send answer was lost is decoupled from ACTING. Its search runs
    // first, on every route (the bridge, the single-chain path, a healthy account), and needs no grant, recipient or
    // factory read. Landed: adopted as the crossing, nothing else done. Proven not sent: the record is an ordinary one.
    // Unresolved: inside the stall window only what cannot duplicate the burn goes on Solana — a repay from the
    // Account's own USDC — and the rest WAITS (not counted); past it, the Solana side acts in full and a person is told.
    let lostHold: string | null = null;
    // Unresolved past the window: the Base leg is not taken again (its own nonce guard would wait on a burn stuck in the
    // pool for as long as it stays stuck — fresh-eyes review, H1); the rung is answered on Solana.
    let lostPast: string | null = null;
    if (lostBurnOf(record)) {
      const found = await this.searchLostBurn(record, account, view, signal);
      if (found.kind === "landed") {
        log.warn("an earlier Base burn of this record landed though its send answer was lost — adopted as the crossing, nothing else done", { sentNonce: record.sentNonce, burnTxHash: found.result.status === "SENT" ? found.result.txHash : undefined });
        return this.mapBurn(found.result);
      }
      if (found.kind === "not-sent") {
        log.warn("no Base burn of this record left under its persisted nonce — answered as an ordinary record", { sentNonce: record.sentNonce, why: found.why });
        await intent.onLostBurnResolved?.(found.why).catch((e: unknown) => log.warn("could not clear the record's lost-burn state (it is searched again next time)", { error: errMsg(e) }));
      } else {
        const holdS = this.d.bridgeStallS ?? 1800;
        const ageS = lostBurnAgeS(record, this.now().getTime(), { stallS: holdS, validityS: this.burnValidityS() });
        if (ageS < holdS) {
          lostHold = `a Base burn of this record may be out under nonce ${record.sentNonce} (its send answer was lost) and is not found yet: ${found.why} — held ${ageS} s of the ${holdS} s stall window`;
          log.warn("a Base burn of this record may be out and is not resolved — only a repay from the Account's own USDC may go on Solana meanwhile", { sentNonce: record.sentNonce, ageS, holdS, why: found.why });
        } else {
          lostPast = `a Base burn of this record may be out under nonce ${record.sentNonce} and is still not found after ${ageS} s (${found.why}) — the Base leg is not taken again; the rung is answered on Solana`;
          log.error("a Base burn of this record may be out and is still unresolved past the stall window — the Solana side acts in full; if it lands, its USDC is burned and NOT delivered", { sentNonce: record.sentNonce, ageS, holdS, why: found.why });
          if (!this.lostBurnTold.has(record.key)) {
            this.lostBurnTold.add(record.key);
            await this.d.notifier
              ?.deliver(eventNow({ kind: "escalation", severity: "critical", account: record.account, owner: intent.owner, rung: record.rung, action: record.action, hf: record.hf, key: record.key, reasons: [`a Base burn of ${record.key} may be out under the keeper's Base nonce ${record.sentNonce} and is still not found after ${ageS} s (${found.why}); the rung is answered on Solana now. If that burn lands, its USDC is burned on Base and NOT delivered — look for the keeper's transaction at that nonce and deliver it by hand from the burn hash (CROSSCHAIN-RUNBOOK §3)`], detail: { chain: "base", leg: "cross-chain" } }, this.now))
              .catch((e: unknown) => log.warn("could not tell a person about the unresolved burn", { error: errMsg(e) }));
          }
        }
      }
    }
    // The disarm level is the ACCOUNT's, on the ladder it records NOW (RT-20261126-36, Solana twin): the entry HF the
    // program judges `keeper_protect` by is re-recorded by an owner repay or withdraw (D9), so a record resumed after one
    // must not be sized and judged by the level stored when it fired. The stored level only when no ladder derives.
    const disarmNow = rungDisarmHf(view.entryHfBps, rungIx, this.d.rungs);
    if (disarmNow === undefined) return { status: "REFUSED", permanent: true, reason: `rung ${record.rung} has no disarm level on the ladder — the store's own level is not taken on trust` };
    const rung: RungTarget = { id: rungIx, disarmHf: disarmNow };
    if (record.disarmHf !== undefined && disarmNow !== undefined && disarmNow !== record.disarmHf) {
      log.warn("the Account's ladder moved since this rung fired — judged and sized on the ladder it records now (RT-20261126-36)", { storedDisarmHf: record.disarmHf, disarmHfNow: disarmNow });
    }
    rung.fireHf = rungFireHf(view.entryHfBps, rungIx);
    const snap = await this.d.reader.snapshot(account, view, this.d.keeper.publicKey, signal);
    const valuation: SolanaValuation = evaluateSolana(snap, this.d.valuationParams);
    // A record still tracking an unresolved burn is not ended while it may yet be found (its search runs again next time).
    if (valuation.kind === "NO_DEBT") return lostHold ? { status: "REFUSED", waiting: true, reason: `${lostHold}; no debt left to protect — kept until the burn is found or the window ends` } : { status: "SUPERSEDED", reason: "no debt left to protect" };
    if (valuation.kind === "UNKNOWN") return { status: "FAILED", error: `valuation UNKNOWN before send: ${valuation.reasons.join("; ")}` };
    if (!(valuation.hf < rung.disarmHf)) {
      const why = `HF ${valuation.hf.toFixed(4)} already at or above the disarm level ${rung.disarmHf}`;
      return lostHold ? { status: "REFUSED", waiting: true, reason: `${lostHold}; ${why} — kept until the burn is found or the window ends` } : { status: "SUPERSEDED", reason: why };
    }

    // 2. The grant as the program will judge it.
    const grant = await this.d.reader.readGrant(account, this.d.keeper.publicKey, signal);
    if (!grant) return { status: "REFUSED", permanent: true, reason: "no grant for this keeper on this account" };
    const rem = grantRemaining(grant, view.grantEpoch, snap.nowS);
    intent.onGrantRead?.({ live: rem.live, expiry: Number(grant.expiryTs), repayLeft: rem.repayLeft, sellLeft: rem.sellLeft, allowedRungs: grant.allowedRungs });
    if (!rem.live) return { status: "REFUSED", permanent: true, reason: "grant is not live (expired, revoked, or an older epoch)" };

    // 3. The pair, and which way this rung goes (A5.2, §14.7): rung 2 always on Solana; rungs 3–4 over the
    //    bridge for a linked pair with a burner and no burn already in flight; otherwise the single-chain path.
    const pair = this.d.pair ? await this.d.pair.read(account, view, signal) : unreadPair(account, view);
    intent.onPairRead?.(pair);
    const target = rung.disarmHf * (1 + this.d.planMarginBps / 10_000);
    const needed = usdcNeededFor(valuation, target);
    // D29 (founder 2026-11-29): a gap the keeper's margin alone opens is not worth a crossing or a sale. First attempt
    // only: a margin-less repay the program then refuses (interest accrued since the read) costs one tick, and the
    // retry takes today's route — never an unanswered rung.
    // The need is sized with the keeper's own C·P·LT/D; the program judges with Kamino's HF (`valuation.hf`), which
    // the valuation lets differ by up to `hfToleranceBps`. Without the margin to absorb that, the bare target is
    // scaled by how far the keeper's figure sits ABOVE Kamino's (review of the D29 change), so a repay sized here
    // still lands at disarm by Kamino's own count.
    const overstate = hfOverstateOf(valuation);
    const smallGap = smallGapOf(valuation, rung, needed, record.attempts);
    let decision = bridgeDecision({
      action: record.action,
      status: pair.status,
      // Next up 54 (AUDIT-2026-11-26, sixth hunt): a burn is only worth sending if its delivery can be — with no
      // CCTP_LOOKUP_TABLE set, the single-chain path answers instead. (A set table this cluster does not hold is
      // refused at delivery, and 46dae23 keeps that crossing open; reading it here would add a read per routed rung.)
      burnerAvailable: !!this.d.baseBurner && !!this.d.cctpLookupTable,
      inFlightAgeS: intent.inFlightAgeS ?? null,
      stallS: this.d.bridgeStallS ?? 1800,
      // What makes the five-step sequence end: once a delivery has landed, the Account's own USDC covers the
      // need and this rung is answered by the Solana repay instead of a second burn (§14.6, step 5).
      idleCoversNeed: valuation.idleUsdc >= needed,
      smallGap,
    });
    // Fresh-eyes review (H1): unresolved past the window, the Base leg is not taken again — its own nonce guard would wait on
    // a burn stuck in the pool for as long as it stays stuck, holding the last resort; the rung is answered on Solana.
    let baseRefusal: string | undefined;
    if (lostPast && decision.route === "bridge") {
      decision = { route: "solana", reason: lostPast };
      baseRefusal = lostPast;
    }
    // RT-20261126-35 (fourth triage bypass): this record's Base burns have kept failing (lost, reverted, re-sent) for the
    // whole stall window since its FIRST one, and none landed: the last resort is not bridged for ever — it goes on Solana
    // in full (the reserve or the keeper-funded sale), and a person is told once.
    const firstAt = record.firstSentAt ? Date.parse(record.firstSentAt) : NaN;
    const failingS = Number.isFinite(firstAt) ? Math.floor((this.now().getTime() - firstAt) / 1000) : null;
    // Fifth triage bypass: no burn is sent from the window's end, so a held burn's own validity bounds the hold above —
    // it ends by first burn + stall window + one burn's validity at the latest.
    if (decision.route === "bridge" && !record.bridge && failingS !== null && failingS >= (this.d.bridgeStallS ?? 1800)) {
      const why = `this record's Base burns have not landed in ${failingS} s since its first one (stall window ${this.d.bridgeStallS ?? 1800} s) — the Base leg is not taken again; the rung is answered on Solana`;
      decision = { route: "solana", reason: why };
      baseRefusal = why;
      log.error("the Base burns of this record keep failing past the stall window — the rung is answered on Solana in full", { failingS, sentNonce: record.sentNonce ?? null });
      if (!this.burnsFailingTold.has(record.key)) {
        this.burnsFailingTold.add(record.key);
        await this.d.notifier
          ?.deliver(eventNow({ kind: "escalation", severity: "critical", account: record.account, owner: intent.owner, rung: record.rung, action: record.action, hf: record.hf, key: record.key, reasons: [`the keeper's Base burns for ${record.key} have not landed in ${failingS} s since the first one (each lost, reverted or re-sent); the rung is answered on Solana now — check the keeper's Base RPC`], detail: { chain: "base", leg: "cross-chain" } }, this.now))
          .catch((e: unknown) => log.warn("could not tell a person about the failing burns", { error: errMsg(e) }));
      }
    }
    log.info("route", { route: decision.route, reason: decision.reason, pair: pair.status, baseAccount: pair.baseAccount });
    if (decision.route === "wait") return { status: "REFUSED", waiting: true, reason: decision.reason };
    // What the Base leg said when it would not act, carried onto whatever the Solana path then does (declared above).
    // Next up 37 (review, L-1): closing the Base LP and burning home is irreversible; it is not done on a price klend's
    // own TWAP check rejects (the sign of a moved spot). With a check clear the rung goes the Solana way — a repay from
    // idle USDC, or a wait — exactly as a sale is held.
    // Gated on the ZEC reserve's checks alone: what the burn brings home ends in a plain repay, which a USDC TWAP that
    // lags does not stop (review of Next up 133, M — `saleAllowed` now also carries the USDC reserve's).
    if (decision.route === "bridge" && !valuation.zecChecksWhole) {
      baseRefusal = "the Base leg waits while a klend price check on the ZEC reserve is clear (its TWAP lags spot)";
      log.warn("bridge held: a klend price check is clear on the ZEC reserve", { route: decision.route });
    }
    // RT-20261126-6 (Next up 43): the route and the need above came from ONE Solana RPC. Before the irreversible Base leg,
    // a second, independently operated source must value the account the same way; otherwise the Solana path answers
    // (the program judges that against the chain itself).
    let crossChecked: { needed: bigint } | { refusal: string } | null = null;
    if (decision.route === "bridge" && pair.baseAccount && valuation.zecChecksWhole && needed > 0n && (grant.allowedRungs & (1 << rungIx)) !== 0) {
      crossChecked = await this.crossCheckBurn(account, view, valuation, rung, rungIx, target, grant, record, signal);
      if ("refusal" in crossChecked) {
        baseRefusal = `the Base leg is not taken on one Solana source's word: ${crossChecked.refusal}`;
        log.warn("bridge held: the second Solana source does not confirm the rung (RT-20261126-6)", { reason: crossChecked.refusal });
      }
    }
    if (decision.route === "bridge" && pair.baseAccount && valuation.zecChecksWhole && !(crossChecked && "refusal" in crossChecked)) {
      if (needed === 0n) return { status: "SUPERSEDED", reason: "nothing is needed to reach the disarm level" };
      // The owner's per-rung consent lives on the Solana grant (`allowed_rungs`); the Base grant has no rung
      // mask. A rung the owner excluded is not taken on Base either (AUDIT-2026-09-25 CC-3).
      if ((grant.allowedRungs & (1 << rungIx)) === 0) return { status: "REFUSED", permanent: true, reason: `rung ${rungIx} not allowed by the grant — the Base leg is not taken for a rung the owner excluded` };
      // The smaller of the two sources' needs: the irreversible leg never burns more than either one sees.
      const usdcNeeded = crossChecked && "needed" in crossChecked && crossChecked.needed < needed ? crossChecked.needed : needed;
      const r = await this.d.baseBurner!.dispatch(
        { record, baseAccount: pair.baseAccount, expectedRecipient: pair.expectedRecipient, usdcNeeded, action: record.action === "emergency-unwind" ? "burn-emergency" : "burn-derisk", persistBeforeSend: intent.persistBeforeBurn, persistVersions: intent.persistBaseVersions, ...(intent.sendByMs !== undefined ? { sendByMs: intent.sendByMs } : {}) },
        signal
      );
      if (r.status !== "REFUSED") return this.mapBurn(r);
      // The Base leg cannot act (no grant, a half-link, unreadable LP state, Circle's schedule outside the
      // policy…): the reserve and the keeper-funded sale are what stand in for it, THIS tick, inside the Solana
      // grant — not a record that retries the same refusal until the attempt cap while the position sits
      // unprotected (AUDIT-2026-09-25 CC-2). A FAILED Base send is different: it may have gone out, and the
      // persisted nonce and the receipt settle it before anything else acts.
      baseRefusal = `Base leg refused${r.permanent ? " (permanent — the owner must act)" : ""}: ${r.reason}`;
      log[r.permanent ? "error" : "warn"]("the Base leg refused — the single-chain path answers this rung", { reason: r.reason, permanent: r.permanent ?? false });
      // A permanent Base refusal is one only the owner can clear (a missing burn grant, a half-link). It used to
      // reach a person only if the Solana path ALSO refused permanently; when Solana covered the rung it lived on
      // the record's note alone (backlog O-10). Told once per record: on its first attempt, or the first time it is
      // seen on a held record (one held on a lost-answer burn, review of RT-20261126-35, is never on attempt 0, and its
      // waits are uncounted — so it is told once per process, not on every wait).
      const heldFirst = lostBurnOf(record) && !this.permanentBaseTold.has(record.key);
      if (r.permanent && (record.attempts === 0 || heldFirst)) {
        if (heldFirst) this.permanentBaseTold.add(record.key);
        await this.d.notifier
          ?.deliver(eventNow({ kind: "grant-misconfigured", severity: "critical", account: record.account, owner: intent.owner, rung: record.rung, action: record.action, hf: record.hf, key: record.key, reasons: [baseRefusal], detail: { chain: "base", leg: "cross-chain" } }, this.now))
          .catch((e: unknown) => log.warn("could not tell the owner about the Base refusal", { error: e instanceof Error ? e.message : String(e) }));
      }
    }

    // RT-20261127-2: the oracle accounts each reserve's own config names, read fresh before planning: the program
    // refuses OracleAccountMissing by name if one is absent (a stale read costs one transient FAILED, never a lock),
    // and refuses a keeper SALE while the ZEC reserve has any oracle besides its Scope feed (SaleOracleNotScopeOnly),
    // so the plan must not offer one then (fresh-eyes review of the keeper commit).
    let oracles;
    try {
      oracles = await withDeadline("readReserveOracles", this.d.confirmTimeoutMs, signal, () => readReserveOracles(this.d.connection, this.d.commitment ?? "confirmed"));
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { status: "FAILED", error: `the reserves' oracle settings could not be read: ${e instanceof Error ? e.message : String(e)}` };
    }
    const saleOraclesOk = oracles.zec.slice(0, 3).every((k) => oracleIsNone(k));

    // 4. Size the Solana action.
    const keeperUsdcBalance = await this.d.reader.tokenBalance(this.d.keeper.publicKey, PK.usdcMint, signal);
    // Review of RT-20261126-35 (H): while a lost-answer burn is unresolved, nothing the burn's USDC would also do — no
    // keeper-funded sale; only the Account's own USDC, which no later delivery can make twice.
    const keeperUsdc = lostHold ? 0n : keeperUsdcBalance < this.d.keeperMaxSaleUsdc ? keeperUsdcBalance : this.d.keeperMaxSaleUsdc;
    const plan = planProtect({
      valuation,
      rung,
      grant: { live: rem.live, allowedRungs: grant.allowedRungs, repayLeft: rem.repayLeft, sellLeft: rem.sellLeft, sellAllowed: !lostHold && grant.sellZecPerPeriod > 0n && saleOraclesOk, ...(lostHold ? { noSaleWhy: "a Base burn of this record may still be out (held until it can no longer land)" } : {}), maxSellSlippageBps: grant.maxSellSlippageBps },
      keeperUsdc,
      saleDiscountBps: this.d.saleDiscountBps,
      marginBps: this.d.planMarginBps,
      // Only when this tick routed on Solana because of the small gap (not after a refused Base leg).
      marginless: smallGap && decision.route === "solana",
      hfOverstate: overstate,
    });
    if (plan.kind === "refused") {
      const why = !saleOraclesOk && grant.sellZecPerPeriod > 0n
        ? `Kamino prices the ZEC reserve with an oracle besides its Scope feed, so the program refuses a keeper sale (SaleOracleNotScopeOnly) and only a repay can be offered: ${plan.reason}`
        : plan.reason;
      const reason = baseRefusal ? `${baseRefusal}; then on Solana: ${why}` : why;
      // Held, not counted, while the burn is unresolved — unless only the owner can clear it.
      if (lostHold && !plan.permanent) return { status: "REFUSED", waiting: true, reason: `${lostHold}; ${reason}` };
      // RT-20261203-2: a refusal that only waits for state (klend's checks, Kamino's cap, the sell budget's period)
      // carries `waiting`; the monitor then neither charges it an attempt nor abandons the rung.
      return { status: "REFUSED", permanent: plan.permanent, reason, ...(plan.waiting ? { waiting: true } : {}) };
    }
    if (lostHold && (plan.keeperUsdcIn > 0n || plan.sellZec > 0n)) return { status: "REFUSED", waiting: true, reason: `${lostHold}; ${baseRefusal ? `${baseRefusal}; ` : ""}the plan needs the keeper's USDC or a sale (${plan.kind})` };
    log.info("plan", { kind: plan.kind, repayUsdc: plan.repayUsdc.toString(), keeperUsdcIn: plan.keeperUsdcIn.toString(), sellZec: plan.sellZec.toString(), expectedHf: plan.expectedHf.toFixed(4), note: plan.note, afterBaseRefusal: baseRefusal ?? null });

    // 4. Build, sign, simulate, persist, send, confirm.
    // RT-20261124-27: both reserves' farms, read fresh before every dispatch. The monitor raises the alert once per
    // change (announceFarms); here it is only logged at info. A missing user state is created first, in its own
    // transaction (klend's permissionless init, the keeper pays the rent).
    const obligation = obligationPda(account);
    let farms;
    try {
      farms = await withDeadline("readObligationFarms", this.d.confirmTimeoutMs, signal, () => readObligationFarms(this.d.connection, obligation, this.d.commitment ?? "confirmed"));
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { status: "FAILED", error: `the reserves' farm settings could not be read: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (anyFarm(farms)) log.info("passing the Kamino farm accounts (RT-20261124-27)", { zecFarm: farms.zec.farm?.toBase58() ?? null, usdcFarm: farms.usdc.farm?.toBase58() ?? null });
    const keys = {
      program: this.d.programId,
      keeper: this.d.keeper.publicKey,
      account,
      grant: grantPda(this.d.programId, account, this.d.keeper.publicKey),
      obligation,
      accountZec: ata(account, PK.zecMint),
      accountUsdc: ata(account, PK.usdcMint),
      keeperUsdc: ata(this.d.keeper.publicKey, PK.usdcMint),
      keeperZec: ata(this.d.keeper.publicKey, PK.zecMint),
      farms,
      oracles,
    };
    const farmInit = { payer: this.d.keeper.publicKey, account, obligation };
    // A missing farm user state is created by klend's permissionless init in its OWN transaction, before the protect:
    // the protect carrying both inits is over the legacy size limit (1,308 > 1,232 bytes, measured on localnet), so
    // inlining them would stop the keeper exactly on its first rung after Kamino switches farms on (RT-20261124-27).
    const inits = [
      ...initFarmIxs(farms.usdc, { ...farmInit, reserve: PK.usdcReserve, mode: FARM_MODE.debt }),
      ...initFarmIxs(farms.zec, { ...farmInit, reserve: PK.zecReserve, mode: FARM_MODE.collateral }),
    ];
    if (inits.length > 0) {
      const itx = new Transaction().add(...inits);
      const ib = await withDeadline("getLatestBlockhash", this.d.confirmTimeoutMs, signal, () => this.d.connection.getLatestBlockhash(this.d.commitment ?? "confirmed"));
      itx.recentBlockhash = ib.blockhash;
      itx.feePayer = this.d.keeper.publicKey;
      itx.sign(this.d.keeper);
      const isig = itx.signatures[0]?.signature ? bs58(itx.signatures[0].signature) : null;
      if (!isig) return { status: "FAILED", error: "could not sign the farm user-state creation" };
      try {
        await withDeadline("sendAndConfirm farm init", this.d.confirmTimeoutMs, signal, () =>
          sendAndConfirmRawTransaction(this.d.connection, itx.serialize(), { signature: isig, blockhash: ib.blockhash, lastValidBlockHeight: ib.lastValidBlockHeight }, { commitment: this.d.commitment ?? "confirmed" })
        );
        log.info("created the obligation's Kamino farm user state(s) before the protect", { signature: isig, count: inits.length });
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        // The init is permissionless: someone else may have created the state between our read and our send (then
        // klend refuses ours). Re-read; if every state the protect needs now exists, go on — never stall on that.
        const again = await withDeadline("readObligationFarms", this.d.confirmTimeoutMs, signal, () => readObligationFarms(this.d.connection, obligation, this.d.commitment ?? "confirmed")).catch(() => null);
        const ready = (s: typeof farms.zec) => s.farm === null || s.userExists;
        if (!again || !ready(again.zec) || !ready(again.usdc)) {
          return { status: "FAILED", error: `the obligation's farm user state could not be created first: ${errMsg(e)}` };
        }
        log.info("the farm user state(s) already exist (created by someone else) — going on", { error: errMsg(e) });
      }
    }
    // keeper_protect names the keeper's own USDC and ZEC token accounts on EVERY call (a repay-only one too), so a
    // missing one would refuse the rung by account check. Create what is missing first, in its own transaction —
    // never inside the protect, which has under 100 bytes to spare with both farms on (RT-20261124-19).
    const ownAtas = [
      { mint: PK.usdcMint, address: keys.keeperUsdc },
      { mint: PK.zecMint, address: keys.keeperZec },
    ];
    const missing = [];
    for (const a of ownAtas) {
      const info = await withDeadline("getAccountInfo keeper token account", this.d.confirmTimeoutMs, signal, () => this.d.connection.getAccountInfo(a.address, this.d.commitment ?? "confirmed")).catch((e) => {
        if (e instanceof AbortedError) throw e;
        return undefined; // unreadable: create idempotently anyway — a no-op when it exists
      });
      // Present only if it IS that token account: owned by the token program, SPL-sized, this mint, this keeper.
      // Anyone can pre-fund an ATA address with lamports (a System-owned, empty account), and taking that for the
      // account would skip the create and fail every protect for good; the ATA program's create handles a
      // pre-funded address (review of the RT-20261124-19 fix).
      const isTheTokenAccount =
        !!info &&
        info.owner.equals(PK.tokenProgram) &&
        info.data.length >= 165 &&
        new PublicKey(info.data.subarray(0, 32)).equals(a.mint) &&
        new PublicKey(info.data.subarray(32, 64)).equals(this.d.keeper.publicKey);
      if (!isTheTokenAccount) missing.push(a);
    }
    if (missing.length > 0) {
      const atx = new Transaction().add(...missing.map((a) => ixCreateAtaIdempotent(this.d.keeper.publicKey, this.d.keeper.publicKey, a.mint)));
      const ab = await withDeadline("getLatestBlockhash", this.d.confirmTimeoutMs, signal, () => this.d.connection.getLatestBlockhash(this.d.commitment ?? "confirmed"));
      atx.recentBlockhash = ab.blockhash;
      atx.feePayer = this.d.keeper.publicKey;
      atx.sign(this.d.keeper);
      const asig = atx.signatures[0]?.signature ? bs58(atx.signatures[0].signature) : null;
      if (!asig) return { status: "FAILED", error: "could not sign the keeper's token-account creation" };
      try {
        await withDeadline("sendAndConfirm keeper token accounts", this.d.confirmTimeoutMs, signal, () =>
          sendAndConfirmRawTransaction(this.d.connection, atx.serialize(), { signature: asig, blockhash: ab.blockhash, lastValidBlockHeight: ab.lastValidBlockHeight }, { commitment: this.d.commitment ?? "confirmed" })
        );
        log.info("created the keeper's own token account(s) the protect names", { signature: asig, mints: missing.map((a) => a.mint.toBase58()) });
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { status: "FAILED", error: `the keeper's own token account(s) could not be created first: ${errMsg(e)}` };
      }
    }
    // The program pulls the keeper's payment itself (AUDIT-2026-11-16 S-PA): no transfer instruction precedes it.
    const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ixKeeperProtect(keys, plan.rungId, plan.kind === "repay-only" && plan.repayAll ? REPAY_ALL_IDLE : plan.repayUsdc, plan.sellZec, plan.keeperUsdcIn)];
    const { blockhash, lastValidBlockHeight } = await withDeadline("getLatestBlockhash", this.d.confirmTimeoutMs, signal, () => this.d.connection.getLatestBlockhash(this.d.commitment ?? "confirmed"));
    const built = await this.protectTransaction(ixs, blockhash, log, signal);
    if ("error" in built) return { status: "FAILED", error: built.error };
    const { signature, raw, v0 } = built;

    let sim: Awaited<ReturnType<typeof built.simulate>>;
    try {
      sim = await withDeadline("simulateTransaction", this.d.confirmTimeoutMs, signal, () => built.simulate());
    } catch (e) {
      if (e instanceof AbortedError || !v0) throw e;
      // A node refuses a v0 transaction over a closed or changed table as an RPC error, not a simulation result.
      this.dropChainCaches(log, "a v0 keeper_protect's simulation was refused");
      return { status: "FAILED", error: `the v0 keeper_protect could not be simulated over the lookup table (re-read next tick): ${errMsg(e)}` };
    }
    if (sim.value.err) {
      // A v0 protect rides the cached table: if that is what changed (extended, closed), re-read it next tick.
      if (v0) this.dropChainCaches(log, "a v0 keeper_protect's simulation failed");
      const name = anchorErrorName(sim.value.logs, this.d.idlErrors);
      const detail = `${name ?? JSON.stringify(sim.value.err)}: ${(sim.value.logs ?? []).filter((l) => /Error|failed/.test(l)).slice(-2).join(" | ")}`;
      if (name && PERMANENT_REFUSALS.has(name)) return { status: "REFUSED", permanent: true, reason: detail };
      if (name && SUPERSEDING.has(name)) return { status: "SUPERSEDED", reason: detail };
      // RT-20261203-15 (the RT-20261203-2 class): the program's budget counters reset when the grant's period rolls
      // (`grantRemaining`), so a plan that lost the race to another spender is a WAIT. The monitor then neither charges
      // it an attempt nor abandons the rung, which acts once the budget is back.
      if (name === "RepayBudgetExceeded" || name === "SellBudgetExceeded") return { status: "REFUSED", permanent: false, waiting: true, reason: `${detail} — the grant's budget is spent until its period rolls; re-planned then` };
      // Review of RT-20261127-15: the program bounds a DISCOUNTED sale, judged at the Scope price when it runs. A keeper
      // that pays the Scope price it read (no discount configured) meets these two only when that price rose after its
      // read: the world moved, not the keeper. A wait, re-sized at the next read — not an attempt counted toward
      // abandoning a non-last-resort rung.
      if ((name === "SaleNotNeeded" || name === "SaleTooLarge") && plan.kind === "sale" && this.d.saleDiscountBps === 0) {
        return { status: "REFUSED", permanent: false, waiting: true, reason: `${detail} — the keeper pays the Scope price it read; that price rose before the instruction ran, so the program judged the sale discounted. Re-sized at the next read` };
      }
      return { status: "FAILED", error: `simulation refused: ${detail}` };
    }

    if (intent.persistBeforeSend) await intent.persistBeforeSend({ signature, plan });
    try {
      await withDeadline("sendAndConfirm", this.d.confirmTimeoutMs, signal, () =>
        sendAndConfirmRawTransaction(this.d.connection, raw, { signature, blockhash, lastValidBlockHeight }, { commitment: this.d.commitment ?? "confirmed", skipPreflight: true })
      );
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      // It may still land: leave SENT for confirm() to settle.
      log.warn("sent, confirmation not seen inside the deadline", { signature, error: errMsg(e), afterBaseRefusal: baseRefusal ?? null });
      return { status: "SENT", signature };
    }
    log.info("confirmed", { signature });
    let note: string | undefined;
    if (plan.sellZec > 0n) note = `the ZEC this sale released was paid into the keeper's own ZEC account ${keys.keeperZec.toBase58()} in the same instruction`;
    if (baseRefusal) note = `${baseRefusal}; answered on Solana${note ? ` (${note})` : ""}`;
    return { status: "CONFIRMED", signature, note };
  }

  /** A Base result in the Solana record's terms: the Base hash rides in `signature`, the bridge info beside it. */
  private mapBurn(r: BurnResult): SolanaDispatchResult {
    switch (r.status) {
      case "SENT":
        return { status: "SENT", signature: r.txHash, bridge: r.bridge };
      case "CONFIRMED":
        return { status: "CONFIRMED", signature: r.txHash, note: r.note, bridge: r.bridge };
      case "REFUSED":
        return { status: "REFUSED", reason: `Base burn: ${r.reason}`, permanent: r.permanent };
      case "FAILED":
        // RT-20261126-33 (Solana twin): a Base failure only time clears (`waiting`: the replay guard's send still unmined
        // under the persisted nonce, a dropped or replaced send) is a WAIT on the Solana record — REFUSED waiting, which the
        // monitor neither counts nor answers on Solana meanwhile. Not FAILED waiting: on the Solana monitor that is the
        // observe-only "left for a keeper" marker.
        if (r.waiting && !r.permanent) return { status: "REFUSED", waiting: true, reason: `Base burn: ${r.error}` };
        return { status: "FAILED", error: `Base burn: ${r.error}`, permanent: r.permanent }; // Next up 50: a burn that burned nothing is final
      case "SUPERSEDED":
        return { status: "SUPERSEDED", reason: `Base burn: ${r.reason}` };
      case "NOTIFIED":
        return { status: "NOTIFIED" };
      case "LOGGED_ONLY":
        return { status: "LOGGED_ONLY", reason: r.reason };
    }
  }

  /**
   * Drive a cross-chain rung one stage per call (`SOLANA-ARCHITECTURE.md` §14.6): the monitor re-enters a SENT
   * record every tick, so each stage is resumable and a crash between any two of them loses nothing.
   *
   *   burn-sent      → the Base receipt, which yields the nonce and the message bytes
   *   burn-confirmed → Circle's attestation (pending and not-found are waits, never failures)
   *   attested       → the delivery on Solana; a nonce Circle already recorded means someone else delivered it
   *   delivered      → done as a bridge; the rung then fires again and the Solana repay answers it
   */
  private async advanceBridge(record: SolanaDispatchRecord, signal?: AbortSignal, opts?: { persistBaseVersions?: PersistSentVersions }): Promise<SolanaDispatchResult> {
    const b = record.bridge!;
    const log = this.d.log.child({ key: record.key, account: record.account, stage: b.stage });

    if (b.stage === "burn-sent") {
      if (!this.d.baseBurner) return { status: "FAILED", error: "a Base burn record with no Base burner to confirm it" };
      const r = await this.d.baseBurner.confirm(record, signal, { persistVersions: opts?.persistBaseVersions });
      if (r.status === "FAILED" && r.notSent) {
        // RT-20261126-28 / a burn replaced by the safe head: nothing left Base, so nothing is undelivered. The crossing is
        // closed; a final revert stays permanent (Next up 50's rule: the rung ends), anything else an ordinary failure.
        return { status: "FAILED", error: `the Base burn ${b.burnTxHash} never left Base (${r.error}) — the crossing is closed; the rung may be answered again`, endCrossing: true, ...(r.permanent ? { permanent: true } : {}) };
      }
      if (r.status === "FAILED" && r.waiting) {
        // A burn the node does not hold, not yet proven gone by the safe head (review of Next up 42, H1): it may still
        // mine. The crossing stays open and waits — not an attempt — and past the stall window the rung takes the
        // single-chain path (bridgeDecision), never a second burn while this one might land.
        log.warn("the Base burn is not in the node's pool and not proven gone — the crossing waits", { error: r.error });
        return { status: "SENT", signature: b.burnTxHash, bridge: b };
      }
      if (r.status !== "CONFIRMED" || !r.bridge) return this.mapBurn(r);
      // The burn landed; the message still has to be attested and delivered, so the record stays open.
      log.info("burn confirmed on Base — waiting on Circle", { nonce: r.bridge.nonce, amount: r.bridge.amountUsdc });
      // RT-20261126-30 (triage bypass): the confirmed burn's note — a leg the router KEPT unsold (KeeperLegKept), so only
      // the USDC crossed — rides on this result; the monitor stores and emits it. This transition happens once per
      // crossing, so the owner is told once.
      return { status: "SENT", signature: b.burnTxHash, bridge: { ...r.bridge, stage: "burn-confirmed" }, ...(r.note ? { note: r.note } : {}) };
    }

    if (b.stage === "burn-confirmed") {
      if (!this.d.attestation) return { status: "SENT", signature: b.burnTxHash, bridge: b };
      if (!b.recipient) return { status: "FAILED", error: "a confirmed burn with no recipient on the record — cannot ask Circle for it" };
      // RT-20261124-14: a V2 burn's source nonce is empty (Iris assigns it at attestation), so a record with no nonce is
      // looked up by its burn transaction and matched on every field the burn itself set; the attested nonce is adopted.
      if (!b.nonce && !b.messageHex) return { status: "FAILED", error: "a confirmed burn with neither a nonce nor its source message on the record — cannot ask Circle for it" };
      const expect = { ...(b.nonce ? { nonce: b.nonce as `0x${string}` } : { sourceMessageHex: b.messageHex as `0x${string}` }), mintRecipient: b.recipient as `0x${string}`, amount: BigInt(b.amountUsdc), destinationDomain: CCTP_DOMAINS.solana };
      const att = b.nonce ? await this.d.attestation.byNonce(CCTP_DOMAINS.base, b.nonce, expect, signal) : await this.d.attestation.byTx(CCTP_DOMAINS.base, b.burnTxHash, expect, signal);
      if (att.kind === "mismatch") {
        // PERMANENT — but not on one answer (AUDIT-2026-11-22, hardening). Circle's service is deterministic
        // about a nonce, so a message that really is not our burn will be the answer every time, and re-asking
        // for ever is noise in front of the one line a person has to see. But ending the rung is not free:
        // the record is abandoned with a burn in flight, and the next tick answers the same low health with
        // a SECOND burn. A single wrong answer — an indexer returning a neighbour's row, a response altered
        // on the way — must not be able to buy that. So the answer has to repeat on consecutive asks, each
        // counted on the record; nothing is delivered meanwhile (a mismatch never reaches `deliver`).
        const seen = (b.attestationMismatches ?? 0) + 1;
        if (seen >= ATTESTATION_MISMATCH_LIMIT) {
          return { status: "FAILED", error: `Circle's message is not the burn we made (${seen} consecutive answers): ${att.why}`, permanent: true };
        }
        log.error("attestation mismatch — not delivering; asking again before ending the rung", { why: att.why, seen, limit: ATTESTATION_MISMATCH_LIMIT });
        return { status: "SENT", signature: b.burnTxHash, bridge: { ...b, attestationMismatches: seen } };
      }
      // Any answer that is not a mismatch breaks the run — except "unreachable", which is no answer at all.
      const cleared = att.kind === "unavailable" || b.attestationMismatches === undefined ? b : (({ attestationMismatches: _n, ...rest }) => rest)(b);
      if (att.kind !== "complete") {
        const why = att.kind === "pending" ? `Circle has not attested it yet (${att.status}${att.delayReason ? `: ${att.delayReason}` : ""})` : att.kind === "not-found" ? "Circle has not indexed the burn yet" : att.why;
        log.info("waiting on the attestation", { why });
        return { status: "SENT", signature: b.burnTxHash, bridge: cleared };
      }
      log.info("attested — delivering", { deliveredAmount: att.deliveredAmount.toString(), feeExecuted: att.feeExecuted.toString() });
      // RT-20261124-14: a burn found by its transaction adopts the nonce Circle assigned (the one it is delivered under).
      const nonce = cleared.nonce ?? (("0x" + Buffer.from(att.message.nonce).toString("hex")) as `0x${string}`);
      const attested = { ...cleared, stage: "attested" as const, nonce, messageHex: att.messageHex, attestationHex: att.attestationHex, deliveredAmountUsdc: att.deliveredAmount.toString() };
      return this.deliver(record, attested, signal);
    }

    if (b.stage === "attested") return this.deliver(record, b, signal);

    return { status: "CONFIRMED", signature: b.deliveryTx ?? b.burnTxHash, note: `delivered ${b.deliveredAmountUsdc ?? b.amountUsdc} USDC on Solana; the repay is the next rung firing`, bridge: b };
  }

  /**
   * RT-20261126-29: an attested message past its expiration slot can never be delivered as it is. Ask Circle to re-attest
   * it by nonce, drop the stale attestation and put the crossing back at burn-confirmed, where the next tick polls the
   * attestation by nonce again and delivers the newly signed message. A wait on the crossing (SENT), not an attempt; the
   * note says why, and the runbook (CROSSCHAIN-RUNBOOK §3) names the re-attest for a person.
   */
  private async reattestExpired(record: SolanaDispatchRecord, b: NonNullable<SolanaDispatchRecord["bridge"]>, why: string, signal?: AbortSignal): Promise<SolanaDispatchResult> {
    const log = this.d.log.child({ key: record.key, account: record.account });
    const client = this.d.attestation as (CircleAttestationClient & { reattest?: CircleAttestationClient["reattest"] }) | null | undefined;
    let asked = "no attestation client is configured, so Circle was not asked";
    if (client?.reattest && b.nonce) {
      const r = await client.reattest(b.nonce, signal);
      asked = r.ok ? `Circle was asked to re-attest nonce ${b.nonce}${r.message ? ` ("${r.message}")` : ""}` : `asking Circle to re-attest nonce ${b.nonce} failed (${r.why}); asked again next tick`;
    }
    log.warn("attested message expired — re-attesting, not re-sending (RT-20261126-29)", { why, asked });
    const { attestationHex: _stale, ...rest } = b;
    return { status: "SENT", signature: b.burnTxHash, note: `${why}: ${asked}; the crossing waits for the new attestation (CROSSCHAIN-RUNBOOK §3)`, bridge: { ...rest, stage: "burn-confirmed" } };
  }

  /**
   * Step 4: hand Circle's attested bytes to the transmitter. The USDC lands where the BURN said, so this
   * transaction has no destination of its own; the keeper pays the used-nonce rent and the fee and is
   * otherwise a relayer. A nonce that is already recorded means the message was delivered by someone else —
   * which is a success, not a race lost.
   */
  private async deliver(record: SolanaDispatchRecord, b: NonNullable<SolanaDispatchRecord["bridge"]>, signal?: AbortSignal): Promise<SolanaDispatchResult> {
    const log = this.d.log.child({ key: record.key, account: record.account });
    if (!b.messageHex || !b.attestationHex) return { status: "FAILED", error: "an attested stage with no message or attestation on the record" };
    const message = Uint8Array.from(Buffer.from(b.messageHex.replace(/^0x/, ""), "hex"));
    const attestation = Uint8Array.from(Buffer.from(b.attestationHex.replace(/^0x/, ""), "hex"));
    const account = new PublicKey(record.account);
    const recipient = ata(account, PK.usdcMint);
    if (b.recipient && b.recipient.toLowerCase() !== `0x${Buffer.from(recipient.toBytes()).toString("hex")}`) {
      return { status: "REFUSED", permanent: true, reason: `the burn paid ${b.recipient}, which is not this Account's USDC token account` };
    }
    // The bytes about to be delivered must be the burn this record is about (red team 2026-11-21): the
    // used-nonce check below reads the RECORD's nonce, so a message carrying another nonce, amount or
    // recipient would be judged by one account and delivered against another.
    try {
      const m = decodeCctpBurnMessageV2(message);
      const hex = (u: Uint8Array) => `0x${Buffer.from(u).toString("hex")}`;
      if (!b.nonce || hex(m.nonce) !== b.nonce.toLowerCase()) return { status: "REFUSED", permanent: true, reason: `the attested message carries nonce ${hex(m.nonce)}, not the record's ${b.nonce ?? "(none)"}` };
      if (m.body.amount.toString() !== b.amountUsdc) return { status: "REFUSED", permanent: true, reason: `the attested message moves ${m.body.amount}, not the record's ${b.amountUsdc}` };
      if (b.recipient && hex(m.body.mintRecipient) !== b.recipient.toLowerCase()) return { status: "REFUSED", permanent: true, reason: `the attested message pays ${hex(m.body.mintRecipient)}, not the record's ${b.recipient}` };
    } catch (e) {
      return { status: "REFUSED", permanent: true, reason: `the record's message is not a CCTP V2 burn message: ${errMsg(e)}` };
    }

    // RT-20261126-29: Circle encodes an expiration block (a Solana slot here) into the message before signing, and
    // TokenMessengerMinterV2 refuses MessageExpired once the slot reaches it (VERIFIED-SOLANA-FACTS Addendum 15). Read
    // after the used-nonce check below, since a delivered message is delivered whatever its expiry.
    let expirationSlot = 0n;
    try {
      expirationSlot = decodeCctpBurnMessageV2(message).body.expirationBlock;
    } catch {
      // decoded above already; unreachable
    }

    // Already delivered? The used-nonce account exists only because a delivery created it — and only an
    // account the TRANSMITTER owns says so: anyone can fund the PDA's address with lamports (a system-owned,
    // empty account) for the price of rent, which used to read as "delivered" and skip the delivery.
    let nonceKey: PublicKey;
    try {
      nonceKey = usedNoncePda(Uint8Array.from(Buffer.from((b.nonce ?? "").replace(/^0x/, ""), "hex")));
    } catch (e) {
      return { status: "FAILED", error: `the record's nonce is not 32 bytes: ${errMsg(e)}` };
    }
    const nonceInfo = await withDeadline("getAccountInfo(used_nonce)", this.d.confirmTimeoutMs, signal, () => this.d.connection.getAccountInfo(nonceKey, "confirmed"));
    const already = nonceInfo !== null && nonceInfo.owner.equals(CCTP.messageTransmitter) && nonceInfo.data.length > 0;
    if (nonceInfo && !already) log.warn("an account sits at the used-nonce address but the transmitter does not own it — not a delivery; delivering", { nonce: b.nonce, owner: nonceInfo.owner.toBase58() });
    if (already) {
      log.info("the message was already delivered (its nonce is recorded) — nothing to send", { nonce: b.nonce });
      // A delivery of OURS sent on an earlier tick whose confirmation was not seen (`deliveryTx` set, stage still
      // attested) may be what recorded the nonce: what it cost the keeper is read from it like any other. With no
      // `deliveryTx` the keeper has no transaction of its own to read — and a crash between a send and the record
      // write leaves none either, so that is "unknown", not a proven zero (BACKLOG O-3).
      const cost = b.deliveryTx ? await this.deliveryCost(b.deliveryTx, log, signal) : this.costUnknown(log, "the keeper holds no delivery transaction of its own for this record");
      const delivered = { ...b, stage: "delivered" as const, ...(cost ? { deliveryCostLamports: cost.lamports.toString() } : {}) };
      return { status: "CONFIRMED", signature: b.burnTxHash, note: `already delivered: Circle's nonce ${b.nonce} is recorded on chain${costNote(cost, b.deliveryTx)}`, bridge: delivered };
    }

    if (expirationSlot !== 0n) {
      let slotNow: bigint | null = null;
      try {
        slotNow = BigInt(await withDeadline("getSlot (expiry)", this.d.confirmTimeoutMs, signal, () => this.d.connection.getSlot(this.d.commitment ?? "confirmed")));
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        log.warn("the current slot could not be read — the delivery's simulation judges the message's expiry", { error: errMsg(e) });
      }
      if (slotNow !== null && slotNow >= expirationSlot) return this.reattestExpired(record, b, `the attested message expired at slot ${expirationSlot} (the slot is ${slotNow})`, signal);
    }

    const feeAta = await this.feeRecipientAta(signal);
    let ix;
    try {
      ix = ixReceiveMessage({ payer: this.d.keeper.publicKey, caller: this.d.keeper.publicKey, recipientTokenAccount: recipient, feeRecipientTokenAccount: feeAta }, message, attestation);
    } catch (e) {
      return { status: "FAILED", error: `the attested message cannot be delivered to this account: ${errMsg(e)}` };
    }
    const table = await this.lookupTable(signal);
    if (!table) {
      return {
        status: "REFUSED",
        permanent: true,
        reason:
          "the delivery needs an address lookup table: receive_message carries 21 accounts plus Circle's message and signatures, which is over the legacy transaction limit. Create the table at deploy (docs/SOLANA-DEPLOY.md) and set CCTP_LOOKUP_TABLE.",
      };
    }
    const { blockhash, lastValidBlockHeight } = await withDeadline("getLatestBlockhash", this.d.confirmTimeoutMs, signal, () => this.d.connection.getLatestBlockhash(this.d.commitment ?? "confirmed"));
    const v0 = new TransactionMessage({
      payerKey: this.d.keeper.publicKey,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix],
    }).compileToV0Message([table]);
    const tx = new VersionedTransaction(v0);
    tx.sign([this.d.keeper]);
    const signature = tx.signatures[0] ? bs58(Buffer.from(tx.signatures[0])) : null;
    if (!signature) return { status: "FAILED", error: "could not sign the delivery" };

    const sim = await withDeadline("simulateTransaction(delivery)", this.d.confirmTimeoutMs, signal, () => this.d.connection.simulateTransaction(tx));
    if (sim.value.err) {
      const logs = (sim.value.logs ?? []).filter((l) => /Error|failed|insufficient/i.test(l)).slice(-3).join(" | ");
      // A nonce recorded between the read above and now is the same benign race.
      if (/already in use|NonceAlreadyUsed/i.test(logs)) {
        const cost = b.deliveryTx ? await this.deliveryCost(b.deliveryTx, log, signal) : this.costUnknown(log, "this tick's delivery was never sent, and the record holds no earlier one");
        const delivered = { ...b, stage: "delivered" as const, ...(cost ? { deliveryCostLamports: cost.lamports.toString() } : {}) };
        return { status: "CONFIRMED", signature: b.burnTxHash, note: `delivered by another sender while this one was building${costNote(cost, b.deliveryTx)}`, bridge: delivered };
      }
      // Whatever failed, the two things this process caches from chain may be what changed — a table extended
      // after startup, a fee recipient Circle moved. Drop both so the next tick re-reads them: one read each,
      // against a delivery that would otherwise fail until a restart (AUDIT-2026-09-25 O-8).
      if (/MessageExpired/.test((sim.value.logs ?? []).join(" "))) return this.reattestExpired(record, b, `the delivery's simulation failed MessageExpired (expiration slot ${expirationSlot})`, signal);
      this.dropChainCaches(log, "the delivery's simulation failed");
      return { status: "FAILED", error: `the delivery would fail: ${JSON.stringify(sim.value.err)} ${logs}` };
    }

    try {
      await withDeadline("sendAndConfirm(delivery)", this.d.confirmTimeoutMs, signal, () =>
        sendAndConfirmRawTransaction(this.d.connection, Buffer.from(tx.serialize()), { signature, blockhash, lastValidBlockHeight }, { commitment: this.d.commitment ?? "confirmed", skipPreflight: true })
      );
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      log.warn("delivery sent, confirmation not seen inside the deadline", { signature, error: errMsg(e) });
      this.dropChainCaches(log, "the delivery's send did not confirm");
      return { status: "SENT", signature: b.burnTxHash, bridge: { ...b, deliveryTx: signature } };
    }
    log.info("delivered on Solana", { signature, amount: b.deliveredAmountUsdc ?? b.amountUsdc });
    const cost = await this.deliveryCost(signature, log, signal);
    return {
      status: "CONFIRMED",
      signature,
      note: `delivered ${b.deliveredAmountUsdc ?? b.amountUsdc} USDC to the Account (${signature})${costNote(cost, signature)}; the repay is the next rung firing`,
      bridge: { ...b, stage: "delivered", deliveryTx: signature, ...(cost ? { deliveryCostLamports: cost.lamports.toString() } : {}) },
    };
  }

  /**
   * What a delivery transaction cost the keeper, read from the chain (BACKLOG O-3): `getTransaction` with v0
   * support, then the keeper's balance drop — the fee plus the used-nonce account's rent. Any failure to read it
   * (the RPC down, the transaction not yet visible, metadata missing, the deadline) records NOTHING and says so in
   * the log; a figure is never inferred. The delivery itself has landed by now, so a failure here — an abort
   * included — must not turn its CONFIRMED into anything else.
   */
  private async deliveryCost(signature: string, log: Logger, signal?: AbortSignal): Promise<{ lamports: bigint; feeLamports: bigint } | null> {
    let tx: DeliveryTxView | null;
    try {
      tx = (await withDeadline("getTransaction(delivery)", this.d.confirmTimeoutMs, signal, () =>
        this.d.connection.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: this.d.commitment === "finalized" ? "finalized" : "confirmed" })
      )) as DeliveryTxView | null;
    } catch (e) {
      return this.costUnknown(log, `the delivery transaction could not be read: ${errMsg(e)}`, signature);
    }
    const read = deliveryCostToPayer(tx, this.d.keeper.publicKey);
    if (read.lamports === null) return this.costUnknown(log, read.why, signature);
    log.info("delivery cost the keeper", { signature, lamports: read.lamports.toString(), feeLamports: read.feeLamports.toString() });
    return { lamports: read.lamports, feeLamports: read.feeLamports };
  }

  private costUnknown(log: Logger, why: string, signature?: string): null {
    log.warn("delivery cost unknown — nothing recorded", { why, signature: signature ?? null });
    return null;
  }

  /**
   * The protect's transaction (RT-20261127-51). Legacy whenever it fits Solana's 1,232-byte packet — today's shape
   * is 1,135 bytes with both farms on, so nothing changes for it. Only when the oracles a reserve names have pushed
   * it over (RT-20261127-2 made every instruction carry them) is it built as v0 over the deploy-time lookup table the
   * cross-chain path already rides (`CCTP_LOOKUP_TABLE`, docs/SOLANA-DEPLOY.md §2b), which holds the Kamino context.
   * The table can only add protection: a legacy protect never depends on it, and a table that is unset or unreadable
   * leaves an over-size protect as a named FAILED, never a throw that stops the tick.
   */
  private async protectTransaction(
    ixs: TransactionInstruction[],
    blockhash: string,
    log: Logger,
    signal?: AbortSignal,
  ): Promise<{ signature: string; raw: Buffer; v0: boolean; simulate: () => ReturnType<Connection["simulateTransaction"]> } | { error: string }> {
    const legacy = new Transaction().add(...ixs);
    legacy.recentBlockhash = blockhash;
    legacy.feePayer = this.d.keeper.publicKey;
    const legacySize = 1 + 64 + legacy.serializeMessage().length; // one signature
    if (legacySize <= PACKET_DATA_SIZE) {
      legacy.sign(this.d.keeper);
      const sig = legacy.signatures[0]?.signature ? bs58(legacy.signatures[0].signature) : null;
      if (!sig) return { error: "could not sign" };
      return { signature: sig, raw: legacy.serialize(), v0: false, simulate: () => this.d.connection.simulateTransaction(legacy) };
    }
    let table: AddressLookupTableAccount | null = null;
    try {
      table = await this.lookupTable(signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      log.warn("the lookup table could not be read for an over-size keeper_protect", { error: errMsg(e) });
    }
    const over = `keeper_protect is ${legacySize} bytes as a legacy transaction, over Solana's ${PACKET_DATA_SIZE}-byte limit (the oracles the reserves name, RT-20261127-51)`;
    if (!table) return { error: `${over}, and no address lookup table could be used: set CCTP_LOOKUP_TABLE to the deploy-time table (docs/SOLANA-DEPLOY.md §2b)` };
    if (!table.isActive()) {
      this.dropChainCaches(log, "the lookup table is deactivated");
      return { error: `${over}, and the lookup table ${table.key.toBase58()} is deactivated: create and set a new one (docs/SOLANA-DEPLOY.md §2b)` };
    }
    let vtx: VersionedTransaction;
    let raw: Buffer;
    try {
      vtx = new VersionedTransaction(new TransactionMessage({ payerKey: this.d.keeper.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message([table]));
      vtx.sign([this.d.keeper]); // throws a RangeError when the v0 message itself is over the packet
      raw = Buffer.from(vtx.serialize());
    } catch (e) {
      this.dropChainCaches(log, "an over-size keeper_protect did not fit as v0 either");
      return { error: `${over}, and it does not fit as v0 over the lookup table either (${errMsg(e)}): extend the table (docs/SOLANA-DEPLOY.md §2b)` };
    }
    if (raw.length > PACKET_DATA_SIZE) {
      this.dropChainCaches(log, "an over-size keeper_protect did not fit as v0 either");
      return { error: `${over}, and still ${raw.length} bytes as v0 over the lookup table: extend the table (docs/SOLANA-DEPLOY.md §2b)` };
    }
    const sig = bs58(Buffer.from(vtx.signatures[0]!));
    log.info("keeper_protect sent as v0 over the lookup table (legacy would be over the limit)", { legacyBytes: legacySize, v0Bytes: raw.length });
    return { signature: sig, raw, v0: true, simulate: () => this.d.connection.simulateTransaction(vtx) };
  }

  /** Forget the lookup table and the fee account read from chain, so the next delivery reads both afresh. */
  private dropChainCaches(log: Logger, why: string): void {
    if (this.table || this.feeAta) log.info("dropped the cached lookup table and fee account — re-read on the next tick", { why });
    this.table = null;
    this.feeAta = null;
  }

  /** The lookup table the delivery rides, fetched and cached until a delivery fails; null when none is configured or it is gone. */
  private table: AddressLookupTableAccount | null = null;
  private async lookupTable(signal?: AbortSignal): Promise<AddressLookupTableAccount | null> {
    if (this.table) return this.table;
    if (!this.d.cctpLookupTable) return null;
    const res = await withDeadline("getAddressLookupTable", this.d.confirmTimeoutMs, signal, () => this.d.connection.getAddressLookupTable(this.d.cctpLookupTable!, { commitment: this.d.commitment ?? "confirmed" }));
    if (!res.value) {
      this.d.log.error("CCTP_LOOKUP_TABLE names no table on this cluster — deliveries cannot be sent", { table: this.d.cctpLookupTable.toBase58() });
      return null;
    }
    this.table = res.value;
    return this.table;
  }

  /** Circle's fee recipient token account, read from `token_messenger` on chain once and cached. */
  private feeAta: PublicKey | null = null;
  private async feeRecipientAta(signal?: AbortSignal): Promise<PublicKey> {
    if (this.feeAta) return this.feeAta;
    const info = await withDeadline("getAccountInfo(token_messenger)", this.d.confirmTimeoutMs, signal, () => this.d.connection.getAccountInfo(tokenMessengerPda(), "confirmed"));
    if (!info) throw new Error("CCTP token_messenger account not found on this cluster");
    this.feeAta = feeRecipientTokenAccount(decodeFeeRecipient(info.data), PK.usdcMint);
    return this.feeAta;
  }

  async confirm(record: SolanaDispatchRecord, signal?: AbortSignal, opts?: { persistBaseVersions?: PersistSentVersions }): Promise<SolanaDispatchResult> {
    if (!record.txHash && !record.bridge) return { status: "FAILED", error: "no signature on the record" };
    if (record.bridge) return this.advanceBridge(record, signal, opts);
    const signature = record.txHash!;
    const st = await withDeadline("getSignatureStatuses", this.d.confirmTimeoutMs, signal, () => this.d.connection.getSignatureStatuses([signature], { searchTransactionHistory: true }));
    const v = st.value[0];
    if (!v) return { status: "FAILED", error: "signature not found (blockhash likely expired); re-evaluate and re-send" };
    if (v.err) return { status: "FAILED", error: `transaction failed on chain: ${JSON.stringify(v.err)}` };
    if (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized") return { status: "CONFIRMED", signature };
    return { status: "SENT", signature };
  }

  /**
   * RT-20261126-6 (Next up 43): the second Solana source's word before a Base burn. Triage: the route's three gates —
   * the Account's own USDC (and D29's small gap), the grant's rung bit, and the ZEC reserve's klend price checks — are
   * each re-derived from this source's own reads, and any disagreement refuses the Base leg. Reads the UserAccount and Kamino's
   * refreshed obligation through `crossCheck` and values them with the same rules. The burn may go only when that source
   * names the same Account (owner, Base account, grant epoch, entry HF), values it OK, puts it under the rung's disarm
   * level too, and agrees with the first source's HF within `hfToleranceBps`; its need is returned so the burn asks for
   * the smaller of the two. Anything else — no second source, a read that fails, UNKNOWN, a disagreement — is a refusal,
   * and the Solana path answers the rung.
   */
  private async crossCheckBurn(
    account: PublicKey,
    view: UserAccountView,
    valuation: Extract<SolanaValuation, { kind: "OK" }>,
    rung: RungTarget,
    rungIx: number,
    target: number,
    grant: GrantView,
    record: SolanaDispatchRecord,
    signal?: AbortSignal
  ): Promise<{ needed: bigint } | { refusal: string }> {
    const second = this.d.crossCheck;
    if (!second) return { refusal: "no second Solana RPC is configured (SOLANA_CROSSCHECK_RPC_URL), so the rung is answered on Solana" };
    let view2: UserAccountView | null;
    let v2: SolanaValuation;
    let snap2: SolanaSnapshot;
    let grant2: GrantView | null;
    try {
      view2 = await second.readAccount(account, signal);
      if (!view2) return { refusal: "the second Solana source has no such Account" };
      snap2 = await second.snapshot(account, view2, this.d.keeper.publicKey, signal);
      v2 = evaluateSolana(snap2, this.d.valuationParams);
      // Triage of RT-20261126-6: the owner's consent (the grant: live, the rung allowed) is read through this source too.
      grant2 = await second.readGrant(account, this.d.keeper.publicKey, signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { refusal: `the second Solana source could not be read: ${errMsg(e)}` };
    }
    const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (!view2.owner.equals(view.owner) || !same(view2.baseAccount, view.baseAccount) || view2.grantEpoch !== view.grantEpoch || view2.entryHfBps !== view.entryHfBps) {
      return { refusal: "the second Solana source reads the Account differently (owner, Base account, grant epoch or entry HF)" };
    }
    if (v2.kind !== "OK") return { refusal: v2.kind === "UNKNOWN" ? `the second Solana source values it UNKNOWN: ${v2.reasons.join("; ")}` : "the second Solana source sees no debt" };
    // Red team pass 13 (RT-20261126-6, the third route gate): every klend price check set on the ZEC reserve, as this
    // source reads the reserve — the first source's word alone (a TWAP check it reports set) never opens the Base leg.
    if (!v2.zecChecksWhole) return { refusal: "the second Solana source reads a klend price check clear on the ZEC reserve (its TWAP lags spot) — the Base leg waits" };
    // Triage of RT-20261126-6: under the level the rung FIRES at, not only under its disarm level.
    if (!(v2.hf < rung.disarmHf)) return { refusal: `the second Solana source reads HF ${v2.hf.toFixed(4)}, at or above the disarm level ${rung.disarmHf}` };
    // Triage of RT-20261126-6: and the rung's FIRING is confirmed, not only the need — under the level it fires at, or
    // within the two sources' tolerance of the HF the record fired at, whichever is higher. A rung the first source alone
    // fired (an HF it reported under the fire level while the account sat between fire and disarm) is not burned for.
    const fireLevel = rung.fireHf ?? rung.disarmHf;
    const firedAt = Number.isFinite(record.hf) ? record.hf * (1 + this.d.valuationParams.hfToleranceBps / 10_000) : fireLevel;
    const fireBound = Math.max(fireLevel, firedAt);
    if (!(v2.hf < fireBound)) return { refusal: `the second Solana source reads HF ${v2.hf.toFixed(4)}, under the disarm level but not under the level rung ${rungIx} fires at (${fireLevel}) nor within ${this.d.valuationParams.hfToleranceBps} bps of the HF it fired at (${record.hf}) — it does not confirm the rung fired` };
    const dev = Math.abs(v2.hf - valuation.hf) / valuation.hf;
    if (!(dev * 10_000 <= this.d.valuationParams.hfToleranceBps)) {
      return { refusal: `the two Solana sources disagree: HF ${valuation.hf.toFixed(4)} and ${v2.hf.toFixed(4)} (max ${this.d.valuationParams.hfToleranceBps} bps apart)` };
    }
    // Triage of RT-20261126-6: the grant as this source reads it — the same grant (epoch, expiry), live, the rung allowed.
    if (!grant2) return { refusal: "the second Solana source has no grant for this keeper on this Account" };
    if (grant2.epoch !== grant.epoch || grant2.expiryTs !== grant.expiryTs) return { refusal: "the second Solana source reads the grant differently (epoch or expiry)" };
    if (!grantRemaining(grant2, view2.grantEpoch, snap2.nowS).live) return { refusal: "the second Solana source reads the grant as not live (expired, revoked, or an older epoch)" };
    if ((grant2.allowedRungs & (1 << rungIx)) === 0) return { refusal: `the second Solana source reads rung ${rungIx} as not allowed by the grant` };
    // Triage of RT-20261126-6: the ROUTE as this source sees it. Where its own idle USDC covers its own need (or D29's
    // small gap holds), the honest route is a repay on Solana — the Base leg is not taken.
    const needed2 = usdcNeededFor(v2, target);
    if (v2.idleUsdc >= needed2) return { refusal: `the second Solana source reads the Account's own USDC (${v2.idleUsdc}) as covering the need (${needed2}) — nothing needs to cross a chain` };
    if (smallGapOf(v2, rung, needed2, record.attempts)) return { refusal: "the second Solana source reads the Account's own USDC as covering the need without the keeper's margin (D29) — not crossing" };
    return { needed: needed2 };
  }

  /**
   * The Account, read by its own address first (RT-20261127-9 triage residual): a getProgramAccounts scan that succeeds
   * but omits it is never proof it is gone — that used to answer a permanent "no longer exists" to every rung fired for
   * it. Only the read by address may say it is absent (null). If that read fails, the scan stands in when it finds the
   * Account; otherwise the read's own error is thrown (a failed attempt, never a permanent refusal).
   */
  private async readUserAccount(account: PublicKey, signal?: AbortSignal) {
    try {
      return await this.d.reader.readAccount(account, signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      let found;
      try {
        found = await this.d.reader.discover(signal);
      } catch (e2) {
        if (e2 instanceof AbortedError) throw e2;
        throw e;
      }
      const hit = found.find((f) => f.account.equals(account))?.view;
      if (hit) return hit;
      throw e;
    }
  }

  private async notify(record: SolanaDispatchRecord, log: Logger, owner?: string): Promise<SolanaDispatchResult> {
    let delivery: { personReached: boolean } = { personReached: false };
    try {
      delivery = (await this.d.notifier?.deliver(eventNow({ kind: "notify", severity: "warn", account: record.account, owner, rung: record.rung, action: record.action, hf: record.hf, key: record.key, detail: { chain: "solana" } }, this.now))) ?? { personReached: false };
    } catch (e) {
      return { status: "FAILED", error: `notification not delivered: ${errMsg(e)}` };
    }
    if (!delivery.personReached) {
      log.warn("NOTIFY: health warning written to the keeper's own log/store only — nobody was told", { rung: record.rung, hf: record.hf });
      return { status: "LOGGED_ONLY", reason: "no person-facing channel accepted it (set NOTIFY_WEBHOOK_URL)" };
    }
    return { status: "NOTIFIED" };
  }
}

/** A keeper-mode process's work, left by an observe-only process: waiting, never permanent, not an attempt. */
const SOLANA_LEFT_FOR_KEEPER: SolanaDispatchResult = { status: "FAILED", waiting: true, error: OBSERVE_ONLY_LEFT_FOR_KEEPER };

/**
 * Observe-only: the ladder runs and every firing is recorded; `notify` is delivered; an action this process would have
 * to send is REFUSED by name. Work a keeper-mode process started — a send out or maybe out, an open crossing, a rung
 * it already tried — is left for a keeper-mode process, never judged or refused here (K-8, Next up 54, as perps and
 * Base): its record keeps the status, error and attempts the keeper left.
 */
export class SolanaObserveOnlyDispatcher implements SolanaDispatcher {
  readonly mode = "observe-only" as const;
  constructor(
    private readonly log: Logger,
    private readonly notifier?: Notifier,
    private readonly now: () => Date = () => new Date()
  ) {}
  async dispatch({ record, owner }: SolanaDispatchIntent): Promise<SolanaDispatchResult> {
    if (record.action === "notify") {
      let delivery: { personReached: boolean } = { personReached: false };
      try {
        delivery = (await this.notifier?.deliver(eventNow({ kind: "notify", severity: "warn", account: record.account, owner, rung: record.rung, action: record.action, hf: record.hf, key: record.key, detail: { mode: "observe-only", chain: "solana" } }, this.now))) ?? { personReached: false };
      } catch (e) {
        return { status: "FAILED", error: `notification not delivered: ${errMsg(e)}` };
      }
      if (!delivery.personReached) {
        this.log.warn("NOTIFY: health warning written to the keeper's own log/store only — nobody was told", { account: record.account, rung: record.rung, hf: record.hf, key: record.key });
        return { status: "LOGGED_ONLY", reason: "no person-facing channel accepted it (set NOTIFY_WEBHOOK_URL); the keeper's own log and store are not a notification" };
      }
      this.log.warn("NOTIFY: health warning", { account: record.account, rung: record.rung, hf: record.hf, key: record.key });
      return { status: "NOTIFIED" };
    }
    // A record a keeper-mode process sent (a Solana signature, or a Base burn's nonce written before its broadcast)
    // or already tried (attempts > 0: a wait, or a failure before any send — founder, 2026-11-30): left for a keeper.
    if (record.txHash !== undefined || record.sentNonce !== undefined || record.attempts > 0) return SOLANA_LEFT_FOR_KEEPER;
    return { status: "REFUSED", permanent: true, reason: `${OBSERVE_ONLY_REFUSAL}: no KEEPER_SOLANA_KEYPAIR configured` };
  }
  async confirm(record: SolanaDispatchRecord): Promise<SolanaDispatchResult> {
    // Reached only for a SENT record or an open crossing — a keeper-mode process's work. It stays as the keeper left it.
    const hash = record.txHash ?? record.bridge?.burnTxHash;
    return hash ? { status: "SENT", signature: hash, note: OBSERVE_ONLY_SENT_NOTE } : SOLANA_LEFT_FOR_KEEPER;
  }
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
export { accountPda };
