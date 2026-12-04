import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, openSync, writeSync } from "node:fs";
import { copyFile, link, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute } from "node:path";
import type { Address, Hex } from "../types/evm.js";
import { isAddress, lowerAddress } from "../types/evm.js";
import { keccak256, parseTransaction } from "viem";
import type { LadderState } from "../engine/ladder.js";

/** The rung ids of every keeper's ladder (shared `HfRungId`): a dispatch record names one of them (RT-20261126-15). */
const LADDER_RUNG_IDS: readonly string[] = ["warn", "repay", "derisk", "emergency"];
import type { PerpSendJournalState } from "../perps/sendJournal.js";

/**
 * How account ids and transaction ids look on the chain this store serves. The store is chain-agnostic in
 * everything but this: EVM ids are 0x-hex and case-insensitive (normalised lower), Solana ids are base58 and
 * CASE-SENSITIVE (never normalised). A store file records its codec; opening it with another is refused.
 */
export interface IdCodec {
  name: "evm" | "base58";
  isId(v: string): boolean;
  normalize(v: string): string;
  isTxHash(v: string): boolean;
}
export const EVM_ID_CODEC: IdCodec = {
  name: "evm",
  isId: (v) => isAddress(v),
  normalize: (v) => v.toLowerCase(),
  isTxHash: (v) => /^0x[0-9a-fA-F]{64}$/.test(v),
};
export const BASE58_ID_CODEC: IdCodec = {
  name: "base58",
  isId: (v) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v),
  normalize: (v) => v,
  isTxHash: (v) => /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(v),
};

/**
 * Crash-safe keeper store: one JSON file, one writer.
 *
 * Guarantees (each has a test in test/keeperStore.test.ts):
 *   • Atomic persistence — write to a temp file, fsync, rename over the store.
 *     A crash mid-write leaves the previous store intact.
 *   • Single writer — `open()` takes a lock by creating a temp file and
 *     hard-`link()`ing it to `<store>.lock`. link(2) is atomic and fails with
 *     EEXIST when the lock exists, including on NFS where O_EXCL is unreliable.
 *     A lock held by a dead pid on this host is reclaimed once; a lock held by
 *     a live pid (or another host) is fatal.
 *   • External-edit detection — after every write the file's size, mtime,
 *     inode and SHA-256 are recorded; before every subsequent write they are
 *     re-checked. A mismatch means someone edited the store behind the
 *     keeper's back and the keeper REFUSES to write (StoreTamperedError):
 *     overwriting an operator's manual edit is worse than stopping, and a
 *     store the keeper did not write cannot be trusted for idempotency keys.
 *   • Duplicate-id rejection — accounts and dispatch records are arrays in
 *     the file (a JSON object silently drops duplicate keys); duplicates are
 *     rejected on load and on insert.
 *   • Monotonic counters — `episode` and `dispatchSeq` only ever increase and
 *     are persisted by the caller BEFORE the action they key (see
 *     dispatch/dispatcher.ts).
 *   • Serialised mutations — every `mutate` runs to completion (including the
 *     fsync'd rename) before the next begins.
 *   • SHORT WRITES ARE FATAL, NOT SILENT (audit C-HIGH-4). `write(2)` returns a
 *     short count on ENOSPC instead of throwing. The old `persist()` discarded
 *     that count, fsync'd a truncated temp file, renamed it over the good
 *     store, and reported success — and the fingerprint agreed, because it
 *     hashed the intended content while stat-ing the truncated file. The
 *     keeper then ran on state that no longer existed on disk and could never
 *     restart ("not valid JSON — refusing to start on a corrupt store", exit 1,
 *     supervisor crash-loop, every account's protection gone). Now every write
 *     loops to completion, the fd is `fstat`ed before the fsync, and any
 *     mismatch unlinks the temp file and throws.
 *   • A LAST-GOOD COPY — each successful write leaves `<store>.bak`, and a
 *     corrupt store degrades to "resume from the last good one" instead of
 *     "never start again". The copy is brought up to the write that just
 *     succeeded (AUDIT-2026-11-16 K-L3): it used to hold the state BEFORE that
 *     write, so a recovery silently dropped the newest record — and the newest
 *     record is typically the pre-send nonce of a transaction already out.
 *   • TERMINAL RECORDS ARE PRUNED — dispatch records used to accumulate for
 *     ever, which is what filled the disk in the first place.
 *   • The single-writer lock is HEARTBEAT-based, not pid-based (audit C-MED-6,
 *     C-LOW-2): `process.kill(pid, 0)` answers about the CHECKING process's pid
 *     namespace, so a second container on the same volume saw the same
 *     hostname, a "dead" pid, stole the lock, and both wrote; and after a crash
 *     a REUSED pid made the lock unreclaimable for ever. A lock now carries a
 *     random instance id and a heartbeat, is reclaimable only when the
 *     heartbeat has gone stale, and is re-verified before every write.
 */

export const STORE_VERSION = 3 as const;
/** Versions this build can read. A v2 store is migrated in place on load. */
export const READABLE_VERSIONS = [2, 3] as const;

export type ValuationKind = "OK" | "NO_DEBT" | "UNKNOWN";

export interface AccountRecord<Id extends string = Address> {
  /** The account id, normalised by the store's codec (lower-cased on EVM, verbatim base58 on Solana). */
  account: Id;
  owner: Id;
  discoveredAtBlock: string;
  addedAt: string;
  ladder: LadderState;
  /** Episode number the account is currently in, or null when clear. */
  episode: number | null;
  lastHf: number | null;
  lastValuation: ValuationKind | null;
  lastEvaluatedAt: string | null;
  /** Consecutive UNKNOWN valuations (for escalation). */
  unknownStreak: number;
  /** Reasons behind the last UNKNOWN, so a dashboard can say WHY protection is off. */
  lastReasons?: string[];
  /** Last on-chain grant state seen for this account (expiry surfaced, not discarded). */
  grant?: {
    target: Id;
    selector: string;
    active: boolean;
    allowCallback: boolean;
    expiry: number;
    checkedAt: string;
  };
  /** Times a rung was re-armed because the action it fired did not clear it. */
  rungRefires?: Record<string, number>;
  /**
   * Next up 115: per rung, the summary of this episode's capped CONFIRMED records (`monitors/cappedClose.ts`
   * `CappedHistory`) — kept here because pruning drops the oldest records, and with them the free re-arm's bound.
   */
  cappedHistory?: Record<string, { episode: number; first: number; sends: number; lastSeq: number; lowest: number; lowestBeforeLast: number | null }>;
  /**
   * The grant expiry (seconds) a person was last told is near (perps K-7). Kept apart from `grant`, which every
   * grant read overwrites — inferring "already told" from it let a dispatch's read cancel the warning (RK-grant-1).
   */
  grantExpiryToldFor?: number;
  /**
   * The entry health factor the router recorded for this account (`StrategyRouter.entryHfWad`,
   * BUILD-PLAN-2026-09-12 D7 / A4), as last read — the ladder the account runs on derives from it
   * (`ladderFor` in packages/shared). `null` = nothing recorded (opened before the record existed,
   * or the router reads 0): the floor's ladder runs, and this says so. Absent on a record from a
   * store written before A4, which means the same.
   */
  entryHf?: number | null;
  /**
   * The cross-chain pair this account is half of (BUILD-PLAN D6 / A5.2; SOLANA-ARCHITECTURE §14.7): for a
   * Solana Account, the Base account it recorded and whether that account records this one back
   * (`linked`), one side only (`half-linked-*`), or neither. Absent = never read (no Base RPC configured).
   */
  crossChain?: {
    baseAccount: string | null;
    recipientOnBase: string | null;
    status: "linked" | "half-linked-solana" | "half-linked-base" | "unlinked" | "unknown";
    checkedAt: string;
  };
  /**
   * Durable per-account notification history (see notify/ownerNotifier.ts). Capped PER KIND,
   * oldest of that kind dropped first — one emergency episode's dispatch and escalation entries
   * used to push the `warn` entry out of a single shared ring (audit wave 2, N-LOW-1).
   */
  notifyHistory?: OwnerNotifyEntry[];
}

/**
 * One entry in an account's owner-notification history. Deliberately generic
 * (`kind`/`severity` as `string`, not `KeeperEventKind`/`Severity`) so the
 * store has no dependency on notify/notifier.ts — ownerNotifier.ts maps a
 * KeeperEvent into this shape. No PII: only what is already public on chain
 * (the account address, held as the record's key) plus the rung/hf/severity.
 */
export interface OwnerNotifyEntry {
  kind: string;
  severity: string;
  rung?: string;
  hf: number | null;
  at: string;
}

/**
 * PENDING    — key persisted, nothing sent yet (resume: dispatch with the same key)
 * SENT       — broadcast, awaiting receipt (resume: confirm)
 * CONFIRMED  — receipt success
 * NOTIFIED   — off-chain action (warn rung) delivered to a PERSON-FACING channel
 * LOGGED_ONLY— off-chain action written only to the keeper's own log/store;
 *              NOT terminal — retried like FAILED (audit wave 2, N-MED-1)
 * FAILED     — send/receipt failure; retried with the SAME key while the
 *              episode is open and attempts < max
 * REFUSED    — no grant on-chain / keeper cannot act; re-checked like FAILED
 * SUPERSEDED — a later, more severe dispatch for the account replaced it, or
 *              the world moved on (HF recovered) before it could act
 * ABANDONED  — retries exhausted; escalated to a human
 */
