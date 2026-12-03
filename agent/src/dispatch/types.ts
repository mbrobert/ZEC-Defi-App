import type { Valuation } from "../engine/valuation.js";
import type { DispatchRecord, SentVersionRecord, VenueBook } from "../store/keeperStore.js";
import type { Address } from "../types/evm.js";

export type OkValuation = Extract<Valuation, { kind: "OK" }>;

export interface GrantSnapshot {
  target: `0x${string}`;
  selector: `0x${string}`;
  active: boolean;
  allowCallback: boolean;
  expiry: number;
}

/**
 * Review of 129002f (RT-20261126-34): write a new version of a record's send — `sentNonce`, `sentTxHash` (the new
 * hash) and `sentVersions` (every version under the nonce, the new one last) — BEFORE it is broadcast. A version kept
 * only in memory was lost on a restart: the replaced hash then read as nothing, and the send was never re-priced again.
 * Rejecting keeps the version unsent.
 */
export type PersistSentVersions = (info: { nonce: number; txHash: `0x${string}`; versions: SentVersionRecord[] }) => Promise<void>;

/** What `confirm` may persist on the way (a re-priced version of the send, before its broadcast). */
export interface ConfirmOptions {
  persistVersions?: PersistSentVersions;
}

export interface DispatchIntent {
  record: DispatchRecord;
  /** Valuation that triggered the rung; null when resuming after a restart. */
  valuation: OkValuation | null;
  /**
   * Persist the keeper nonce and the ids about to be closed BEFORE the
   * broadcast. A crash in the window between the send and the store write used
   * to replay the action and close a further slice of the user's LP
   * (audit C-MED-1). Rejecting here fails the dispatch closed. `leftOver` is how many ids the rung wanted that
   * this transaction leaves out (`MAX_CLOSE_IDS_PER_TX`): the monitor re-arms a capped rung on it (Next up 107).
   */
  persistBeforeSend?: (info: { nonce?: number; txHash?: `0x${string}`; versions?: SentVersionRecord[]; closeIds: bigint[]; venueBooks?: VenueBook[]; leftOver?: number }) => Promise<void>;
  /** A re-priced version of the record's send, persisted BEFORE it is broadcast (`PersistSentVersions`). */
  persistVersions?: PersistSentVersions;
  /** Surface the on-chain grant (expiry included) to the caller for the store. */
  onGrantRead?: (g: GrantSnapshot) => void;
  /**
   * RT-20261124-12 (Next up 40): wall-clock ms after which a send still queued behind others is not broadcast — the
   * dispatch's own deadline has passed, and the next attempt re-plans on a fresh read. Absent = no cut-off.
   */
  sendByMs?: number;
}

/**
 * `KeeperTwapGuard.WINDOW` (contracts/src/libraries/KeeperTwapGuard.sol), seconds: the longest a price move
 * that HOLDS can keep a keeper's LP close refused `SpotFarFromTwap`. Mirrored here and pinned to the Solidity
 * source by test (agent/test/twap-guard.test.ts); the monitor escalates a wait that outlasts twice this.
 */
export const KEEPER_TWAP_WINDOW_S = 300;

/**
 * The longest a rung waits on the router's `KeeperQuoteOffSpot` before the refusal is counted (Next up 12; the
 * founder confirmed 120 s on 2026-11-27 — four of the default 30 s polls). Unlike the venue's TWAP guard, this
 * refusal is not cleared by time: every dispatch re-reads the pool's spot and re-quotes, so an honest one (the
 * price moved between the read and the simulation) clears at the next tick, and one that outlasts this is a fault.
 */
export const KEEPER_QUOTE_WAIT_CAP_S = 120;