export type DispatchStatus =
  | "PENDING"
  | "SENT"
  | "CONFIRMED"
  | "NOTIFIED"
  | "LOGGED_ONLY"
  | "FAILED"
  | "REFUSED"
  | "SUPERSEDED"
  | "ABANDONED";

export const DISPATCH_STATUSES: readonly DispatchStatus[] = [
  "PENDING",
  "SENT",
  "CONFIRMED",
  "NOTIFIED",
  "LOGGED_ONLY",
  "FAILED",
  "REFUSED",
  "SUPERSEDED",
  "ABANDONED",
];

/** One version of a keeper send under a nonce, as persisted (review of 129002f, RT-20261126-34): fees in wei, decimal. */
export interface SentVersionRecord {
  hash: `0x${string}`;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  /**
   * RT-20261203-1: the signed transaction (hex). A replacement after a restart is rebuilt only from it, never from a
   * node's copy. Absent on records persisted before; those are not re-priced from the node.
   */
  raw?: `0x${string}`;
}

export interface DispatchRecord<Id extends string = Address, Tx extends string = Hex> {
  /** `${account}:${episode}:${seq}:${action}` */
  key: string;
  account: Id;
  episode: number;
  seq: number;
  action: string;
  rung: string;
  hf: number;
  status: DispatchStatus;
  txHash?: Tx;
  attempts: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Keeper nonce persisted BEFORE the broadcast. A crash between the send and
   * the store write used to replay the action and close a further slice of the
   * user's LP (audit C-MED-1); on resume this says a transaction may already
   * be out, and the plan is re-sized against the CURRENT debt rather than
   * blindly taking another fraction.
   */
  sentNonce?: number;
  /**
   * The hash of the send signed for `sentNonce`, persisted with it BEFORE the broadcast (RT-20261126-34, triage bypass
   * cedb472): a send whose answer was lost is still known by hash, so the replay guard can re-price it at its nonce.
   */
  sentTxHash?: `0x${string}`;
  /**
   * Every version signed under `sentNonce` for this record, oldest first — its hash and the fees it offered — each
   * persisted BEFORE its broadcast (review of 129002f, RT-20261126-34). After a restart the held version is looked up
   * by every persisted hash, a re-send at the nonce is priced over the highest fees persisted (a node that keeps nothing
   * in its own pool shows none of them), and a receipt of any version is this record's. `sentTxHash` is the last.
   */
  sentVersions?: SentVersionRecord[];
  /**
   * When `sentNonce` was persisted (ISO). Review of RT-20261126-35: the Solana side holds a record whose burn answer was
   * lost for the stall window from THIS moment, not from the record's creation (a record retried for a while before its
   * burn went out would otherwise be held for nothing). Absent on a Base record and on one from before this field.
   */
  sentNonceAt?: string;
  /**
   * RT-20261126-35 (fourth triage bypass): when this record first persisted a Base burn nonce (ISO). Unlike `sentNonceAt`
   * it is never reset by a re-send at a new nonce or by a search that proved a burn not sent, so the Solana side's hold
   * on a lost burn, and its patience with burns that keep failing, are bounded by ONE stall window from the first send.
   * Cleared only when a burn of the record lands (a crossing opens). Absent on a Base record and on older records.
   */
  firstSentAt?: string;
  /**
   * RT-20261126-35 (sixth triage bypass): when the LATEST newly planned Base burn of this record was persisted (ISO) —
   * every pre-send write, a re-plan at the same nonce included (a new call, a new deadline). A re-priced version of the
   * same transaction keeps it. The lost-burn hold lasts at least that burn's own validity from it.
   */
  latestSendAt?: string;
  /** Ids the plan intended to close, persisted with the key. */
  closeIds?: string[];
  /**
   * Ids the rung wanted that this transaction left out (`MAX_CLOSE_IDS_PER_TX`, RT-20261124-23), persisted with
   * `closeIds`. A CONFIRMED record with a leftover re-arms its rung without spending a refire while the leftover
   * keeps falling (Next up 107). Absent = 0.
   */
  closeLeftOver?: number;
  /**
   * Every venue the registry names for the account, with what the account owed there and its
   * health factor there, read right before the broadcast (slice 5, 2026-09-10). `confirm()` judges
   * a venue the receipt left untouched against THIS: owed here at dispatch, USDC exhausted and every
   * book that was paid no healthier than it → an honest shortfall (CONFIRMED with a note); owed
   * here and skipped with USDC left, or owing now but not here → FAILED. Absent on a record from
   * before this build or a dispatch without a venue reader, when the older, stricter rule applies.
   */
  venueBooks?: VenueBook<Id>[];
  /**
   * The disarm threshold of the rung that fired, from the ACCOUNT's ladder at fire time (A4: the
   * ladder derives from the account's recorded entry HF, so the rung id alone no longer names a
   * threshold). The dispatcher sizes a fresh repay to it; a RESUMED record is judged on the ladder the router records
   * then, and this level only when the router cannot be read (RT-20261126-36, RT-20261126-15). Absent
   * on a record from before A4, which is judged against the floor's ladder.
   */
  disarmHf?: number;
  /**
   * RT-20261126-36: the entry HF the router recorded for the account when this rung fired (null = none: the floor's
   * ladder). A resumed record whose ladder the owner has since re-recorded (D9) is superseded, not carried on to the
   * retired level. Absent on a record from before this field; it is then compared by its `disarmHf`.
   */
  entryHf?: number | null;
  /** Times this record wedged a tick. Quarantined at the cap. */
  stalls?: number;
  /**
   * A cross-chain action's other-chain leg (BUILD-PLAN D6 / A5.2): for a Solana record whose rung was
   * answered by a Base burn, the Base transaction, the amount and the stage the bridge reached;
   * `txHash` on such a record is that Base hash. Absent on every single-chain record.
   */
  bridge?: {
    chain: "base";
    stage: "burn-sent" | "burn-confirmed" | "attested" | "delivered";
    burnTxHash: string;
    amountUsdc: string;
    nonce?: string;
    messageHex?: string;
    recipient?: string;
    attestationHex?: string;
    deliveryTx?: string;
    deliveredAmountUsdc?: string;
    /** What the delivery cost the keeper on Solana (fee + used-nonce rent), lamports, read from the chain; absent = unknown (BACKLOG O-3). */
    deliveryCostLamports?: string;
    /** The Base account the burn was made from — what `confirmBurn` judges the receipt against (2026-09-25). */
    baseAccount?: string;
    /** The finality asked of Circle (1000 / 2000) and the fee bound, bps, as chosen at send time. */
    minFinalityThreshold?: number;
    maxFeeBps?: number;
    /**
     * How many times IN A ROW Circle has answered this burn's nonce with a message that is not the burn
     * (2026-11-22). One such answer waits; `ATTESTATION_MISMATCH_LIMIT` of them end the rung. Absent = none.
     */
    attestationMismatches?: number;
  };
  /**
   * A perps record's INTENT, persisted with the nonce before the broadcast (BUILD-PLAN Stream D step D4,
   * 2026-09-26; design §5): the rung, what `protect` was asked to move, and the size and spot reserve the
   * plan was made against. A CoreWriter action lands on HyperCore seconds after the EVM receipt and cannot
   * revert it, so `confirm` judges the record against THIS on a later tick — the size moved by `reduceSz`,
   * the spot balance by `topUpE6` — never on the receipt alone. Absent on every non-perps record.
   */
  perp?: {
    rung: number;
    topUpE6: string;
    reduceSz: string;
    /** `position.szi` (signed, 10^szDecimals) and the spot reserve (10^6) as read when the plan was made. */
    sziBefore: string;
    spotE6Before: string;
  };
  /**
   * When this record began to wait on something only time clears (perps: its own send still settling,
   * another protect for the account in flight, a send with no receipt). Cleared by any other result. A
   * perps wait is neither counted nor capped, so it is measured from here and a person is told each time it
   * outlasts another interval (AUDIT-2026-11-22 fourth batch, RV-send-4).
   *
   * The Base health monitor (its own store) uses it for one thing only: when the current run of CAPPED waits
   * began (a refusal carrying `waitCapS`, today the router's KeeperQuoteOffSpot, Next up 12). Any other result,
   * an uncapped wait included, clears it; past the cap each refusal is counted as an attempt and escalated.
   */
  waitingSince?: string;
}

/** One venue's book for the account at dispatch time; bigints as decimal strings (JSON). */
export interface VenueBook<Id extends string = Address> {
  venue: Id;
  debtUsdc: string;
  hfWad: string;
}

export interface StoreState<Id extends string = Address, Tx extends string = Hex> {
  version: typeof STORE_VERSION;
  /** Which id codec wrote this file; absent on files from before 2026-09-12 (EVM). */
  idCodec?: IdCodec["name"];
  cursor: { lastScannedBlock: string } | null;
  /** `tick` drives evaluation rotation: a persisted counter, never the block
   *  number — at a 30 s poll Base advances ~15 blocks a tick, so `head % n`
   *  was a FIXED permutation for every account count dividing 15 and the same
   *  accounts were truncated every time (audit C-LOW-3). */
  counters: { episode: number; dispatchSeq: number; tick: number };
  accounts: AccountRecord<Id>[];
  dispatches: DispatchRecord<Id, Tx>[];
  /**
   * Owner-notification entries for accounts not registered yet (a startup race between
   * discovery and the first tick), keyed by lowercase account address; attached to the record on
   * registration. Additive, no version bump (audit wave 2, N-MED-1).
   */
  deferredNotify?: Record<string, OwnerNotifyEntry[]>;
  /**
   * What this store belongs to, written on first open (BACKLOG K-5, 2026-11-23). Every record in it — episodes,
   * dispatches, nonces, the discovery cursor — means something only on that chain, against that factory or
   * program. A keeper pointed at a store from another chain, factory or venue is refused at startup; so is one
   * asked to discover from a block earlier than the store's, which a persisted cursor would silently skip.
   * Additive, no version bump; a store from before it adopts the keeper's identity on its next open.
   */
  identity?: StoreIdentity;
  /**
   * The perps keeper's journal of signed sends (RT-20261128-1, fifth design): every HyperEVM transaction it signed,
   * raw bytes and fees, written before the broadcast. Additive, no version bump; absent on every other keeper's store
   * and on a perps store from before it (the first allocation then seeds from the node's latest nonce).
   */
  perpSends?: PerpSendJournalState;
  /**
   * RT-20261129-11 (Next up 119): every position the direct LP venue minted for each account, from the venue's own
   * `LpMinted` log (only the venue can emit it), and the last block read. The dispatcher counts these as the account's
   * OWN positions whether or not the venue could stake them. Keys lower-cased; ids decimal. Additive, no version bump.
   * `incomplete` (RT-20261129-11, triage bypass 2): per registered account, the first block whose mints for it the
   * scan left out (it flooded that block with its own mints); its own positions from there are unknown, never "none".
   * One entry per account at most, so no flood grows it past the registered accounts.
   */
  lpMints?: { venue: string; lastScannedBlock: string; byAccount: Record<string, string[]>; incomplete?: Record<string, string> };
}

/** See `StoreState.identity`. `anchors` are the addresses or ids the records depend on, by name. */
export interface StoreIdentity {
  keeper: "base" | "solana" | "perps";
  /** The chain id (EVM) or the cluster's genesis hash (Solana). */
  chain: string;
  anchors: Record<string, string>;
  /** The first block discovery scans, where the keeper has a cursor. */
  discoveryFromBlock?: string;
}

/** A keeper pointed at a store that belongs to something else. `field` names what differs. */
export class StoreIdentityError extends Error {
  constructor(
    readonly field: string,
    msg: string
  ) {
    super(`store: ${msg}`);
    this.name = "StoreIdentityError";
  }
}

export function emptyState<Id extends string = Address, Tx extends string = Hex>(codec: IdCodec = EVM_ID_CODEC): StoreState<Id, Tx> {
  return {
    version: STORE_VERSION,
    idCodec: codec.name,
    cursor: null,
    counters: { episode: 0, dispatchSeq: 0, tick: 0 },
    accounts: [],
    dispatches: [],
  };
}

export class StoreError extends Error {
  constructor(msg: string) {
    super(`store: ${msg}`);
    this.name = "StoreError";
  }
}
export class StoreLockedError extends StoreError {
  constructor(msg: string) {
    super(`locked — ${msg}`);
    this.name = "StoreLockedError";
  }
}
export class StoreTamperedError extends StoreError {
  constructor(msg: string) {
    super(`external edit detected — ${msg}`);
    this.name = "StoreTamperedError";
  }
}
/**
 * The lock we hold is gone or belongs to somebody else. Another writer is on
 * this store; this process must not write another byte. Fatal by construction:
 * the supervisor restarts into a clean re-read rather than the old behaviour
 * (an endless stream of caught exceptions in a process that looks healthy and
 * can no longer fire a single rung).
 */
export class StoreLockLostError extends StoreError {
  constructor(msg: string) {
    super(`lock lost — ${msg}`);
    this.name = "StoreLockLostError";
  }
}
/** A write that did not reach the disk intact (short write / ENOSPC). */
export class StoreWriteError extends StoreError {
  constructor(msg: string) {
    super(`write failed — ${msg}`);
    this.name = "StoreWriteError";
  }
}
/** "EACCES: permission denied, rename …" — a Node error's message, which already carries its code. */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Errors after which the keeper must stop rather than keep pretending. */
export function isFatalStoreError(e: unknown): boolean {
  return e instanceof StoreTamperedError || e instanceof StoreLockLostError || e instanceof StoreWriteError;
}
export class DuplicateIdError extends StoreError {
  constructor(kind: string, id: string) {
    super(`duplicate ${kind} id ${id}`);
    this.name = "DuplicateIdError";
  }
}

interface Fingerprint {
  size: number;
  mtimeMs: number;
  ino: number;
  sha256: string;
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** Validate a parsed store document. Throws StoreError on any shape problem. */
export function validateState<Id extends string = Address, Tx extends string = Hex>(doc: unknown, codec: IdCodec = EVM_ID_CODEC): StoreState<Id, Tx> {
  if (!isRecord(doc)) throw new StoreError("document is not an object");
  if (doc.version !== STORE_VERSION) throw new StoreError(`unsupported version ${String(doc.version)}`);
  if (doc.idCodec !== undefined && doc.idCodec !== codec.name) {
    throw new StoreError(`store was written for the ${String(doc.idCodec)} id codec, this keeper uses ${codec.name}`);
  }
  if (!isRecord(doc.counters) || !isNonNegInt((doc.counters as Record<string, unknown>).tick)) {
    throw new StoreError("counters.tick malformed");
  }
  if (doc.cursor !== null && !(isRecord(doc.cursor) && typeof doc.cursor.lastScannedBlock === "string" && /^\d+$/.test(doc.cursor.lastScannedBlock))) {
    throw new StoreError("cursor malformed");
  }
  if (!isRecord(doc.counters) || !isNonNegInt(doc.counters.episode) || !isNonNegInt(doc.counters.dispatchSeq)) {
    throw new StoreError("counters malformed");
  }
  if (!Array.isArray(doc.accounts) || !Array.isArray(doc.dispatches)) throw new StoreError("accounts/dispatches must be arrays");
  if (doc.identity !== undefined) {
    const id = doc.identity;
    const strings = (o: unknown) => isRecord(o) && Object.values(o).every((v) => typeof v === "string");
    if (
      !isRecord(id) ||
      !["base", "solana", "perps"].includes(id.keeper as string) ||
      typeof id.chain !== "string" ||
      !strings(id.anchors) ||
      (id.discoveryFromBlock !== undefined && !(typeof id.discoveryFromBlock === "string" && /^\d+$/.test(id.discoveryFromBlock)))
    ) {
      throw new StoreError("identity malformed");
    }
  }

  if (doc.lpMints !== undefined) {
    const m = doc.lpMints;
    const dec = (v: unknown) => typeof v === "string" && /^\d+$/.test(v);
    if (!isRecord(m) || typeof m.venue !== "string" || !/^0x[0-9a-f]{40}$/.test(m.venue) || !dec(m.lastScannedBlock) || !isRecord(m.byAccount)) throw new StoreError("lpMints malformed");
    for (const [k, ids] of Object.entries(m.byAccount)) {
      if (!/^0x[0-9a-f]{40}$/.test(k) || !Array.isArray(ids) || !ids.every(dec)) throw new StoreError("lpMints: an account's ids are malformed");
    }
    if (m.incomplete !== undefined) {
      if (!isRecord(m.incomplete)) throw new StoreError("lpMints.incomplete malformed");
      for (const [k, b] of Object.entries(m.incomplete)) if (!/^0x[0-9a-f]{40}$/.test(k) || !dec(b)) throw new StoreError("lpMints.incomplete: an entry is malformed");
    }
  }

  if (doc.perpSends !== undefined) {
    const j = doc.perpSends;
    const hex = (v: unknown, len?: number) => typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) && (len === undefined || v.length === 2 + len * 2);
    const dec = (v: unknown) => typeof v === "string" && /^\d+$/.test(v);
    if (!isRecord(j) || !isNonNegInt(j.next) || !isNonNegInt(j.floor) || j.next < j.floor || !Array.isArray(j.sends)) throw new StoreError("perpSends malformed");
    if (j.flush !== undefined && !(isRecord(j.flush) && Array.isArray(j.flush.nonces) && (j.flush.nonces as unknown[]).every(isNonNegInt) && (j.flush.doneAt === undefined || dec(j.flush.doneAt)))) {
      throw new StoreError("perpSends.flush malformed");
    }
    for (const v of j.sends as unknown[]) {
      if (
        !isRecord(v) ||
        !isNonNegInt(v.nonce) ||
        (v.nonce as number) + 64 < (j.floor as number) ||
        (v.nonce as number) >= (j.next as number) ||
        !hex(v.hash, 32) ||
        !hex(v.raw) ||
        !dec(v.maxFee) ||
        !dec(v.tip) ||
        !dec(v.atBlock) ||
        !["protect", "filler", "canceller"].includes(v.kind as string) ||
        (v.key !== undefined && typeof v.key !== "string") ||
        (v.account !== undefined && !(typeof v.account === "string" && isAddress(v.account)))
      ) {
        throw new StoreError("perpSends: a version is malformed");
      }
      // the bytes a re-broadcast would send must be the version the journal names (review of v5, Low)
      if (v.raw !== "0x") {
        let ok = false;
        try {
          ok = keccak256(v.raw as Hex) === (v.hash as string).toLowerCase() && parseTransaction(v.raw as Hex).nonce === v.nonce;
        } catch {
          ok = false;
        }
        if (!ok) throw new StoreError(`perpSends: the bytes under nonce ${String(v.nonce)} are not the transaction the journal names`);
      }
    }
  }