export type DispatchResult =
  | { status: "NOTIFIED" }
  /**
   * The event was written, but only to channels that reach nobody (the keeper's
   * own log and store). Not terminal: retried each tick like a FAILED dispatch
   * until a person-facing channel accepts it (audit wave 2, N-MED-1).
   */
  | { status: "LOGGED_ONLY"; reason: string }
  /** `note` (K-8, Next up 49): `OBSERVE_ONLY_SENT_NOTE` when an observe-only process left the record SENT for a keeper. */
  | { status: "SENT"; txHash: `0x${string}`; note?: string }
  /**
   * `note` is set when the receipt is an honest SHORTFALL (slice 5): the worse book was paid, the
   * account's USDC ran out, a book it owed at dispatch was left for the retry. Confirmed, but said.
   */
  | { status: "CONFIRMED"; txHash: `0x${string}`; note?: string }
  /**
   * `permanent` marks a refusal only the USER can clear — no grant, a grant
   * without `allowCallback`, a budget spent. Retrying it is noise; the monitor
   * escalates it once and stops.
   */
  /**
   * `waiting` marks a refusal that TIME clears and nothing else can (2026-11-22): the venue's own guard holds a
   * keeper's LP close until the pool's average price catches up with the live one. It is retried every tick
   * like any refusal, but it is not an attempt — the attempt cap exists to stop retrying what will not work,
   * and this will. The monitor escalates it instead once it has waited longer than the guard can explain.
   *
   * `waitCapS` marks a wait that is honest only for so long (Next up 12): past that many seconds of consecutive
   * waiting (`DispatchRecord.waitingSince`) the monitor counts the refusal as an attempt and escalates it, so the
   * ordinary attempt cap applies — and the last-resort rung, as always, is never abandoned. Absent = uncapped.
   */
  /**
   * `escalateNow` (Next up 10): a waiting refusal a person must hear at once — the router's health gate holds a rung
   * the keeper judges fired because the venue's oracle is the optimist; time alone may not clear it before liquidation.
   */
  | { status: "REFUSED"; reason: string; permanent?: boolean; waiting?: boolean; escalateNow?: boolean; waitCapS?: number; heldBy?: string }
  | { status: "SUPERSEDED"; reason: string }
  /** `permanent` (Next up 50): a burn receipt that burned nothing — reverted, or no router BurnedToSolana — ends the crossing. */
  /**
   * `waiting` (Next up 40, PK-2 ported): a failure only time and a re-plan clear — a send the node dropped, or whose nonce
   * another transaction took — or only time (RT-20261126-33): the replay guard's "a transaction under the persisted nonce
   * is still unmined". Retried, never counted as an attempt.
   */
  | { status: "FAILED"; error: string; waiting?: boolean; permanent?: boolean };

/**
 * What a confirmed Base burn leaves for the Solana side to finish (BUILD-PLAN D6 / A5.2; Stream C fills the
 * later stages): the transaction Circle's attestation is looked up by, the amount, and the message bytes
 * the transmitter emitted (hex), so a delivery can be built without re-reading the receipt.
 */
export interface BridgeInfo {
  chain: "base";
  stage: "burn-sent" | "burn-confirmed" | "attested" | "delivered";
  burnTxHash: string;
  amountUsdc: string;
  /** CCTP's nonce (bytes32, hex) from the message header; absent until the receipt is read. */
  nonce?: string;
  /** The full V2 message, hex. */
  messageHex?: string;
  /** The recipient the router burned to (bytes32, hex) — the Solana USDC token account. */
  recipient?: string;
  /** Circle's signatures over that message, hex; absent until the service has attested it. */
  attestationHex?: string;
  /** The Solana signature that delivered it, once it landed. */
  deliveryTx?: string;
  /** What actually arrived: the burn less the fee Circle executed. */
  deliveredAmountUsdc?: string;
  /**
   * The Base `OilskinAccount` the burn was made from (checksummed). A Solana record's `account` is the Solana
   * PDA, so without this the receipt could not be judged on a later tick — set by the Base burner adapter at
   * dispatch (`agent/src/solana/baseBurner.ts`, 2026-09-25).
   */
  baseAccount?: string;
  /**
   * What the delivery transaction cost the keeper on Solana, lamports as a decimal string: the fee plus the rent of
   * the used-nonce account it created, read from the transaction's metadata after it confirmed (BACKLOG O-3,
   * 2026-11-22). Absent when it could not be read or the keeper holds no delivery of its own — unknown, never
   * a guess. Accounting only: who bears it is a product decision.
   */
  deliveryCostLamports?: string;
  /** Consecutive "not our burn" answers from Circle for this nonce (store: `bridge.attestationMismatches`). */
  attestationMismatches?: number;
  /** The finality the burn asked Circle for (1000 Fast / 2000 Standard) and the fee bound it carried, bps — chosen at send time from Circle's live schedule. */
  minFinalityThreshold?: number;
  maxFeeBps?: number;
}