  const accountIds = new Set<string>();
  for (const a of doc.accounts as unknown[]) {
    if (!isRecord(a) || typeof a.account !== "string" || !codec.isId(a.account)) throw new StoreError("account record malformed");
    const id = codec.normalize(a.account);
    if (accountIds.has(id)) throw new DuplicateIdError("account", id);
    accountIds.add(id);
    if (typeof a.owner !== "string" || !codec.isId(a.owner)) throw new StoreError(`account ${id}: owner malformed`);
    if (!isRecord(a.ladder) || !Array.isArray(a.ladder.fired)) throw new StoreError(`account ${id}: ladder malformed`);
    if (a.episode !== null && !isNonNegInt(a.episode)) throw new StoreError(`account ${id}: episode malformed`);
    if (a.episode !== null && a.episode > (doc.counters as { episode: number }).episode) {
      throw new StoreError(`account ${id}: episode ${a.episode} exceeds counter`);
    }
    if (!isNonNegInt(a.unknownStreak)) throw new StoreError(`account ${id}: unknownStreak malformed`);
    if (a.entryHf !== undefined && a.entryHf !== null && !(typeof a.entryHf === "number" && Number.isFinite(a.entryHf) && a.entryHf > 0)) {
      throw new StoreError(`account ${id}: entryHf malformed`);
    }
    if (a.crossChain !== undefined) {
      const c = a.crossChain as Record<string, unknown>;
      const statuses = ["linked", "half-linked-solana", "half-linked-base", "unlinked", "unknown"];
      if (!c || typeof c !== "object" || !statuses.includes(String(c.status)) || typeof c.checkedAt !== "string" || (c.baseAccount !== null && typeof c.baseAccount !== "string") || (c.recipientOnBase !== null && typeof c.recipientOnBase !== "string")) {
        throw new StoreError(`account ${id}: crossChain malformed`);
      }
    }
  }
  const keys = new Set<string>();
  for (const d of doc.dispatches as unknown[]) {
    if (!isRecord(d) || typeof d.key !== "string") throw new StoreError("dispatch record malformed");
    if (keys.has(d.key)) throw new DuplicateIdError("dispatch", d.key);
    keys.add(d.key);
    if (!isNonNegInt(d.episode) || !isNonNegInt(d.seq)) throw new StoreError(`dispatch ${d.key}: counters malformed`);
    const c = doc.counters as { episode: number; dispatchSeq: number };
    if (d.episode > c.episode || d.seq > c.dispatchSeq) {
      throw new StoreError(`dispatch ${d.key}: exceeds persisted counters (store rolled back?)`);
    }
    if (typeof d.status !== "string" || !DISPATCH_STATUSES.includes(d.status as DispatchStatus)) {
      throw new StoreError(`dispatch ${d.key}: status malformed`);
    }
    if (!isNonNegInt(d.attempts)) throw new StoreError(`dispatch ${d.key}: attempts malformed`);
    // RT-20261126-15 (triage bypass): every keeper's ladder (Base, Solana, perps) names its rungs with these four ids; a
    // record with any other rung was not written by a keeper, and its action and disarm level would be taken on trust.
    if (typeof d.rung !== "string" || !LADDER_RUNG_IDS.includes(d.rung)) throw new StoreError(`dispatch ${d.key}: rung malformed`);
    if (d.closeLeftOver !== undefined && !isNonNegInt(d.closeLeftOver)) throw new StoreError(`dispatch ${d.key}: closeLeftOver malformed`);
    if (d.sentTxHash !== undefined && !(typeof d.sentTxHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(d.sentTxHash))) throw new StoreError(`dispatch ${d.key}: sentTxHash malformed`);
    if (d.sentVersions !== undefined) {
      const ok =
        Array.isArray(d.sentVersions) &&
        d.sentVersions.every(
          (v) => !!v && typeof v === "object" && typeof v.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(v.hash) && typeof v.maxFeePerGas === "string" && /^\d{1,78}$/.test(v.maxFeePerGas) && typeof v.maxPriorityFeePerGas === "string" && /^\d{1,78}$/.test(v.maxPriorityFeePerGas) && (v.raw === undefined || (typeof v.raw === "string" && /^0x(?:[0-9a-fA-F]{2}){1,131072}$/.test(v.raw)))
        );
      if (!ok) throw new StoreError(`dispatch ${d.key}: sentVersions malformed`);
    }
    if (d.sentNonceAt !== undefined && !(typeof d.sentNonceAt === "string" && Number.isFinite(Date.parse(d.sentNonceAt)))) throw new StoreError(`dispatch ${d.key}: sentNonceAt malformed`);
    if (d.firstSentAt !== undefined && !(typeof d.firstSentAt === "string" && Number.isFinite(Date.parse(d.firstSentAt)))) throw new StoreError(`dispatch ${d.key}: firstSentAt malformed`);
    if (d.latestSendAt !== undefined && !(typeof d.latestSendAt === "string" && Number.isFinite(Date.parse(d.latestSendAt)))) throw new StoreError(`dispatch ${d.key}: latestSendAt malformed`);
    if (d.disarmHf !== undefined && !(typeof d.disarmHf === "number" && Number.isFinite(d.disarmHf) && d.disarmHf > 0)) {
      throw new StoreError(`dispatch ${d.key}: disarmHf malformed`);
    }
    if (d.entryHf !== undefined && d.entryHf !== null && !(typeof d.entryHf === "number" && Number.isFinite(d.entryHf) && d.entryHf > 0)) {
      throw new StoreError(`dispatch ${d.key}: entryHf malformed`);
    }
    if (d.bridge !== undefined) {
      const b = d.bridge as Record<string, unknown>;
      const stages = ["burn-sent", "burn-confirmed", "attested", "delivered"];
      if (!b || typeof b !== "object" || b.chain !== "base" || !stages.includes(String(b.stage)) || typeof b.burnTxHash !== "string" || !/^\d+$/.test(String(b.amountUsdc))) {
        throw new StoreError(`dispatch ${d.key}: bridge malformed`);
      }
      if (b.baseAccount !== undefined && !(typeof b.baseAccount === "string" && /^0x[0-9a-fA-F]{40}$/.test(b.baseAccount))) throw new StoreError(`dispatch ${d.key}: bridge.baseAccount malformed`);
      if (b.minFinalityThreshold !== undefined && !(b.minFinalityThreshold === 1000 || b.minFinalityThreshold === 2000)) throw new StoreError(`dispatch ${d.key}: bridge.minFinalityThreshold malformed`);
      if (b.maxFeeBps !== undefined && !isNonNegInt(b.maxFeeBps)) throw new StoreError(`dispatch ${d.key}: bridge.maxFeeBps malformed`);
      if (b.attestationMismatches !== undefined && !isNonNegInt(b.attestationMismatches)) throw new StoreError(`dispatch ${d.key}: bridge.attestationMismatches malformed`);
      // Red team 2026-11-21: every field the stage machine hands to a URL, a receipt read or a delivery is held
      // to the shape the keeper itself writes, so an edited store fails at load rather than mid-crossing.
      const hex32 = (x: unknown) => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
      const hexAny = (x: unknown) => typeof x === "string" && /^0x[0-9a-fA-F]*$/.test(x) && x.length % 2 === 0;
      if (!hex32(b.burnTxHash)) throw new StoreError(`dispatch ${d.key}: bridge.burnTxHash malformed`);
      if (b.nonce !== undefined && !hex32(b.nonce)) throw new StoreError(`dispatch ${d.key}: bridge.nonce malformed`);
      if (b.recipient !== undefined && !hex32(b.recipient)) throw new StoreError(`dispatch ${d.key}: bridge.recipient malformed`);
      if (b.messageHex !== undefined && !hexAny(b.messageHex)) throw new StoreError(`dispatch ${d.key}: bridge.messageHex malformed`);
      if (b.attestationHex !== undefined && !hexAny(b.attestationHex)) throw new StoreError(`dispatch ${d.key}: bridge.attestationHex malformed`);
      if (b.deliveredAmountUsdc !== undefined && !/^\d+$/.test(String(b.deliveredAmountUsdc))) throw new StoreError(`dispatch ${d.key}: bridge.deliveredAmountUsdc malformed`);
      if (b.deliveryCostLamports !== undefined && !(typeof b.deliveryCostLamports === "string" && /^(0|[1-9]\d{0,19})$/.test(b.deliveryCostLamports) && BigInt(b.deliveryCostLamports) <= 0xffffffffffffffffn)) throw new StoreError(`dispatch ${d.key}: bridge.deliveryCostLamports malformed`);
    }
    if (d.txHash !== undefined && !(typeof d.txHash === "string" && codec.isTxHash(d.txHash))) {
      throw new StoreError(`dispatch ${d.key}: txHash malformed`);
    }
    if (d.perp !== undefined) {
      const p = d.perp as Record<string, unknown>;
      const digits = (x: unknown) => typeof x === "string" && /^\d+$/.test(x);
      const signed = (x: unknown) => typeof x === "string" && /^-?\d+$/.test(x);
      if (!p || typeof p !== "object" || !isNonNegInt(p.rung) || !digits(p.topUpE6) || !digits(p.reduceSz) || !signed(p.sziBefore) || !digits(p.spotE6Before)) {
        throw new StoreError(`dispatch ${d.key}: perp intent malformed`);
      }
    }
    if (d.venueBooks !== undefined) {
      if (!Array.isArray(d.venueBooks)) throw new StoreError(`dispatch ${d.key}: venueBooks malformed`);
      for (const b of d.venueBooks as unknown[]) {
        const digits = (x: unknown) => typeof x === "string" && /^\d+$/.test(x);
        if (!isRecord(b) || typeof b.venue !== "string" || !codec.isId(b.venue) || !digits(b.debtUsdc) || !digits(b.hfWad)) {
          throw new StoreError(`dispatch ${d.key}: venueBooks entry malformed`);
        }
      }
    }
  }
  return doc as unknown as StoreState<Id, Tx>;
}