/**
 * A burn the Solana side asks the Base side to make for a paired account (§14.7): the USDC that must reach
 * the Solana debt plus Circle's fee, and the recipient the router MUST already carry for the account —
 * the dispatcher refuses when `solanaRecipient(account)` is anything else.
 */
export interface BurnIntent {
  record: DispatchRecord;
  /** USDC (base units) that must arrive on Solana; null = size by the rung's fraction alone. */
  usdcNeeded: bigint | null;
  /** The Solana USDC token account the burn must go to (bytes32 hex), as read from the Solana Account. */
  expectedRecipient: `0x${string}`;
  /** A registered collateral asset for the value probe's simulated unwind (any enabled asset works for an LP-only account). */
  collateralAssetForProbe: `0x${string}`;
  /** Bound on Circle's fee, in bps of the burn (the Fast minimum Base → Solana was 1.3 bp on 2026-09-12). */
  maxFeeBps: number;
  /** 1000 = Fast Transfer, 2000 = Standard. */
  minFinalityThreshold: number;
  persistBeforeSend?: (info: { nonce?: number; txHash?: `0x${string}`; versions?: SentVersionRecord[]; closeIds: bigint[]; leftOver?: number }) => Promise<void>;
  /** A re-priced version of the burn, persisted BEFORE it is broadcast (`PersistSentVersions`). */
  persistVersions?: PersistSentVersions;
  onGrantRead?: (g: GrantSnapshot) => void;
  /**
   * RT-20261124-12 (Next up 40): wall-clock ms after which a send still queued behind others is not broadcast — the
   * dispatch's own deadline has passed, and the next attempt re-plans on a fresh read. Absent = no cut-off.
   */
  sendByMs?: number;
}

/**
 * `notSent` (Next up 42): the burn never left Base — it reverted in a final block, burned nothing, or was dropped or
 * replaced before it mined. The Solana side then closes the crossing instead of holding it as undelivered USDC.
 */
export type BurnResult = DispatchResult & { bridge?: BridgeInfo; notSent?: boolean };

/**
 * Review of RT-20261126-35 (H): what became of a burn whose send answer was lost — a record with `sentNonce` and no
 * `bridge`. `landed`: the router's BurnedToSolana for the account from the keeper's transaction at that nonce (adopt it
 * as the crossing). `not-sent`: the keeper's nonce is mined at the SAFE head and no such burn came from it — nothing of
 * this record left Base. `unresolved`: neither can be told yet (the nonce is not mined at the safe head, or a read
 * failed). Needs no grant, recipient or factory read: it only reads the router's logs and the keeper's nonces.
 */
export type LostBurnSearch = { kind: "landed"; txHash: `0x${string}` } | { kind: "not-sent"; why: string } | { kind: "unresolved"; why: string };

export interface Dispatcher {
  /**
   * Execute the action named by `record.action` for `record.account`, using
   * `record.key` as the idempotency key. Must be safe to call again with the
   * same record after a crash (the implementation re-checks the world before
   * re-sending).
   */
  dispatch(intent: DispatchIntent, signal?: AbortSignal): Promise<DispatchResult>;
  /** Check on a previously SENT transaction. */
  confirm(record: DispatchRecord, signal?: AbortSignal, opts?: ConfirmOptions): Promise<DispatchResult>;
  /** "observe-only" when this process holds no keeper key (K-8, Next up 49); absent or "keeper" otherwise. */
  readonly mode?: "keeper" | "observe-only";
  /**
   * RT-20261126-9 (Next up 39, K-7): the account's grant to this keeper for the router's `unwind`, judged as a dispatch
   * would judge it, at chain time — for the monitor's standing check while the position is healthy.
   */
  grantFor?(account: Address, signal?: AbortSignal): Promise<StandingGrant>;
}

export interface StandingGrant {
  live: boolean;
  /** Why it is not live, in words; absent when live. */
  why?: string;
  target: Address;
  selector: string;
  active: boolean;
  allowCallback: boolean;
  expiry: number;
  /** The chain time it was judged at, seconds. */
  nowS: number;
}