/** Parse + validate, with the corrupt-JSON message the operator sees. */
export function parseStore<Id extends string = Address, Tx extends string = Hex>(raw: string, path: string, codec: IdCodec = EVM_ID_CODEC): StoreState<Id, Tx> {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new StoreError(`${path} is not valid JSON — refusing to start on a corrupt store`);
  }
  return validateState<Id, Tx>(migrateDoc(doc), codec);
}

/** v2 → v3: the persisted tick counter that drives rotation did not exist. */
function migrateDoc(doc: unknown): unknown {
  if (!isRecord(doc)) return doc;
  if (doc.version === 2 && isRecord(doc.counters)) {
    return { ...doc, version: STORE_VERSION, counters: { ...doc.counters, tick: 0 } };
  }
  return doc;
}

function migrate<Id extends string, Tx extends string>(s: StoreState<Id, Tx>): StoreState<Id, Tx> {
  return s;
}

export interface KeeperStoreOptions {
  /** Injected for tests; defaults to process.pid. */
  pid?: number;
  /**
   * A lock whose heartbeat is older than this is reclaimable. Pid liveness is
   * NOT consulted: it answers about the checking process's pid namespace, and
   * it is wrong in both directions (stolen locks across containers; a reused
   * pid blocking a restart for ever).
   */
  lockStaleMs?: number;
  /** Injected for tests. */
  now?: () => Date;
  /** Terminal dispatch records kept per account (older ones are pruned). */
  keepTerminalPerAccount?: number;
  /** Owner-notification history entries kept per account (oldest dropped first). */
  ownerNotifyHistoryCap?: number;
  /**
   * Test hook for the raw write. Defaults to `writeSync`. A short return is
   * exactly what `write(2)` does on ENOSPC, and discarding it is what silently
   * truncated the store (audit C-HIGH-4) — so it must be testable.
   */
  writeChunk?: (fd: number, buf: Buffer, offset: number, length: number) => number;
  /**
   * Test hooks for the two calls `persist()` makes after the fsync: the rename that publishes the new store and the
   * read-back that verifies it. Default to `fs/promises`. A real disk fails them with EACCES, EIO, EXDEV… and that
   * failure must poison the store like any other failed write (Next up, beside RT-20261126-32).
   */
  fsOps?: { rename?: (from: string, to: string) => Promise<void>; readFile?: (path: string) => Promise<string> };
  /** How ids look on this chain. Defaults to EVM (0x, lower-cased); the Solana keeper passes BASE58_ID_CODEC. */
  idCodec?: IdCodec;
}

export const STORE_DEFAULTS = {
  lockStaleMs: 5 * 60_000,
  keepTerminalPerAccount: 50,
  ownerNotifyHistoryCap: 20,
} as const;

const TERMINAL_STATUSES: readonly DispatchStatus[] = ["CONFIRMED", "NOTIFIED", "SUPERSEDED", "ABANDONED"];

export class KeeperStore<Id extends string = Address, Tx extends string = Hex> {
  private state: StoreState<Id, Tx> | null = null;
  private fingerprint: Fingerprint | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private locked = false;
  private readonly lockPath: string;
  private readonly bakPath: string;
  private readonly pid: number;
  private readonly lockStaleMs: number;
  private readonly keepTerminalPerAccount: number;
  private readonly ownerNotifyHistoryCap: number;
  private readonly writeChunk: (fd: number, buf: Buffer, offset: number, length: number) => number;
  private readonly renameFile: (from: string, to: string) => Promise<void>;
  private readonly readBack: (path: string) => Promise<string>;
  private readonly now: () => Date;
  readonly codec: IdCodec;
  /** Random per-process id written into the lock and re-verified before every write. */
  readonly instanceId: string = randomUUID();
  /** Set once an unrecoverable store error happens; every later write repeats it. */
  private fatalError: Error | null = null;
  /** True when this store was loaded from `<path>.bak` after the primary was corrupt. */
  recoveredFromBackup = false;

  constructor(
    readonly path: string,
    opts: KeeperStoreOptions = {}
  ) {
    if (!isAbsolute(path)) throw new StoreError(`path must be absolute: ${path}`);
    this.lockPath = `${path}.lock`;
    this.bakPath = `${path}.bak`;
    this.pid = opts.pid ?? process.pid;
    this.lockStaleMs = opts.lockStaleMs ?? STORE_DEFAULTS.lockStaleMs;
    this.keepTerminalPerAccount = opts.keepTerminalPerAccount ?? STORE_DEFAULTS.keepTerminalPerAccount;
    this.ownerNotifyHistoryCap = opts.ownerNotifyHistoryCap ?? STORE_DEFAULTS.ownerNotifyHistoryCap;
    this.writeChunk = opts.writeChunk ?? ((fd, buf, offset, length) => writeSync(fd, buf, offset, length));
    this.renameFile = opts.fsOps?.rename ?? ((from, to) => rename(from, to));
    this.readBack = opts.fsOps?.readFile ?? ((p) => readFile(p, "utf8"));
    this.now = opts.now ?? (() => new Date());
    this.codec = opts.idCodec ?? EVM_ID_CODEC;
  }

  /** Normalise an id the way this store's chain does (lower-case on EVM, verbatim on Solana). */
  private id(v: string): Id {
    return this.codec.normalize(v) as Id;
  }

  /** The error that poisoned this store, if any. The keeper exits on it. */
  get fatal(): Error | null {
    return this.fatalError;
  }

  private poison<T extends Error>(e: T): T {
    if (isFatalStoreError(e)) this.fatalError = e;
    return e;
  }

  // ---- lifecycle ----------------------------------------------------------

  async open(): Promise<void> {
    if (this.locked) return;
    await mkdir(dirname(this.path), { recursive: true });
    await this.acquireLock();
    try {
      await this.loadFromDisk();
    } catch (e) {
      await this.releaseLock();
      throw e;
    }
  }

  async close(): Promise<void> {
    await this.queue; // drain
    await this.releaseLock();
    this.state = null;
    this.fingerprint = null;
  }

  private lockBody(): string {
    return JSON.stringify({
      instanceId: this.instanceId,
      pid: this.pid,
      host: hostname(),
      at: this.now().toISOString(),
      heartbeatAt: this.now().toISOString(),
    });
  }

  private async acquireLock(): Promise<void> {
    const tmp = `${this.lockPath}.${this.pid}.${process.hrtime.bigint().toString(36)}`;
    await writeFile(tmp, this.lockBody());
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await link(tmp, this.lockPath);
          this.locked = true;
          return;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          const holder = await this.readLockHolder();
          const heartbeatAgeMs =
            holder && holder.heartbeatAt ? this.now().getTime() - Date.parse(holder.heartbeatAt) : Number.POSITIVE_INFINITY;
          if (attempt === 0 && (!holder || heartbeatAgeMs > this.lockStaleMs)) {
            // The holder stopped heartbeating: it is gone, whatever its pid says
            // (a pid can be reused, and a pid from another namespace is not ours
            // to judge). Reclaim once.
            await unlink(this.lockPath).catch(() => undefined);
            continue;
          }
          throw new StoreLockedError(
            holder
              ? `held by pid ${holder.pid} on ${holder.host} since ${holder.at} (heartbeat ${Math.round(heartbeatAgeMs / 1000)}s ago; reclaimable after ${Math.round(this.lockStaleMs / 1000)}s)`
              : `${this.lockPath} exists`
          );
        }
      }
      throw new StoreLockedError("could not acquire after reclaim");
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  /** Refresh the heartbeat and prove the lock is still ours. Fatal if it is not. */
  private async assertLockOurs(): Promise<void> {
    if (!this.locked) throw this.poison(new StoreLockLostError("this process does not hold the lock"));
    const holder = await this.readLockHolder();
    if (!holder) throw this.poison(new StoreLockLostError(`${this.lockPath} vanished — another writer may have reclaimed it`));
    if (holder.instanceId !== undefined && holder.instanceId !== this.instanceId) {
      throw this.poison(new StoreLockLostError(`held by another instance (${holder.instanceId}) — two writers on one store`));
    }
    await writeFile(this.lockPath, this.lockBody()).catch(() => undefined);
  }

  private async readLockHolder(): Promise<{ pid: number; host: string; at: string; heartbeatAt?: string; instanceId?: string } | null> {
    try {
      const raw = await readFile(this.lockPath, "utf8");
      const j = JSON.parse(raw) as Record<string, unknown>;
      if (typeof j.pid === "number" && typeof j.host === "string") {
        return {
          pid: j.pid,
          host: j.host,
          at: typeof j.at === "string" ? j.at : "?",
          heartbeatAt: typeof j.heartbeatAt === "string" ? j.heartbeatAt : typeof j.at === "string" ? j.at : undefined,
          instanceId: typeof j.instanceId === "string" ? j.instanceId : undefined,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private async releaseLock(): Promise<void> {
    if (!this.locked) return;
    this.locked = false;
    await unlink(this.lockPath).catch(() => undefined);
  }

  private async loadFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = emptyState<Id, Tx>(this.codec);
        await this.persist();
        return;
      }
      throw e;
    }
    try {
      this.state = migrate(parseStore<Id, Tx>(raw, this.path, this.codec));
      this.fingerprint = await this.fingerprintOf(raw);
      return;
    } catch (primary) {
      // The primary store is unreadable. Before refusing to start — which is
      // an unstartable keeper and a crash-looping supervisor, i.e. every
      // account unprotected — try the last good copy we kept beside it.
      let bak: string;
      try {
        bak = await readFile(this.bakPath, "utf8");
      } catch {
        throw primary;
      }
      let recovered: StoreState<Id, Tx>;
      try {
        recovered = migrate(parseStore<Id, Tx>(bak, this.bakPath, this.codec));
      } catch {
        throw primary;
      }
      this.state = recovered;
      this.recoveredFromBackup = true;
      await this.persist(); // rewrite the primary from the recovered state
    }
  }

  private async fingerprintOf(content: string): Promise<Fingerprint> {
    const st = await stat(this.path);
    return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256: sha256(content) };
  }

  /** Throws StoreTamperedError when the file no longer matches our last write. */
  async assertUntampered(): Promise<void> {
    if (!this.fingerprint) return;
    let st;
    try {
      st = await stat(this.path);
    } catch {
      throw this.poison(new StoreTamperedError("store file vanished"));
    }
    const fp = this.fingerprint;
    if (st.size !== fp.size || st.ino !== fp.ino || st.mtimeMs !== fp.mtimeMs) {
      const raw = await readFile(this.path, "utf8").catch(() => "");
      if (sha256(raw) !== fp.sha256) throw this.poison(new StoreTamperedError(`${this.path} changed on disk since last write`));
      // Same content, different metadata (e.g. copied back): accept and re-pin.
      this.fingerprint = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256: fp.sha256 };
    }
  }

  /**
   * Atomic, VERIFIED write: temp file → every byte written → fstat the fd →
   * fsync → keep the previous store as `<path>.bak` → rename.
   *
   * The `writeSync` loop and the `fstat` are the fix for audit C-HIGH-4: on a
   * full disk `write(2)` returns a short count instead of throwing, so the old
   * one-shot `writeSync(fd, content)` fsync'd and renamed a TRUNCATED file over
   * a good store, reported success to every caller, and left a keeper that
   * could never restart.
   */
  private async persist(): Promise<void> {
    if (!this.state) throw new StoreError("not open");
    const content = JSON.stringify(this.state, null, 2);
    const bytes = Buffer.from(content, "utf8");
    const tmp = `${this.path}.tmp.${this.pid}.${process.hrtime.bigint().toString(36)}`;
    let fd: number | null = null;
    try {
      fd = openSync(tmp, "w", 0o600);
      let written = 0;
      while (written < bytes.length) {
        const n = this.writeChunk(fd, bytes, written, bytes.length - written);
        if (n <= 0) {
          throw this.poison(
            new StoreWriteError(`wrote ${written} of ${bytes.length} bytes to ${tmp} and made no progress (disk full?)`)
          );
        }
        written += n;
      }
      const st = fstatSync(fd);
      if (st.size !== bytes.length) {
        throw this.poison(new StoreWriteError(`${tmp} is ${st.size} bytes on disk, expected ${bytes.length} (disk full?)`));
      }
      fsyncSync(fd);
    } catch (e) {
      if (fd !== null) closeSync(fd);
      fd = null;
      await unlink(tmp).catch(() => undefined);
      throw e instanceof StoreError ? e : this.poison(new StoreWriteError(`${tmp}: ${(e as Error).message}`));
    } finally {
      if (fd !== null) closeSync(fd);
    }
    // Last-good copy, best effort: a corrupt primary then degrades to
    // "resume from the previous store" instead of "never start again".
    await copyFile(this.path, this.bakPath).catch(() => undefined);
    // Publish and verify. Every failure here is a failed write and poisons the store: a raw EACCES / EIO / EXDEV
    // from the rename, the read-back or the stat used to escape as a plain Node error, which no keeper's fatal check
    // recognised, so a keeper that could no longer record what it did kept acting (Next up, beside RT-20261126-32).
    // A rename that fails leaves the old primary in place; its temp file is removed. A read-back or stat that fails
    // after the rename landed leaves the NEW content on disk while memory rolls back — the store is poisoned, so the
    // keeper stops and the restart re-reads the disk.
    try {
      await this.renameFile(tmp, this.path);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw this.poison(new StoreWriteError(`rename ${tmp} → ${this.path}: ${errText(e)}`));
    }
    let onDisk: string;
    try {
      // Fingerprint the FILE, not the intended content: hashing what we meant to
      // write is how a truncation stayed invisible.
      onDisk = await this.readBack(this.path);
    } catch (e) {
      throw this.poison(new StoreWriteError(`read-back of ${this.path} after rename: ${errText(e)}`));
    }
    if (onDisk.length !== content.length) {
      throw this.poison(new StoreWriteError(`${this.path} is ${onDisk.length} chars after rename, expected ${content.length}`));
    }
    try {
      this.fingerprint = await this.fingerprintOf(onDisk);
    } catch (e) {
      throw this.poison(new StoreWriteError(`stat of ${this.path} after rename: ${errText(e)}`));
    }
    // Bring the last-good copy up to THIS write (K-L3). Until here `.bak` held the state before it, which is
    // the right thing to have had while the rename could still go wrong; now that the primary is verified, a
    // copy one write old would lose exactly the record a recovery most needs. Best effort and atomic: a
    // failure leaves the previous (older, still valid) copy in place and never harms the primary.
    await this.refreshBackup(bytes).catch(() => undefined);
  }

  /** `<path>.bak` := the bytes just verified on the primary, through its own temp file and rename. */
  private async refreshBackup(bytes: Buffer): Promise<void> {
    const tmp = `${this.bakPath}.tmp.${this.pid}.${process.hrtime.bigint().toString(36)}`;
    try {
      await writeFile(tmp, bytes, { mode: 0o600 });
      const st = await stat(tmp);
      if (st.size !== bytes.length) throw new StoreWriteError(`${tmp} is ${st.size} bytes on disk, expected ${bytes.length}`);
      await rename(tmp, this.bakPath);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
  }

  // ---- reads --------------------------------------------------------------

  private snapshot(): StoreState<Id, Tx> {
    if (!this.state) throw new StoreError("not open");
    return this.state;
  }

  getState(): Readonly<StoreState<Id, Tx>> {
    return structuredClone(this.snapshot());
  }

  listAccounts(): AccountRecord<Id>[] {
    return structuredClone(this.snapshot().accounts);
  }

  getAccount(account: Id): AccountRecord<Id> | undefined {
    const id = this.id(account);
    const a = this.snapshot().accounts.find((x) => x.account === id);
    return a ? structuredClone(a) : undefined;
  }

  /** An account's owner-notification history, oldest first, capped. */
  getOwnerNotifyHistory(account: Id): OwnerNotifyEntry[] {
    const id = this.id(account);
    const a = this.snapshot().accounts.find((x) => x.account === id);
    if (a) return structuredClone(a.notifyHistory ?? []);
    // Not registered yet: whatever was recorded for it is waiting in the deferred bucket.
    return structuredClone(this.snapshot().deferredNotify?.[id] ?? []);
  }

  /** RT-20261129-11: the ids `venue` minted for `account` (see `StoreState.lpMints`); empty for any other venue's record. */
  lpMintsOf(account: string, venue: string): ReadonlySet<bigint> {
    const m = this.snapshot().lpMints;
    if (!m || m.venue !== venue.toLowerCase()) return new Set();
    return new Set((m.byAccount[account.toLowerCase()] ?? []).map((x) => BigInt(x)));
  }

  /**
   * RT-20261129-11, triage bypass 2: the first block whose mints for `account` the record left out (see
   * `StoreState.lpMints.incomplete`), or null when its record is whole (or for another venue).
   */
  lpMintsIncompleteFrom(account: string, venue: string): bigint | null {
    const m = this.snapshot().lpMints;
    if (!m || m.venue !== venue.toLowerCase()) return null;
    const b = m.incomplete?.[account.toLowerCase()];
    return b === undefined ? null : BigInt(b);
  }

  /** The last block of `venue`'s log the record has read, or null before its first window (or for another venue). */
  lpMintsCursorFor(venue: string): bigint | null {
    const m = this.snapshot().lpMints;
    return m && m.venue === venue.toLowerCase() ? BigInt(m.lastScannedBlock) : null;
  }

  /** The perps send journal (see `StoreState.perpSends`), or null before the keeper has signed. */
  snapshotPerpSends(): PerpSendJournalState | null {
    const j = this.snapshot().perpSends;
    return j ? structuredClone(j) : null;
  }

  getDispatch(key: string): DispatchRecord<Id, Tx> | undefined {
    const d = this.snapshot().dispatches.find((x) => x.key === key);
    return d ? structuredClone(d) : undefined;
  }

  listDispatches(filter?: { account?: Id; status?: DispatchStatus }): DispatchRecord<Id, Tx>[] {
    const acc = filter?.account ? this.id(filter.account) : undefined;
    return structuredClone(
      this.snapshot().dispatches.filter(
        (d) => (acc === undefined || d.account === acc) && (filter?.status === undefined || d.status === filter.status)
      )
    );
  }

  /**
   * What the keeper has paid on Solana to deliver cross-chain burns, per account (BACKLOG O-3, 2026-11-22): the
   * sum of `bridge.deliveryCostLamports` over the delivered records, with the delivered records whose cost is
   * unknown counted beside it rather than guessed. It covers the records the store STILL HOLDS — terminal
   * records past `keepTerminalPerAccount` are pruned, and their costs with them — so it is a figure for the
   * window kept, not a lifetime ledger.
   */
  deliveryCosts(filter?: { account?: Id }): { account: Id; lamports: bigint; costed: number; unknown: number }[] {
    const acc = filter?.account ? this.id(filter.account) : undefined;
    const by = new Map<Id, { account: Id; lamports: bigint; costed: number; unknown: number }>();
    for (const d of this.snapshot().dispatches) {
      if (acc !== undefined && d.account !== acc) continue;
      if (d.bridge?.stage !== "delivered") continue;
      const row = by.get(d.account) ?? { account: d.account, lamports: 0n, costed: 0, unknown: 0 };
      if (d.bridge.deliveryCostLamports !== undefined) {
        row.lamports += BigInt(d.bridge.deliveryCostLamports);
        row.costed += 1;
      } else row.unknown += 1;
      by.set(d.account, row);
    }
    return [...by.values()];
  }

  get counters(): Readonly<StoreState<Id, Tx>["counters"]> {
    return { ...this.snapshot().counters };
  }

  get cursor(): bigint | null {
    const c = this.snapshot().cursor;
    return c ? BigInt(c.lastScannedBlock) : null;
  }

  // ---- writes (serialised, atomic, tamper-checked) ------------------------

  /**
   * Apply `fn` to the state and persist. Mutations are serialised; the state
   * handed to `fn` is the live object — return normally to commit, throw to
   * roll back (the in-memory copy is restored from the last persisted JSON).
   */
  /** What this store belongs to, if it has been told. */
  get identity(): StoreIdentity | null {
    const i = this.snapshot().identity;
    return i ? structuredClone(i) : null;
  }

  /**
   * Tie this store to the keeper opening it (K-5). On a store with no identity, the expected one is written
   * (`adopted`); otherwise every field is compared and the first difference throws `StoreIdentityError` naming it.
   * An anchor the store does not record yet is added, never compared. The discovery start follows the cursor:
   * while nothing has been scanned (no cursor), discovery starts where it is configured, so the record follows
   * the configuration either way (RI-keepers-1 — a record that drifted from what was scanned let a later run
   * skip blocks unseen). Once a cursor exists, a LATER start changes nothing (the cursor is past it) and an
   * EARLIER one is refused, because the cursor would skip the blocks between. Call it right after `open()`,
   * and close the store if it throws.
   */
  async bindIdentity(expected: StoreIdentity): Promise<{ adopted: boolean }> {
    const have = this.snapshot().identity;
    if (have) {
      if (have.keeper !== expected.keeper) throw new StoreIdentityError("keeper", `${this.path} is the ${have.keeper} keeper's store; this is the ${expected.keeper} keeper`);
      if (have.chain !== expected.chain) throw new StoreIdentityError("chain", `${this.path} belongs to chain ${have.chain}; this keeper is on ${expected.chain}`);
      for (const [k, v] of Object.entries(expected.anchors)) {
        const was = have.anchors[k];
        if (was !== undefined && was !== v) throw new StoreIdentityError(k, `${this.path} belongs to ${k} ${was}; this keeper is configured with ${v}`);
      }
      const scanned = this.snapshot().cursor;
      if (scanned !== null && have.discoveryFromBlock !== undefined && expected.discoveryFromBlock !== undefined && BigInt(expected.discoveryFromBlock) < BigInt(have.discoveryFromBlock)) {
        throw new StoreIdentityError(
          "discoveryFromBlock",
          `${this.path} has discovered from block ${have.discoveryFromBlock} up to ${scanned.lastScannedBlock}; asked to start at ${expected.discoveryFromBlock}, its cursor would never scan the blocks between`
        );
      }
      const added = Object.keys(expected.anchors).filter((k) => have.anchors[k] === undefined);
      const fromAdded =
        expected.discoveryFromBlock !== undefined && (have.discoveryFromBlock === undefined || (scanned === null && have.discoveryFromBlock !== expected.discoveryFromBlock));
      if (added.length === 0 && !fromAdded) return { adopted: false };
      await this.mutate((s) => {
        for (const k of added) s.identity!.anchors[k] = expected.anchors[k]!;
        if (fromAdded) s.identity!.discoveryFromBlock = expected.discoveryFromBlock;
      });
      return { adopted: false };
    }
    await this.mutate((s) => {
      s.identity = structuredClone(expected);
    });
    return { adopted: true };
  }

  mutate<T>(fn: (s: StoreState<Id, Tx>) => T): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.fatalError) throw this.fatalError;
      if (!this.locked) throw new StoreError("not open");
      await this.assertLockOurs();
      await this.assertUntampered();
      const before = JSON.stringify(this.state);
      let result: T;
      try {
        result = fn(this.snapshot());
        validateState(JSON.parse(JSON.stringify(this.state)), this.codec);
      } catch (e) {
        this.state = JSON.parse(before) as StoreState<Id, Tx>;
        throw e;
      }
      try {
        await this.persist();
      } catch (e) {
        this.state = JSON.parse(before) as StoreState<Id, Tx>;
        throw e;
      }
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  registerAccount(rec: { account: Id; owner: Id; discoveredAtBlock: bigint }, now: Date): Promise<AccountRecord<Id>> {
    return this.mutate((s) => {
      const id = this.id(rec.account);
      if (s.accounts.some((a) => a.account === id)) throw new DuplicateIdError("account", id);
      return structuredClone(this.addAccount(s, rec, now));
    });
  }

  /**
   * A discovery window's accounts and the cursor past it, in ONE whole-store write (RT-20261124-18: anyone can mint
   * accounts, and one write per account cost 300 fsyncs for 300 minted ones). An account already registered (a
   * window re-scanned after a crash) is skipped, as `registerAccount`'s `DuplicateIdError` was. Returns the ids
   * registered now.
   */
  registerAccounts(list: readonly { account: Id; owner: Id; discoveredAtBlock: bigint }[], lastScannedBlock: bigint, now: Date): Promise<Id[]> {
    return this.mutate((s) => {
      const prev = s.cursor ? BigInt(s.cursor.lastScannedBlock) : -1n;
      if (lastScannedBlock < prev) throw new StoreError(`cursor cannot move backwards (${prev} → ${lastScannedBlock})`);
      const known = new Set(s.accounts.map((a) => a.account));
      const added: Id[] = [];
      for (const rec of list) {
        const id = this.id(rec.account);
        if (known.has(id)) continue;
        known.add(id);
        this.addAccount(s, rec, now);
        added.push(id);
      }
      // RT-20261129-11, triage bypass 4: discovery read past a block passed over at its very first block — the cursor
      // stays unset (just before block 0) while the accounts after it are registered.
      if (lastScannedBlock >= 0n) s.cursor = { lastScannedBlock: lastScannedBlock.toString() };
      return added;
    });
  }

  private addAccount(s: StoreState<Id, Tx>, rec: { account: Id; owner: Id; discoveredAtBlock: bigint }, now: Date): AccountRecord<Id> {
    const id = this.id(rec.account);
    const a: AccountRecord<Id> = {
      account: id,
      owner: this.id(rec.owner),
      discoveredAtBlock: rec.discoveredAtBlock.toString(),
      addedAt: now.toISOString(),
      ladder: { fired: [] },
      episode: null,
      lastHf: null,
      lastValuation: null,
      lastEvaluatedAt: null,
      unknownStreak: 0,
    };
    // Entries recorded before discovery reached this account (audit wave 2, N-MED-1).
    const deferred = s.deferredNotify?.[id];
    if (deferred && deferred.length) {
      a.notifyHistory = deferred;
      delete s.deferredNotify![id];
    }
    s.accounts.push(a);
    return a;
  }

  updateAccount(account: Id, patch: Partial<Omit<AccountRecord<Id>, "account" | "owner">>): Promise<AccountRecord<Id>> {
    return this.mutate((s) => {
      const id = this.id(account);
      const a = s.accounts.find((x) => x.account === id);
      if (!a) throw new StoreError(`account ${id} not registered`);
      Object.assign(a, patch);
      return structuredClone(a);
    });
  }

  /**
   * Several accounts' patches in ONE whole-store write (RT-20261124-18: the monitor's per-tick bookkeeping). Patches
   * are applied in order; an unregistered account refuses the whole write, as `updateAccount` refuses one.
   */
  updateAccounts(patches: readonly { account: Id; patch: Partial<Omit<AccountRecord<Id>, "account" | "owner">> }[]): Promise<void> {
    if (patches.length === 0) return Promise.resolve();
    return this.mutate((s) => {
      const byId = new Map(s.accounts.map((a) => [a.account, a]));
      const found = patches.map((p) => {
        const id = this.id(p.account);
        const a = byId.get(id);
        if (!a) throw new StoreError(`account ${id} not registered`);
        return { a, patch: p.patch };
      });
      for (const { a, patch } of found) Object.assign(a, patch);
    });
  }

  /**
   * Append one entry to `account`'s owner-notification history, capped at
   * `ownerNotifyHistoryCap` PER KIND (oldest of that kind dropped first). An account that is not
   * registered yet gets the entry in a deferred bucket that `registerAccount` attaches later —
   * never dropped, never a delivery failure (audit wave 2, N-MED-1 / N-LOW-1).
   */
  recordOwnerNotification(account: Id, entry: OwnerNotifyEntry): Promise<OwnerNotifyEntry[]> {
    return this.mutate((s) => {
      const id = this.id(account);
      const a = s.accounts.find((x) => x.account === id);
      const list = a ? (a.notifyHistory ?? (a.notifyHistory = [])) : ((s.deferredNotify ??= {})[id] ??= []);
      list.push(entry);
      this.capPerKind(list, entry.kind);
      return structuredClone(list);
    });
  }

  private capPerKind(list: OwnerNotifyEntry[], kind: string): void {
    let count = list.filter((e) => e.kind === kind).length;
    for (let i = 0; i < list.length && count > this.ownerNotifyHistoryCap; ) {
      if (list[i].kind === kind) {
        list.splice(i, 1);
        count -= 1;
      } else {
        i += 1;
      }
    }
  }

  /**
   * RT-20261129-11: one window of the venue's `LpMinted` log and the cursor past it, in ONE write (anyone can make the
   * venue mint, so one write per mint would be a whole-store rewrite each). A re-read window adds nothing twice.
   */
  recordLpMints(
    venue: string,
    found: readonly { account: string; id: bigint }[],
    lastScannedBlock: bigint,
    /** Accounts whose mints in a block of this window the scan left out: each is marked incomplete from that block. */
    leftOut: readonly { account: string; block: bigint }[] = []
  ): Promise<void> {
    return this.mutate((s) => {
      const v = venue.toLowerCase();
      // Another venue (a new router): its record starts over (review F4).
      if (s.lpMints && s.lpMints.venue !== v) delete s.lpMints;
      const prev = s.lpMints ? BigInt(s.lpMints.lastScannedBlock) : -1n;
      if (lastScannedBlock < prev) throw new StoreError(`lpMints cursor cannot move backwards (${prev} → ${lastScannedBlock})`);
      const m = (s.lpMints ??= { venue: v, lastScannedBlock: "0", byAccount: {} });
      // Only REGISTERED accounts' mints are kept (review F1): anyone can call the venue's `open` from a contract of their
      // own, so an unfiltered record could be grown without bound; an Oilskin account is registered by discovery first.
      const registered = new Set(s.accounts.map((a) => a.account.toLowerCase()));
      const seen = new Map<string, Set<string>>();
      for (const f of found) {
        const k = f.account.toLowerCase();
        if (!registered.has(k)) continue;
        const list = (m.byAccount[k] ??= []);
        let have = seen.get(k);
        if (!have) seen.set(k, (have = new Set(list)));
        const id = f.id.toString();
        if (have.has(id)) continue;
        have.add(id);
        list.push(id);
      }
      for (const f of leftOut) {
        const k = f.account.toLowerCase();
        if (!registered.has(k)) continue;
        const prevAt = m.incomplete?.[k];
        if (prevAt !== undefined && BigInt(prevAt) <= f.block) continue;
        (m.incomplete ??= {})[k] = f.block.toString();
      }
      m.lastScannedBlock = lastScannedBlock.toString();
    });
  }

  setCursor(lastScannedBlock: bigint): Promise<void> {
    return this.mutate((s) => {
      const prev = s.cursor ? BigInt(s.cursor.lastScannedBlock) : -1n;
      if (lastScannedBlock < prev) throw new StoreError(`cursor cannot move backwards (${prev} → ${lastScannedBlock})`);
      s.cursor = { lastScannedBlock: lastScannedBlock.toString() };
    });
  }

  /** Allocate the next episode number for `account` and persist it. */
  beginEpisode(account: Id): Promise<number> {
    return this.mutate((s) => {
      const id = this.id(account);
      const a = s.accounts.find((x) => x.account === id);
      if (!a) throw new StoreError(`account ${id} not registered`);
      if (a.episode !== null) throw new StoreError(`account ${id} already in episode ${a.episode}`);
      s.counters.episode += 1;
      a.episode = s.counters.episode;
      return a.episode;
    });
  }

  endEpisode(account: Id): Promise<void> {
    return this.mutate((s) => {
      const id = this.id(account);
      const a = s.accounts.find((x) => x.account === id);
      if (!a) throw new StoreError(`account ${id} not registered`);
      a.episode = null;
    });
  }

  /**
   * Allocate a dispatch sequence number, mint the key and persist a PENDING
   * record — all before the caller sends anything. Returns the record.
   */
  createDispatch(
    input: { account: Id; episode: number; action: string; rung: string; hf: number; disarmHf?: number },
    now: Date
  ): Promise<DispatchRecord<Id, Tx>> {
    return this.mutate((s) => {
      const id = this.id(input.account);
      s.counters.dispatchSeq += 1;
      const seq = s.counters.dispatchSeq;
      const key = `${id}:${input.episode}:${seq}:${input.action}`;
      if (s.dispatches.some((d) => d.key === key)) throw new DuplicateIdError("dispatch", key);
      const d: DispatchRecord<Id, Tx> = {
        key,
        account: id,
        episode: input.episode,
        seq,
        action: input.action,
        rung: input.rung,
        hf: input.hf,
        status: "PENDING",
        attempts: 0,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      if (input.disarmHf !== undefined) d.disarmHf = input.disarmHf;
      s.dispatches.push(d);
      return structuredClone(d);
    });
  }

  /** Advance and return the persisted tick counter (drives evaluation rotation). */
  nextTick(): Promise<number> {
    return this.mutate((s) => {
      s.counters.tick += 1;
      return s.counters.tick;
    });
  }

  /**
   * Drop terminal dispatch records beyond `keepTerminalPerAccount` per account,
   * newest first. Records used to accumulate for ever — the store only grew,
   * which is what eventually filled the disk (audit C-HIGH-4 / INFO note).
   * Live records (PENDING/SENT/FAILED/REFUSED) are never pruned.
   */
  prune(): Promise<number> {
    // Cheap pre-check: pruning nothing must not cost a write (every persist is
    // an fsync, and the disk-full path is exactly what this guards against).
    if (!this.needsPrune()) return Promise.resolve(0);
    return this.mutate((s) => {
      const keep = this.keepTerminalPerAccount;
      const terminalByAccount = new Map<string, DispatchRecord<Id, Tx>[]>();
      for (const d of s.dispatches) {
        if (!TERMINAL_STATUSES.includes(d.status)) continue;
        // A record whose crossing is still open (USDC burned on Base, not delivered) is never pruned, whatever its
        // status: it is what tells the keeper the account is waiting on a burn, and dropping it could let a second
        // burn through (review of the crossing fix, found beside RT-20261126-32).
        if (d.bridge && d.bridge.stage !== "delivered") continue;
        const arr = terminalByAccount.get(d.account) ?? [];
        arr.push(d);
        terminalByAccount.set(d.account, arr);
      }
      const drop = new Set<string>();
      for (const [, list] of terminalByAccount) {
        if (list.length <= keep) continue;
        list.sort((a, b) => b.seq - a.seq);
        for (const d of list.slice(keep)) drop.add(d.key);
      }
      if (drop.size === 0) return 0;
      s.dispatches = s.dispatches.filter((d) => !drop.has(d.key));
      return drop.size;
    });
  }

  private needsPrune(): boolean {
    const counts = new Map<string, number>();
    for (const d of this.snapshot().dispatches) {
      if (!TERMINAL_STATUSES.includes(d.status)) continue;
      if (d.bridge && d.bridge.stage !== "delivered") continue; // never pruned (see prune)
      const n = (counts.get(d.account) ?? 0) + 1;
      if (n > this.keepTerminalPerAccount) return true;
      counts.set(d.account, n);
    }
    return false;
  }

  updateDispatch(
    key: string,
    patch: Partial<Pick<DispatchRecord<Id, Tx>, "status" | "txHash" | "attempts" | "error" | "sentNonce" | "sentTxHash" | "sentVersions" | "closeIds" | "closeLeftOver" | "venueBooks" | "stalls" | "waitingSince">>,
    now: Date
  ): Promise<DispatchRecord<Id, Tx>> {
    return this.mutate((s) => {
      const d = s.dispatches.find((x) => x.key === key);
      if (!d) throw new StoreError(`dispatch ${key} not found`);
      // RT-20261126-34 (third triage bypass): versions under ONE nonce only ever grow — a write racing another re-price
      // of the same nonce merges, never drops the version the node may hold.
      const versions = Array.isArray(patch.sentVersions) && d.sentNonce !== undefined && (patch.sentNonce ?? d.sentNonce) === d.sentNonce ? mergeSentVersions(d.sentVersions ?? [], patch.sentVersions) : patch.sentVersions;
      Object.assign(d, patch, "sentVersions" in patch ? { sentVersions: versions } : {}, { updatedAt: now.toISOString() });
      return structuredClone(d);
    });
  }
}

/** The versions under one nonce, oldest first, each hash once: `before` then whatever `after` adds (RT-20261126-34). */
export function mergeSentVersions(before: readonly SentVersionRecord[], after: readonly SentVersionRecord[]): SentVersionRecord[] {
  const out: SentVersionRecord[] = [];
  const seen = new Set<string>();
  for (const v of [...before, ...after]) {
    const h = v.hash.toLowerCase();
    if (seen.has(h)) continue;
    seen.add(h);
    out.push(v);
  }
  return out;
}

export function dispatchKey(account: Address, episode: number, seq: number, action: string): string {
  return `${lowerAddress(account)}:${episode}:${seq}:${action}`;
}
