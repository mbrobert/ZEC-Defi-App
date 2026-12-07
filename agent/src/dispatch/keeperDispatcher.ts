import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  getAbiItem,
  keccak256,
  parseEventLogs,
  parseTransaction,
  recoverTransactionAddress,
  type Account,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from "viem";
import {
  cctpMessengerAbi,
  cctpTransmitterAbi,
  clPoolAbi,
  erc20BalanceAbi,
  directLpVenueAbi,
  lpVenueAbi,
  oilskinAccountAbi,
  oilskinAccountFactoryAbi,
  poolSwapAdapterAbi,
  strategyRouterAbi,
  swapAdapterAbi,
  GRANT_SELECTORS,
} from "../abi/oilskin.js";
import { CCTP_V2_BASE, decodeCctpBurnMessageV2, describeLpEnumerationFault, hfFromWad, isLoanDust } from "@zyo/shared";
import { CONFIG_DEFAULTS } from "../config.js";
import { ladderOf } from "./ladderNow.js";
import type { LadderRung } from "../engine/ladder.js";
import { WAD, type CollateralShare, type Valuation } from "../engine/valuation.js";
import type { Logger } from "../log.js";
import { eventNow, type Notifier } from "../notify/notifier.js";
import { readTickContexts, valueAccount } from "../services/accountValuer.js";
import type { AaveReader } from "../services/chain.js";
import { withDeadline } from "../services/deadline.js";
import { scanLogs, NAMED_SCAN_CHUNK } from "../services/namedScan.js";
import { lpMintedEvent } from "../services/lpMints.js";
import type { VenueReader } from "../services/venues.js";
import type { DispatchRecord, SentVersionRecord, VenueBook } from "../store/keeperStore.js";
import type { Address } from "../types/evm.js";
import { planAction, planBurn, type KeeperCall, type PlannedPosition, type PoolInfo } from "./policy.js";
import { quoteForPool, NO_SWAP, QuoteUnpriceableError, type SwapQuote } from "./quote.js";
import { KEEPER_QUOTE_WAIT_CAP_S, KEEPER_TWAP_WINDOW_S, type BridgeInfo, type BurnIntent, type BurnResult, type ConfirmOptions, type DispatchIntent, type DispatchResult, type Dispatcher, type LostBurnSearch, type OkValuation, type PersistSentVersions, type StandingGrant } from "./types.js";

/**
 * The only component that signs anything. Every dispatch:
 *   1. re-checks the WORLD (fresh valuation, at CHAIN time) — never acts on a
 *      stale reason. NO_DEBT or HF ≥ the rung's disarm ⇒ SUPERSEDED;
 *      UNKNOWN ⇒ REFUSED;
 *   2. reads the ONE grant the plan can need — `StrategyRouter.unwind` — with
 *      its whole tuple: active, expiry and `allowCallback`. A grant without
 *      `allowCallback` is a MIS-ISSUED GRANT, not a market condition: the
 *      router acts back on the account and the call would revert
 *      `NotActivePeripheral()` inside the router's frame;
 *   3. prices the position: LP ids, their pools, each pool's live price, its
 *      token pair and tick spacing, the account's idle USDC — and then the
 *      USDC each id would actually return, by SIMULATING a single-id unwind.
 *      That is what lets the rung be sized by value instead of by id count;
 *   4. plans ONE `unwind` per pool — the only root call, inside the only grant;
 *   5. simulates `execAsKeeper` from the keeper address (revert classified:
 *      grant/budget ⇒ REFUSED, anything else ⇒ FAILED) and broadcasts nothing;
 *   6. persists the keeper NONCE before broadcasting, so a crash between the
 *      send and the store write is visible on resume;
 *   7. broadcasts and returns SENT immediately so the monitor can persist the
 *      hash; `confirm` finishes the job on a later tick — and a successful
 *      receipt is CONFIRMED only when the router's own events say the repay
 *      reached every venue the account still owes: `LeveragedLpUnwound.repaid`
 *      must be non-zero (M-HIGH-1) and, with a venue reader configured, every
 *      venue where `debt(account, USDC)` is still non-zero must carry a
 *      `VenueRepaid` in the receipt (RISKS §8 residual (a), closed 2026-09-09).
 *
 * The keeper's private key lives inside the viem account object only; this
 * class never reads or logs it.
 */

export interface KeeperDispatcherDeps {
  client: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  keeper: Address;
  router: Address;
  lpVenue: Address;
  /**
   * The direct Slipstream venue (`router.LP_VENUE_DIRECT()`), or null on a deployment without one.
   * Its ids are read alongside the engine venue's; the router resolves each unwind's ids to the
   * venue that says the account owns them, so the plan needs no venue field (2026-09-11).
   */
  lpVenueDirect?: Address | null;
  /**
   * RT-20261129-11 (Next up 119): the direct venue's mint record (the store's, filled from the venue's `LpMinted` log by
   * the health monitor): every id the venue minted for an account counts as the account's OWN, staked or not.
   * `through()` is the last block read, null before the first window. Absent: own = the venue's staked record only.
   * `incompleteFrom(account)` (RT-20261129-11, triage bypass 2): the first block whose mints for the account the record
   * left out (it flooded that block with its own mints), or null — its unstaked positions minted there are unknown.
   * `vouching()` (RT-20261126-20, review W8-R2): false while the record's reader cannot vouch for what it holds — before
   * its first read in this process, after a read refused or holding a block passed over, and while it does not cover the
   * current tick's head (`LpMintScanner.vouching`). A dispatch vouches only when it has also read the account's own
   * mints since `through()` up to its pinned head itself (`ownMintsSince`, RT-20261129-11 triage bypasses 6-8); when
   * that read does not complete, nothing is vouched for that dispatch.
   * Absent: it vouches once `through()` is set. While the record cannot vouch for an account, a direct-venue id outside
   * the staked record may be the account's own (not marked `stranger`): it can be its cross-chain burn.
   */
  ownMints?: {
    ids: (account: Address) => ReadonlySet<bigint>;
    through: () => bigint | null;
    incompleteFrom?: (account: Address) => bigint | null;
    vouching?: () => boolean;
    /** Triage bypass 6: the reader's last read held nothing back, though it may not reach this tick's head (`LpMintScanner.wholeToCoverage`). */
    wholeToCoverage?: () => boolean;
  } | null;
  usdc: Address;
  reader: AaveReader;
  /** Same venue-aware reader the monitor uses; the world check must see every venue the monitor saw. */
  venues?: VenueReader | null;
  ladder: readonly LadderRung[];
  log: Logger;
  config: {
    deadlineMs: number;
    bandToleranceBps: number;
    /** Ceiling when a retry widens the band (a wider band on an emergency exit beats not exiting). */
    bandMaxToleranceBps: number;
    txDeadlineS: number;
    /**
     * RT-20261126-35 (fifth triage bypass): the host-vs-chain clock difference the keeper already tolerates
     * (CLOCK_DRIFT_MAX_S). A burn's deadline is chain time (`txDeadlineS` after the plan's head); measured on a host
     * clock it may end this much later. Absent = the configured default.
     */
    clockDriftMaxS?: number;
    priceMaxAgeS: number;
    priceMaxAgeBySymbol?: ReadonlyMap<string, number>;
    oracleDeviationBps: number;
    hfToleranceBps: number;
    /** Slippage tolerance handed to the adapter; it caps this at MAX_SLIPPAGE_BPS (500). */
    swapMaxSlippageBps: number;
    /** Most single-id value probes per dispatch. Unprobed ids sort last. */
    maxValueProbes: number;
    /** Warn/escalate when the grant expires within this many seconds. */
    grantExpiryWarnS: number;
    /**
     * RT-20261126-34: the most a re-priced send may offer per gas (max fee, wei). A replacement that would need more is
     * not sent, and the unmined send goes on being told every `waitingEscalateS`. Absent = no cap (a founder's number
     * to set; the audit gives none).
     */
    repriceMaxFeePerGasWei?: bigint;
  };
  now?: () => Date;
  notifier?: Notifier;
  /**
   * RT-20261126-34 (second triage bypass): every stored record that persisted a send under a keeper nonce, whatever its
   * status (a SUPERSEDED or ABANDONED one included), with the write that records a re-priced version on it. A send still
   * held under a lower nonce is re-priced from these before any later keeper send or confirm, so it never holds the
   * next rung's send behind it — after a restart too. Absent = no other record's send is re-priced from here: a version
   * is only broadcast once it is written on its own record (review W9-R1); each record's own path still re-prices it.
   */
  heldSends?: () => { record: DispatchRecord; persist?: PersistSentVersions }[];
  /**
   * The Oilskin account factory (RT-20261124-15, Next up 50). A burn is only signed for an account this factory made
   * (`accountOf(account.owner()) == account`); without it, every burn is refused — never sent to a contract posing as one.
   */
  factory?: Address | null;
}

const BURNED_TO_SOLANA = getAbiItem({ abi: strategyRouterAbi, name: "BurnedToSolana" });

const GRANT_ERRORS = new Set(["NotGranted", "TokenNotBudgeted", "TokenBudgetExceeded", "ValueBudgetExceeded"]);
/**
 * Reverts that mean "the grant is wrong", not "the market moved": refused PERMANENTLY, which escalates
 * grant-misconfigured to the owner once. (`KeeperAssetNotAllowed` left this set with Next up 44: since the router binds
 * the keeper to the venue list the owner allowed, a registry migration makes it routine and the owner can clear it —
 * it is a waiting refusal told at once, so no rung is abandoned and protection resumes when the owner allows again.)
 */
const CONFIG_ERRORS = new Set(["NotActivePeripheral", "CallbackNotPermitted", "UnbudgetableSelector"]);

/** One refusal or failure in a line, for the hold's reason (Next up 150). */
function resultText(r: DispatchResult): string {
  return r.status === "FAILED" ? r.error : "reason" in r ? r.reason : r.status;
}

/**
 * RT-20261128-15: a plan held by a pool priced where the router accepts no keeper quote. Before a0516f4 the venue's TWAP
 * guard held such a push as an uncounted wait (`SpotFarFromTwap`); the keeper's own quote check reached it first and
 * counted it, so a rung other than the last resort was ABANDONED after the attempt cap. A wait now, told at once.
 */
export function quoteHold(reason: string): DispatchResult {
  return {
    status: "REFUSED",
    waiting: true,
    escalateNow: true,
    heldBy: "until the LP pool's price is one the router can quote",
    reason: `${reason} — the keeper cannot close this pool's LP until its price moves back; it tries again every tick. The owner can close or repay now`,
  };
}

/** Next up 44: the owner has not allowed this collateral for the keeper, or its lending contracts changed since. */
export function keeperAssetHold(rv: { name: string; args: readonly unknown[] } | null): DispatchResult | null {
  if (rv?.name !== "KeeperAssetNotAllowed") return null;
  return {
    status: "REFUSED",
    waiting: true,
    escalateNow: true,
    heldBy: "until the owner allows the keeper on this collateral",
    reason: `the owner has not allowed the keeper to act on this collateral, or its lending contracts changed since they did (${rv.args.join(",")}). Only the owner can allow it again — on the dashboard, "Keep the keeper on" this collateral, after reading the contracts it lists. The keeper tries again every tick and acts as soon as they do`,
  };
}

/**
 * ABI used for execAsKeeper simulation/sending: the account's functions plus
 * every error the call tree can bubble (the account re-throws venue / router /
 * adapter revert data untouched), so a revert decodes to its real name.
 */
export const keeperExecAbi = [...oilskinAccountAbi, ...lpVenueAbi, ...directLpVenueAbi, ...strategyRouterAbi, ...swapAdapterAbi, ...poolSwapAdapterAbi] as const;

/**
 * RT-20261129-11, triage bypass 6: windows of `NAMED_SCAN_CHUNK` blocks a dispatch reads of the account's own `LpMinted`
 * log since the mint record's cursor (newest first). A keeper policy number, not a chain fact: it bounds one dispatch's
 * extra reads; a longer gap falls back to the record's own vouching.
 */
export const OWN_MINTS_SINCE_READS = 8;

/**
 * The venue's keeper-path guard, by name (AUDIT-2026-11-22 RC-2). Before these were named a simulation that hit
 * the guard was an anonymous FAILED, and five of those at a 30 s poll abandoned the rung in 150 s — half the
 * window the guard may need, in exactly the market the rung exists for.
 *   SpotFarFromTwap   the live price has run ahead of the pool's average: wait, do not count the attempt.
 *   TwapUnavailable   the pool cannot answer `observe` for the window: no amount of retrying fixes that.
 */
function twapGuardRefusal(rv: { name: string; args: readonly unknown[] } | null): DispatchResult | null {
  if (!rv) return null;
  if (rv.name === "SpotFarFromTwap") {
    const [pool, spot, twap, max] = rv.args as [string, number, number, number];
    return { status: "REFUSED", waiting: true, reason: `the venue is holding the keeper's LP close: pool ${pool} trades at tick ${spot}, its ${KEEPER_TWAP_WINDOW_S} s average is ${twap}, and the venue allows ${max} ticks between them (SpotFarFromTwap) — waiting for the average to catch up` };
  }
  if (rv.name === "TwapUnavailable") {
    return { status: "REFUSED", permanent: true, reason: `pool ${String(rv.args[0])} cannot answer its ${KEEPER_TWAP_WINDOW_S} s average (TwapUnavailable): a keeper cannot close liquidity there until the pool has that much observation history — the owner can still close` };
  }
  // The router's keeper-path swap binding (RT-20261124-6). The keeper quotes from the LP pool's own spot (and
  // checks its quote against the router's own skew test first), so an off-spot refusal means the price moved
  // between the read and the simulation: wait and re-quote, do not spend an attempt — but only for
  // KEEPER_QUOTE_WAIT_CAP_S. Every dispatch re-reads spot, so a refusal that outlasts that is a fault, counted and
  // escalated (Next up 12). A route the router will not take, or a pool with no USDC leg, never changes by retrying.
  if (rv.name === "KeeperQuoteOffSpot") {
    return {
      status: "REFUSED",
      waiting: true,
      waitCapS: KEEPER_QUOTE_WAIT_CAP_S,
      reason: `the router is holding the keeper's swap: the quote is more than ${String(rv.args[2])} bps off the LP pool's live price (KeeperQuoteOffSpot) — waiting to re-quote at the next dispatch`,
    };
  }
  // Next up 10: the router's health gate. The chain reads the account's lending HF at or over the repay rung's disarm
  // of the recorded ladder: the world moved back, or the chain and the keeper read the HF a little differently. Wait
  // and look again next tick; a refusal is never an attempt.
  if (rv.name === "KeeperAccountHealthy") {
    const [, hf, threshold] = rv.args as [string, bigint, bigint];
    return { status: "REFUSED", waiting: true, reason: `the router holds the keeper's LP close: the account's lending HF ${formatUnits(hf, 18)} is at or over ${formatUnits(threshold, 18)}, the repay rung's disarm on chain (KeeperAccountHealthy) — waiting` };
  }
  // Next up 10 / RT-20261127-4: a keeper burns nothing while the account owes on Base — the LP and idle USDC there
  // are that loan's remedy, and the Base keeper protects it. Only the owner can change this (repay, or close), so a
  // person must hear it; the Solana side's other routes (reserve, sale) are not affected.
  if (rv.name === "KeeperBurnWithBaseDebt") {
    const [, venue, owed] = rv.args as [string, string, bigint];
    const what = owed === 2n ** 256n - 1n ? "a debt the keeper cannot read" : `${formatUnits(owed, 6)} USDC`;
    return { status: "REFUSED", permanent: true, reason: `the router refuses a keeper's cross-chain burn while this account owes on Base (${what} on venue ${venue}; KeeperBurnWithBaseDebt): the Base loan's LP and USDC stay for its own protection — repay or close the Base loan to let the burn rung act` };
  }
  if (rv.name === "RouteNotLpPool") {
    return { status: "REFUSED", permanent: true, reason: `the router refuses the keeper's swap route for pool ${String(rv.args[0])} (RouteNotLpPool: spacing ${String(rv.args[1])}, the pool's is ${String(rv.args[2])}): a keeper sells a leg only in the LP pool itself — the owner can still close` };
  }
  if (rv.name === "PoolWithoutUsdc") {
    return { status: "REFUSED", permanent: true, reason: `the LP pool ${String(rv.args[0])} has no USDC leg (PoolWithoutUsdc): a keeper cannot close it — the owner can still close` };
  }
  if (rv.name === "KeeperSlippageAboveCap") {
    return { status: "REFUSED", permanent: true, reason: `the keeper's slippage ${String(rv.args[0])} bps is above the router's keeper cap of ${String(rv.args[1])} bps (KeeperSlippageAboveCap): the router's cap no longer matches the keeper's (both should be 200) — check which router this keeper is pointed at` };
  }
  return null;
}

/**
 * Next up 70: which book this dispatch is. ONE `OilskinAccount` per EVM owner holds at most one book at a time — the
 * loop's `openLpOnly` LP (its debt is on Solana) or Base leveraged positions (their debt is on Base) — so the account's
 * ids settle it: any loop id means the loop. A mixed account (an owner mid-migration) is a Base book, where every action
 * still needs a reason and a grant; the router refuses a keeper either way. No ids at all is `"none"`: a repay-only
 * plan, which the split leaves alone.
 */
export function bookOf(positions: readonly { lpOnly?: boolean }[]): "base" | "loop" | "none" {
  if (positions.length === 0) return "none";
  return positions.some((p) => p.lpOnly === true) ? "loop" : "base";
}

function revertName(e: unknown): { name: string; args: readonly unknown[] } | null {
  if (!(e instanceof BaseError)) return null;
  const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (!r) return null;
  return { name: r.data?.errorName ?? r.reason ?? (r.signature ? `revert ${r.signature}` : "revert"), args: r.data?.args ?? [] };
}

function errMsg(e: unknown): string {
  if (e instanceof BaseError) return `${e.name}: ${e.shortMessage}`;
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

export interface UnwindSummary {
  events: number;
  closed: bigint;
  failed: bigint;
  usdcFromLp: bigint;
  repaid: bigint;
  withdrawn: bigint;
  /** `VenueRepaid` per venue (lower-cased address → USDC repaid there), summed across the receipt. */
  byVenue: Map<string, bigint>;
  /**
   * `VenueWithdrawn` per venue (lower-cased address → collateral returned from there). A keeper
   * unwind never withdraws, so this is empty on every receipt the keeper confirms; it is read so a
   * receipt that DID withdraw is visible for what it is (RISKS §8 "two-book Close", 2026-09-11).
   */
  withdrawnByVenue: Map<string, bigint>;
  /**
   * `DustLegKept` per token (lower-cased address → amount left in the account because the quote's
   * floor for it was zero, NI-HIGH-1, 2026-09-12). Informational: the repay figures are unaffected;
   * a CONFIRMED result names it so the owner knows a few wei of the other token stayed put.
   */
  dustKept: Map<string, bigint>;
  /**
   * `KeeperLegKept` per token (Next up 9): a leg the keeper's swap could not sell — a thin pool that
   * cannot absorb it inside the 2 % keeper cap — kept in the account, unsold, while the unwind repaid
   * with the rest. Not dust: it can be most of a position, so the owner is told.
   */
  legsKept: Map<string, bigint>;
}

/** The owner's note for legs the keeper could not sell (Next up 9), or null. */
export function legsKeptNote(s: Pick<UnwindSummary, "legsKept">): string | null {
  if (s.legsKept.size === 0) return null;
  const parts = [...s.legsKept.entries()].map(([token, amount]) => `${amount} base units of ${token}`);
  return `the keeper could not sell ${parts.join("; ")} without moving the pool's price more than its 2 % limit, so it is in your account, unsold; the loan was repaid with the rest`;
}

/**
 * The FAILED message for a receipt that repaid nothing. A leg the keeper could not sell (Next up 9) is the
 * likely reason when the closed position paid out no USDC, so it is named first, never hidden behind the
 * generic sentence.
 */
export function repaidNothingError(txHash: string, moved: Pick<UnwindSummary, "closed" | "failed" | "usdcFromLp" | "legsKept" | "dustKept">): string {
  const base = `transaction ${txHash} succeeded but repaid nothing (closed ${moved.closed}, failed ${moved.failed}, usdcFromLp ${moved.usdcFromLp}) — `;
  const kept = legsKeptNote(moved);
  if (kept) return base + `${kept}, and there was no USDC to repay with; the owner must act`;
  return base + "a repay rung that moves no debt is not protection; no venue the registry names for this asset owed anything the account could pay";
}

/** RT-20261126-30: the burn path's words for a kept leg — nothing was repaid on Base; only the USDC crossed. */
export function legsKeptBurnNote(s: Pick<UnwindSummary, "legsKept">): string | null {
  if (s.legsKept.size === 0) return null;
  const parts = [...s.legsKept.entries()].map(([token, amount]) => `${amount} base units of ${token}`);
  return `the keeper could not sell ${parts.join("; ")} without moving the pool's price more than its 2 % limit, so it is in your Base account, unsold; only the USDC crossed`;
}

/** Every note about legs left in the account (dust and unsellable), joined, or null. */
function keptNotes(s: Pick<UnwindSummary, "dustKept" | "legsKept">): string | null {
  return [legsKeptNote(s), dustKeptNote(s)].filter((n): n is string => !!n).join(" · ") || null;
}

/** The one-line note a confirmed receipt carries about legs it kept rather than swapped, or null. */
export function dustKeptNote(s: Pick<UnwindSummary, "dustKept">): string | null {
  if (s.dustKept.size === 0) return null;
  const parts = [...s.dustKept.entries()].map(([token, amount]) => `${amount} base units of ${token}`);
  return `left in the account, not swapped (below the quote's floor): ${parts.join("; ")}`;
}

/**
 * What every `LeveragedLpUnwound` in a receipt says the router did for `account`, summed — and,
 * from the router's `VenueRepaid` events, WHICH venue each repaid unit reached. The total alone
 * was enough to catch a repay that moved nothing (M-HIGH-1); it could not catch a repay that moved
 * the wrong book (RISKS §8 residual (a)).
 */
export function summarizeUnwinds(
  allLogs: readonly { address: `0x${string}`; data: `0x${string}`; topics: readonly `0x${string}`[] }[],
  account: Address,
  router?: Address
): UnwindSummary {
  // Only the router's own events count (red team 2026-11-21): parseEventLogs matches on topics, not on the
  // emitter, so any contract in the call tree could log a `LeveragedLpUnwound` that "repaid" for this account.
  const logs = router ? allLogs.filter((l) => l.address.toLowerCase() === router.toLowerCase()) : allLogs;
  const out: UnwindSummary = { events: 0, closed: 0n, failed: 0n, usdcFromLp: 0n, repaid: 0n, withdrawn: 0n, byVenue: new Map(), withdrawnByVenue: new Map(), dustKept: new Map(), legsKept: new Map() };
  type Unwound = { account?: string; closedCount?: bigint; failedCount?: bigint; usdcFromLp?: bigint; repaid?: bigint; withdrawn?: bigint };
  let parsed: { args: Unwound }[];
  try {
    parsed = parseEventLogs({ abi: strategyRouterAbi, logs: logs as never, eventName: "LeveragedLpUnwound" }) as unknown as { args: Unwound }[];
  } catch {
    return out;
  }
  for (const log of parsed) {
    const a = log.args;
    if (!a.account || a.account.toLowerCase() !== account.toLowerCase()) continue;
    out.events += 1;
    out.closed += a.closedCount ?? 0n;
    out.failed += a.failedCount ?? 0n;
    out.usdcFromLp += a.usdcFromLp ?? 0n;
    out.repaid += a.repaid ?? 0n;
    out.withdrawn += a.withdrawn ?? 0n;
  }
  type Repaid = { account?: string; venue?: string; repaid?: bigint };
  let perVenue: { args: Repaid }[] = [];
  try {
    perVenue = parseEventLogs({ abi: strategyRouterAbi, logs: logs as never, eventName: "VenueRepaid" }) as unknown as { args: Repaid }[];
  } catch {
    perVenue = [];
  }
  for (const log of perVenue) {
    const a = log.args;
    if (!a.account || a.account.toLowerCase() !== account.toLowerCase() || !a.venue) continue;
    const k = a.venue.toLowerCase();
    out.byVenue.set(k, (out.byVenue.get(k) ?? 0n) + (a.repaid ?? 0n));
  }
  type Withdrawn = { account?: string; venue?: string; withdrawn?: bigint };
  let perVenueWithdrawn: { args: Withdrawn }[] = [];
  try {
    perVenueWithdrawn = parseEventLogs({ abi: strategyRouterAbi, logs: logs as never, eventName: "VenueWithdrawn" }) as unknown as { args: Withdrawn }[];
  } catch {
    perVenueWithdrawn = [];
  }
  for (const log of perVenueWithdrawn) {
    const a = log.args;
    if (!a.account || a.account.toLowerCase() !== account.toLowerCase() || !a.venue) continue;
    const k = a.venue.toLowerCase();
    out.withdrawnByVenue.set(k, (out.withdrawnByVenue.get(k) ?? 0n) + (a.withdrawn ?? 0n));
  }
  type Dust = { account?: string; token?: string; amount?: bigint };
  let dust: { args: Dust }[] = [];
  try {
    dust = parseEventLogs({ abi: strategyRouterAbi, logs: logs as never, eventName: "DustLegKept" }) as unknown as { args: Dust }[];
  } catch {
    dust = [];
  }
  for (const log of dust) {
    const a = log.args;
    if (!a.account || a.account.toLowerCase() !== account.toLowerCase() || !a.token) continue;
    const k = a.token.toLowerCase();
    out.dustKept.set(k, (out.dustKept.get(k) ?? 0n) + (a.amount ?? 0n));
  }
  let legs: { args: Dust }[] = [];
  try {
    legs = parseEventLogs({ abi: strategyRouterAbi, logs: logs as never, eventName: "KeeperLegKept" }) as unknown as { args: Dust }[];
  } catch {
    legs = [];
  }
  for (const log of legs) {
    const a = log.args;
    if (!a.account || a.account.toLowerCase() !== account.toLowerCase() || !a.token) continue;
    const k = a.token.toLowerCase();
    out.legsKept.set(k, (out.legsKept.get(k) ?? 0n) + (a.amount ?? 0n));
  }
  return out;
}

/**
 * The rule confirm() applies to a venue the receipt left untouched (slice 5, 2026-09-10). Pure, so
 * it is testable on its own. With a dispatch-time snapshot of every book:
 *   • a venue owing now that owed nothing then (or was not in the snapshot) → not this receipt's
 *     to confirm; a venue paid that was not in the snapshot → the keeper acted on a book it never
 *     sized; the USDC balance unreadable → cannot tell a shortfall from a skip. All FAILED.
 *   • USDC left in the account → a book owed at dispatch was skipped → FAILED (wrong book).
 *   • USDC exhausted and every book paid no healthier at dispatch than every book left →
 *     an honest shortfall: CONFIRMED, with a note the retry's world check follows up on.
 * Without a snapshot the older rule stands: an untouched venue is never confirmed.
 */
export function judgeUntouched(
  books: readonly VenueBook[] | undefined,
  byVenue: ReadonlyMap<string, bigint>,
  untouched: readonly { venue: Address; debtUsdc: bigint }[],
  heldAfter: bigint | null
): { honest: true; note: string } | { honest: false; why: string } {
  const left = untouched.map((u) => `${u.venue} (${u.debtUsdc} USDC still owed)`).join(", ");
  if (!books) {
    return {
      honest: false,
      why:
        heldAfter === 0n
          ? "the account's USDC ran out on the worse book, but this dispatch carries no per-venue snapshot to prove that book was the worse one — not confirmed; the retry re-values the account and continues"
          : "the repay reached another book than the one this account still owes — not a protection of that debt",
    };
  }
  const snap = new Map(books.map((b) => [b.venue.toLowerCase(), { debt: BigInt(b.debtUsdc), hf: BigInt(b.hfWad) }]));
  for (const u of untouched) {
    const at = snap.get(u.venue.toLowerCase());
    if (!at || isLoanDust(at.debt)) {
      return { honest: false, why: `USDC debt on ${u.venue} that owed nothing when this dispatch was sized (${at ? `${at.debt}, rounding` : "not in the snapshot"}) — not this receipt's to confirm` };
    }
  }
  for (const [v, amt] of byVenue) {
    if (amt > 0n && !snap.has(v.toLowerCase())) return { honest: false, why: `the repay reached ${v}, a venue that was not in the dispatch-time snapshot — a book the keeper never sized took USDC` };
  }
  if (heldAfter === null) return { honest: false, why: "the account's USDC balance could not be read after the receipt, so a shortfall cannot be told from a skipped book" };
  if (heldAfter > 0n) {
    return { honest: false, why: `the repay reached another book than the one this account still owes while ${heldAfter} USDC remained in the account — a book owed at dispatch was skipped, not a protection of that debt` };
  }
  let worstLeft: { venue: Address; hf: bigint } | null = null;
  for (const u of untouched) {
    const hf = snap.get(u.venue.toLowerCase())!.hf;
    if (!worstLeft || hf < worstLeft.hf) worstLeft = { venue: u.venue, hf };
  }
  for (const [v, amt] of byVenue) {
    if (amt === 0n) continue;
    const hf = snap.get(v.toLowerCase())!.hf;
    if (worstLeft && hf > worstLeft.hf) {
      return {
        honest: false,
        why: `the repay went to ${v} (HF ${hf} at dispatch) before ${worstLeft.venue} (HF ${worstLeft.hf} at dispatch), the book in more trouble — the wrong book, not a shortfall`,
      };
    }
  }
  const paid = [...byVenue].filter(([, amt]) => amt > 0n).map(([v, amt]) => `${v} ${amt}`).join(", ");
  return { honest: true, note: `USDC ran out on the worse book (${paid}); ${left} was owed at dispatch and is left for the retry — an honest shortfall, not a wrong book` };
}

export interface GrantState {
  active: boolean;
  allowCallback: boolean;
  expiry: number;
  maxValuePerPeriod: bigint;
  valueSpent: bigint;
}

export interface BurnSummary {
  /** `BurnedToSolana` events for the account in the receipt. */
  events: number;
  burned: bigint;
  closed: bigint;
  failed: bigint;
  usdcFromLp: bigint;
  /** The recipient the router burned to (bytes32 hex), from the router's event. */
  recipient: `0x${string}` | null;
  /** Circle's own `DepositForBurn` for the account as depositor: amount and mint recipient. */
  cctp: { amount: bigint; mintRecipient: `0x${string}`; destinationDomain: number } | null;
  /** The V2 message the transmitter emitted (hex) and its header nonce (bytes32 hex), decoded with shared's codec. */
  message: { hex: `0x${string}`; nonce: `0x${string}`; amount: bigint; mintRecipient: `0x${string}` } | null;
  /** RT-20261126-30: legs the router's keeper path kept unsold (`KeeperLegKept`, the router's own logs), by token. */
  legsKept: Map<string, bigint>;
}

/**
 * What a burn receipt says, from three events: the router's `BurnedToSolana` (ours), Circle's
 * `DepositForBurn` (the messenger's) and the transmitter's `MessageSent` (the bytes Circle attests). A
 * receipt is CONFIRMED as a burn only when all three agree on the amount and the recipient (the router's
 * word alone is our own contract's; the messenger's is the burn; the message is what the Solana side delivers).
 */
export function summarizeBurns(
  logs: readonly { address: `0x${string}`; data: `0x${string}`; topics: readonly `0x${string}`[] }[],
  account: Address,
  router?: Address,
  /** Circle's contracts on Base (Next up 50): CCTP events from any other emitter are ignored, as the router's are. */
  cctp: { messenger: Address; transmitter: Address } = { messenger: CCTP_V2_BASE.tokenMessengerV2 as Address, transmitter: CCTP_V2_BASE.messageTransmitterV2 as Address }
): BurnSummary {
  const from = (addr: Address) => logs.filter((l) => l.address.toLowerCase() === addr.toLowerCase());
  // The router's own word is only the router's (red team 2026-11-21): a `BurnedToSolana` from any other emitter is ignored.
  const routerLogs = router ? logs.filter((l) => l.address.toLowerCase() === router.toLowerCase()) : logs;
  const out: BurnSummary = { events: 0, burned: 0n, closed: 0n, failed: 0n, usdcFromLp: 0n, recipient: null, cctp: null, message: null, legsKept: new Map() };
  // RT-20261126-30: a leg the keeper path could not sell is named on the burn path too, as on the unwind path.
  type Kept = { account?: string; token?: string; amount?: bigint };
  let kept: { args: Kept }[] = [];
  try {
    kept = parseEventLogs({ abi: strategyRouterAbi, logs: routerLogs as never, eventName: "KeeperLegKept" }) as unknown as { args: Kept }[];
  } catch {
    kept = [];
  }
  for (const log of kept) {
    const a = log.args;
    if (!a.account || a.account.toLowerCase() !== account.toLowerCase() || !a.token) continue;
    const k = a.token.toLowerCase();
    out.legsKept.set(k, (out.legsKept.get(k) ?? 0n) + (a.amount ?? 0n));
  }
  type Burned = { account?: string; amount?: bigint; recipient?: `0x${string}`; closed?: bigint; failedCount?: bigint; usdcFromLp?: bigint };
  let ours: { args: Burned }[] = [];
  try {
    ours = parseEventLogs({ abi: strategyRouterAbi, logs: routerLogs as never, eventName: "BurnedToSolana" }) as unknown as { args: Burned }[];
  } catch {
    ours = [];
  }
  for (const log of ours) {
    const a = log.args;
    if (!a.account || a.account.toLowerCase() !== account.toLowerCase()) continue;
    out.events += 1;
    out.burned += a.amount ?? 0n;
    out.closed += a.closed ?? 0n;
    out.failed += a.failedCount ?? 0n;
    out.usdcFromLp += a.usdcFromLp ?? 0n;
    out.recipient = a.recipient ?? out.recipient;
  }
  type Deposit = { depositor?: string; amount?: bigint; mintRecipient?: `0x${string}`; destinationDomain?: number };
  let deposits: { args: Deposit }[] = [];
  try {
    deposits = parseEventLogs({ abi: cctpMessengerAbi, logs: from(cctp.messenger) as never, eventName: "DepositForBurn" }) as unknown as { args: Deposit }[];
  } catch {
    deposits = [];
  }
  for (const log of deposits) {
    const a = log.args;
    if (!a.depositor || a.depositor.toLowerCase() !== account.toLowerCase() || !a.mintRecipient) continue;
    const prev = out.cctp;
    out.cctp = { amount: (prev?.amount ?? 0n) + (a.amount ?? 0n), mintRecipient: a.mintRecipient, destinationDomain: a.destinationDomain ?? 0 };
  }
  type Sent = { message?: `0x${string}` };
  let sent: { args: Sent }[] = [];
  try {
    sent = parseEventLogs({ abi: cctpTransmitterAbi, logs: from(cctp.transmitter) as never, eventName: "MessageSent" }) as unknown as { args: Sent }[];
  } catch {
    sent = [];
  }
  for (const log of sent) {
    const h = log.args.message;
    if (!h) continue;
    try {
      const bytes = Uint8Array.from(Buffer.from(h.slice(2), "hex"));
      const m = decodeCctpBurnMessageV2(bytes);
      const toHex = (b: Uint8Array) => ("0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")) as `0x${string}`;
      const mintRecipient = toHex(m.body.mintRecipient);
      // the message for OUR burn is the one whose recipient the router named
      if (out.recipient && mintRecipient.toLowerCase() !== out.recipient.toLowerCase()) continue;
      out.message = { hex: h, nonce: toHex(m.nonce), amount: m.body.amount, mintRecipient };
    } catch {
      // not a burn message (another CCTP message in the same block's receipt), skip
    }
  }
  return out;
}

/**
 * USDC that must reach the debt to lift the health factor to `targetHf`.
 * Derived from the live valuation only: HF = Σ(collateral × LT) / debt, so the
 * debt that yields `targetHf` is `Σ(collateral × LT) / targetHf`, and the
 * shortfall is converted into the debt asset's own units at the same oracle
 * price the pool uses. Returns null when the debt asset has no row (nothing to
 * size against) — the caller then falls back to the rung's value fraction.
 */
export function usdcNeededFor(v: OkValuation, targetHf: number, usdc: Address): bigint | null {
  const row = v.debt.find((d) => d.asset.toLowerCase() === usdc.toLowerCase());
  if (!row || row.price8 <= 0n) return null;
  if (!(targetHf > 0) || !Number.isFinite(targetHf)) return null;
  const weighted = (v.hfWad * v.debtBase) / WAD; // Σ(collateral × LT), base units
  const targetWad = BigInt(Math.round(targetHf * 1e18));
  if (targetWad <= 0n) return null;
  const debtTarget = (weighted * WAD) / targetWad;
  const shortfallBase = v.debtBase > debtTarget ? v.debtBase - debtTarget : 0n;
  const unit = 10n ** BigInt(row.decimals);
  const needed = (shortfallBase * unit) / row.price8;
  // Never more than the debt actually owed in that asset.
  return needed > row.amount ? row.amount : needed;
}

/** RT-20261126-34: one version of a keeper send under a nonce (see `KeeperDispatcher.sentUnder`). */
interface SentVersion {
  hash: Hex;
  /** The dispatch record that signed it (review of 129002f): a receipt under the nonce is that record's only if its key matches. */
  key: string;
  to: Address;
  data: Hex;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** RT-20261203-1: the signed transaction itself, persisted with the version — a replacement is rebuilt only from it. */
  raw?: Hex;
}

/** At least 110 % of `x`, rounded up: go-ethereum's txpool `PriceBump` (10), which a replacement must clear on both fees. */
const bump = (x: bigint) => x + (x + 9n) / 10n;
const maxOf = (a: bigint, b: bigint) => (a > b ? a : b);
/** A version as the store persists it. */
const persisted = (v: { hash: Hex; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; raw?: Hex }): SentVersionRecord => ({ hash: v.hash, maxFeePerGas: v.maxFeePerGas.toString(), maxPriorityFeePerGas: v.maxPriorityFeePerGas.toString(), ...(v.raw ? { raw: v.raw } : {}) });

/** RT-20261126-34 (triage bypass cedb472): a keeper send signed here, its hash known before it is broadcast. */
interface PreparedSend {
  nonce: number;
  raw: Hex;
  version: SentVersion;
}

/**
 * The node's answers that say the nonce already has a send out, or is used (verifier of RT-20261126-33): "already known",
 * "nonce too low", "replacement transaction underpriced" (go-ethereum's txpool wording; op-geth forwards it). Base's
 * public node keeps nothing in its own pool, so a send still waiting at the sequencer reads as "dropped" and a re-send
 * goes out at its nonce; this is what that re-send is answered. Not a failed attempt: the send under that nonce is out
 * (or mined), and only it mining — or the next re-plan — clears it.
 */
export const NONCE_OUT_ANSWER = /already known|nonce too low|replacement transaction underpriced/i;
export class NonceOutAnswer extends Error {
  constructor(readonly nonce: number, message: string) {
    super(message);
    this.name = "NonceOutAnswer";
  }
}

export class KeeperDispatcher implements Dispatcher {
  private readonly now: () => Date;
  private readonly decimalsCache = new Map<string, number>();
  /** Accounts proven factory-made (Next up 50). Positive only: an owner never changes and the factory is immutable. */
  private readonly factoryMade = new Set<string>();
  private readonly tickSpacingCache = new Map<string, number>();

  constructor(private readonly d: KeeperDispatcherDeps) {
    this.now = d.now ?? (() => new Date());
  }

  /**
   * RT-20261126-35 (fifth triage bypass): how long after it is persisted a burn this dispatcher signed can still land,
   * on a host clock — its deadline (`txDeadlineS`, chain time) plus the clock difference the keeper tolerates. Past it,
   * a burn broadcast late can only revert (Expired).
   */
  /** Seventh triage bypass of RT-20261126-35: the head/host disagreement was told (once per disagreement). */
  private driftTold = false;

  burnValidityS(): number {
    return this.d.config.txDeadlineS + (this.d.config.clockDriftMaxS ?? CONFIG_DEFAULTS.clockDriftMaxS);
  }

  /**
   * RT-20261126-34: what this process broadcast under each keeper nonce, oldest first — the hash, the call and the
   * fees it offered — so a send priced under a base fee that then rose can be re-sent at the same nonce, and a
   * receipt of any version of it is found. In memory: after a restart the node's copy of the transaction is read.
   */
  private readonly sentUnder = new Map<number, SentVersion[]>();

  /** RT-20261124-12 (Next up 40): the queue the nonce-read-to-broadcast sections run through, one at a time. */
  private sendQueue: Promise<unknown> = Promise.resolve();
  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const run = this.sendQueue.then(work, work);
    this.sendQueue = run.catch(() => undefined);
    return run;
  }

  private call<T>(label: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    return withDeadline(label, this.d.config.deadlineMs, signal, work);
  }

  /**
   * Audit M-2: a record that carries a persisted pre-send nonce may already have a transaction out under it
   * (the send returned but the record never reached SENT). Before the world is read:
   *   • latest > sentNonce  → that nonce is consumed (ours mined, or another dispatch's did); the world read
   *                           that follows reflects it and sizes the replay. Proceed.
   *   • pending > sentNonce ≥ latest → something is in flight under that nonce — possibly our first send.
   *                           Sending again (under the next nonce) could land twice; replacing it at the same
   *                           nonce could clobber another account's dispatch. Wait: FAILED, nothing sent.
   *   • otherwise           → nothing under that nonce reached the node. Proceed; the send is pinned to the
   *                           pending nonce, so a late first send can only collide with it.
   * A read that fails is a fate that cannot be told: fail closed. Returns the FAILED to answer, or null to proceed.
   * The "still unmined" wait is `waiting` (RT-20261126-33, perps' RV-state-3): the keeper's own send is in the pool,
   * and only its mining clears it — not an attempt. A failed read is an ordinary, counted failure.
   */
  private async replayGuard(record: DispatchRecord, signal: AbortSignal | undefined, log: Logger, persist?: PersistSentVersions): Promise<{ status: "FAILED"; error: string; waiting?: boolean } | null> {
    const sent = record.sentNonce;
    if (sent === undefined) return null;
    let latest: number;
    let pending: number;
    try {
      latest = await this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
      pending = await this.call("getTransactionCount(pending)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
    } catch (e) {
      return { status: "FAILED", error: `a send may already be out under nonce ${sent} and its fate cannot be read (fail closed): ${errMsg(e)}` };
    }
    if (latest > sent) {
      log.warn("the persisted pre-send nonce is consumed — the replay is sized by the world it re-reads", { sentNonce: sent, latest });
      return null;
    }
    if (pending > sent) {
      // RT-20261126-34 (triage bypass cedb472): a send whose answer was lost is still the keeper's — its hash was known
      // before the broadcast (signed here; kept in memory and persisted with the nonce) — so a base fee that rose past
      // it is answered by re-pricing it at the SAME nonce (`reprice`: ≥ 110 % of what it offered, viem's fees for now),
      // never by waiting on it for ever while every later keeper nonce queues behind it. Still a wait: only its mining
      // clears the nonce.
      // Review of 129002f: the new version is persisted before its broadcast (`persist`), and after a restart the held
      // version is looked up by every hash the record persisted (`reprice`).
      // RT-20261126-34 (second triage bypass): and a send held under a LOWER nonce (another record's) before this one.
      await this.serialised(() => this.repriceHeldBelow(sent, sent, signal, log, true));
      const known = this.ownVersions(record, sent).at(-1)?.hash ?? record.sentTxHash;
      const next = known ? await this.reprice(record, known as Hex, signal, log, persist) : null;
      return { status: "FAILED", waiting: true, error: `a transaction under the persisted nonce ${sent} is still unmined (latest ${latest}, pending ${pending}) — ${next ? `re-priced as ${next}, ` : ""}waiting for it rather than sending a second` };
    }
    log.warn("the persisted pre-send nonce never reached the node — the replay is pinned to it", { sentNonce: sent, pending });
    return null;
  }

  /**
   * RT-20261124-11 (Next up 40): what became of a send with no receipt, from the keeper's nonces. `out` — still in the
   * node's pool, or its fate cannot be read (kept SENT, as before); `dead` — the node holds nothing under its nonce, or
   * the nonce mined without it (checked against a second receipt read first, for a node that lags the one that answered
   * the count); `receipt` — that second read found it.
   */
  private async unminedVerdict(record: DispatchRecord, hash: Hex, signal?: AbortSignal): Promise<{ kind: "out" } | { kind: "dead"; why: string; final: boolean } | { kind: "receipt"; receipt: TransactionReceipt }> {
    const sent = record.sentNonce;
    if (sent === undefined) return { kind: "out" };
    let latest: number;
    let pending: number;
    try {
      latest = await this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
      pending = await this.call("getTransactionCount(pending)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
    } catch {
      return { kind: "out" };
    }
    if (latest > sent) {
      let again: TransactionReceipt | null = null;
      try {
        again = await this.call("getTransactionReceipt#2", signal, () =>
          this.d.client.getTransactionReceipt({ hash }).catch((e: unknown) => {
            if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
            throw e;
          })
        );
      } catch {
        return { kind: "out" };
      }
      if (again) return { kind: "receipt", receipt: again };
      // RT-20261126-34: a re-priced send has earlier versions under the same nonce, and the one that mined may be any.
      // Review of 129002f: and the versions the record persisted, which a restarted process holds only on disk.
      for (const v of this.ownVersions(record, sent)) {
        if (v.hash.toLowerCase() === hash.toLowerCase()) continue;
        try {
          const r = await this.call("getTransactionReceipt(version)", signal, () =>
            this.d.client.getTransactionReceipt({ hash: v.hash }).catch((e: unknown) => {
              if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
              throw e;
            })
          );
          if (r) return { kind: "receipt", receipt: r };
        } catch {
          return { kind: "out" };
        }
      }
      // Final only by the SAFE head (review of Next up 42, H1): load-balanced nodes disagree, and a burn judged replaced
      // on a lagging receipt read — then mined — would leave its crossing closed and its USDC undelivered.
      let safe = -1;
      try {
        safe = await this.call("getTransactionCount(safe)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "safe" }));
      } catch {
        safe = -1;
      }
      return { kind: "dead", final: safe > sent, why: `replaced: the keeper's nonce ${sent} mined (latest ${latest}${safe > sent ? `, safe ${safe}` : ""}) without transaction ${hash}, which can never mine now — re-planning` };
    }
    // Never final: Base nodes forward to the sequencer and often keep nothing in their own pool.
    if (pending <= sent) return { kind: "dead", final: false, why: `dropped: the node holds nothing under the keeper's nonce ${sent} (pending ${pending}), so transaction ${hash} will not mine — re-planning` };
    return { kind: "out" };
  }

  /**
   * RT-20261126-34 (second triage bypass): a keeper send still held under a nonce BELOW `upTo` (or below the next send's,
   * when `upTo` is absent) — `latest ≤ n < pending` — is re-priced by `reprice`, whatever the status of the record that
   * made it: a record superseded by a more severe rung, ended with its episode or abandoned is never resumed, so its own
   * replay guard never re-prices it, and every later keeper nonce (the next rung's send included) queues behind it.
   * `skip` is the caller's own nonce (its own path re-prices that one). Best effort; never throws.
   *
   * Review of the triage fix: only a version persisted first ON ITS OWN RECORD is ever broadcast (W9-R1, 129002f's rule)
   * — a nonce whose record `heldSends` cannot name and write (a process wired without it, the Solana side's Base burner
   * among them) is left to its own record's path. The version re-priced is the one the node holds (W9-R3): this
   * process's last broadcast under the nonce, attached to the record that made it; after a restart, every stored record
   * at the nonce is tried, and `reprice` reads the node's own copy by every hash that record persisted, so a version is
   * only ever attached to the record whose send the node holds. Called with the send queue held (`queued`, W9-R2), so
   * two re-prices of one nonce never race.
   */
  private async repriceHeldBelow(upTo: number | undefined, skip: number | undefined, signal: AbortSignal | undefined, log: Logger, queued = false): Promise<void> {
    if (!this.d.wallet?.account) return;
    let held: { record: DispatchRecord; persist?: PersistSentVersions }[] = [];
    try {
      held = this.d.heldSends?.() ?? [];
    } catch (e) {
      log.warn("could not list the stored sends to re-price — none is re-priced from here", { error: errMsg(e) });
      return;
    }
    const writable = held.filter((h): h is { record: DispatchRecord; persist: PersistSentVersions } => h.record.sentNonce !== undefined && !!h.persist);
    const nonces = new Set<number>(this.sentUnder.keys());
    for (const h of writable) nonces.add(h.record.sentNonce!);
    const wanted = [...nonces].filter((n) => n !== skip && (upTo === undefined || n < upTo));
    if (wanted.length === 0) return;
    let latest: number;
    let pending: number;
    try {
      latest = await this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
      pending = await this.call("getTransactionCount(pending)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
    } catch {
      return;
    }
    // Only a nonce the node holds a send under (a node that keeps nothing in its own pool shows none: the next send then
    // goes out AT that nonce and replaces it, priced over it by `overKnown`). Bounded: the lowest few.
    const lower = wanted.filter((n) => n >= latest && n < pending).sort((a, b) => a - b).slice(0, 8);
    for (const n of lower) {
      const atN = writable.filter((h) => h.record.sentNonce === n);
      const last = (this.sentUnder.get(n) ?? []).at(-1);
      // This process's last broadcast under n is the version the node took; only its own record may carry the next one.
      const tries = last ? atN.filter((h) => h.record.key === last.key).map((h) => ({ h, hash: last.hash })) : atN.map((h) => ({ h, hash: (h.record.sentVersions?.at(-1)?.hash ?? h.record.sentTxHash) as Hex | undefined }));
      if (tries.length === 0) {
        log.warn("a keeper send held under a lower nonce is not re-priced from here: its record cannot be written first (persist before broadcast)", { nonce: n, key: last?.key ?? null });
        continue;
      }
      for (const { h, hash } of tries) {
        if (!hash) continue;
        try {
          const next = await this.reprice(h.record, hash, signal, log, h.persist, queued, true);
          if (next) {
            log.warn("re-priced a keeper send held under a lower nonce, whatever its record's status — it no longer holds the later sends behind it (RT-20261126-34)", { nonce: n, key: h.record.key, status: h.record.status, now: next });
            break;
          }
        } catch (e) {
          log.warn("could not re-price a keeper send held under a lower nonce", { nonce: n, error: errMsg(e) });
        }
      }
    }
  }

  /** The keeper's pending nonce, which every send is pinned to and persisted with (M-2). Throws if unreadable. */
  private pendingNonce(signal?: AbortSignal): Promise<number> {
    return this.call("getTransactionCount", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
  }

  /** The fees viem's own default would offer now (max fee = 1.2 × the latest base fee + the node's suggested tip). */
  private fees(signal?: AbortSignal): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    return this.call("estimateFeesPerGas", signal, () => this.d.client.estimateFeesPerGas({ chain: this.d.wallet.chain, type: "eip1559" } as never) as Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>);
  }

  /**
   * RT-20261126-34: `execAsKeeper(calls)` from the keeper under `nonce`, with its gas limit and fees fixed here (the same
   * numbers viem's own default would pick), SIGNED here (triage bypass cedb472) — so its hash is known, and persisted
   * with the nonce, before it is broadcast. A send whose answer is lost is then still one the keeper can re-price.
   */
  private async prepareExec(record: DispatchRecord, account: Address, calls: readonly { target: Address; value: bigint; data: Hex; callback: boolean }[], nonce: number, signal?: AbortSignal, log?: Logger): Promise<PreparedSend> {
    const fees = this.overKnown(record, nonce, await this.fees(signal), log);
    const gas = await this.call("estimateGas", signal, () =>
      this.d.client.estimateContractGas({ address: account, abi: keeperExecAbi, functionName: "execAsKeeper", args: [calls], account: this.d.wallet.account, nonce } as never)
    );
    const data = encodeFunctionData({ abi: keeperExecAbi, functionName: "execAsKeeper", args: [calls] as never });
    const raw = (await this.call("signTransaction", signal, () =>
      this.d.wallet.signTransaction({
        to: account,
        data,
        value: 0n,
        nonce,
        gas,
        type: "eip1559",
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        account: this.d.wallet.account,
        chain: this.d.wallet.chain,
      } as never)
    )) as Hex;
    return { nonce, raw, version: { hash: keccak256(raw), key: record.key, to: account, data, gas, ...fees, raw } };
  }

  /**
   * Review of 129002f (RT-20261126-34): the fees a send at `nonce` offers when an earlier version under that nonce is
   * known — any record's, since the node holds whichever it holds. Base's public node keeps nothing in its own pool, so
   * pending == latest while a send waits at the sequencer: the replay guard reads "never reached the node", the
   * dispatch re-plans, and a re-send at viem's current fees was answered "replacement transaction underpriced" on every
   * tick (go-ethereum's replacement rule wants BOTH the max fee and the tip raised by 10 %), a wait that never cleared.
   * Every re-send at a nonce with a known version now offers at least 110 % of the highest max fee and of the highest
   * tip offered under it (`bump`, the same rounding as `reprice`), or viem's current fees where higher. A bump past
   * `repriceMaxFeePerGasWei` goes out at the current fees instead: a send truly dropped is still re-sent, and one still
   * held is answered "underpriced", an uncounted wait, as before.
   */
  private overKnown(record: DispatchRecord, nonce: number, now: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, log?: Logger): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } {
    const known = this.feesKnown(record, nonce);
    if (known.length === 0) return now;
    const max = (xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a), 0n);
    const tip = maxOf(now.maxPriorityFeePerGas, bump(max(known.map((v) => v.maxPriorityFeePerGas))));
    const maxFee = maxOf(maxOf(now.maxFeePerGas, bump(max(known.map((v) => v.maxFeePerGas)))), tip);
    const cap = this.d.config.repriceMaxFeePerGasWei;
    if (cap !== undefined && maxFee > cap) {
      log?.error("a re-send at a nonce with a known version cannot be priced over it inside the keeper's fee cap — sent at the current fees", { nonce, wouldOffer: maxFee.toString(), cap: cap.toString() });
      return now;
    }
    return { maxFeePerGas: maxFee, maxPriorityFeePerGas: tip };
  }

  /**
   * Review of 129002f: the fees of every version known under `nonce` — this process's (any record's: the node holds
   * whichever it holds) and, after a restart, the ones the record persisted (a node that keeps nothing in its own pool
   * shows none of them).
   */
  private feesKnown(record: DispatchRecord, nonce: number): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }[] {
    const out: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }[] = [...(this.sentUnder.get(nonce) ?? [])];
    if (record.sentNonce === nonce) for (const v of record.sentVersions ?? []) out.push({ maxFeePerGas: BigInt(v.maxFeePerGas), maxPriorityFeePerGas: BigInt(v.maxPriorityFeePerGas) });
    return out;
  }

  /**
   * Review of 129002f: this record's versions under `nonce`, oldest first — the ones it persisted (when `nonce` is its
   * `sentNonce`), then this process's — as they are persisted: what each new version's pre-broadcast write carries.
   */
  private ownVersions(record: DispatchRecord, nonce: number): SentVersionRecord[] {
    const out: SentVersionRecord[] = [];
    const seen = new Set<string>();
    const add = (v: SentVersionRecord) => {
      if (seen.has(v.hash.toLowerCase())) return;
      seen.add(v.hash.toLowerCase());
      out.push(v);
    };
    if (record.sentNonce === nonce) for (const v of record.sentVersions ?? []) add(v);
    for (const v of this.sentUnder.get(nonce) ?? []) if (v.key === record.key) add(persisted(v));
    return out;
  }

  /**
   * Broadcast a prepared send and remember its version (before the node answers: a lost answer may still have been
   * relayed). A node answer that says the nonce already has a send out or is used (`NONCE_OUT_ANSWER`) throws
   * `NonceOutAnswer`, and the versions known under that nonce before this one are kept — the one the node holds is
   * among them, not this refused one.
   */
  private async broadcastExec(p: PreparedSend, signal?: AbortSignal): Promise<Hex> {
    const before = this.sentUnder.get(p.nonce);
    // Appended, never replacing (review of 129002f): an earlier version under the nonce may be the one that mines.
    this.sentUnder.set(p.nonce, [...(before ?? []).filter((v) => v.hash.toLowerCase() !== p.version.hash.toLowerCase()), p.version]);
    try {
      await this.call("sendRawTransaction", signal, () => this.d.wallet.sendRawTransaction({ serializedTransaction: p.raw } as never));
    } catch (e) {
      const m = errMsg(e);
      if (NONCE_OUT_ANSWER.test(m) || (e instanceof BaseError && NONCE_OUT_ANSWER.test(e.details ?? ""))) {
        if (before) this.sentUnder.set(p.nonce, before);
        throw new NonceOutAnswer(p.nonce, `the node says nonce ${p.nonce} already has a send out or is used (${m}) — waiting for it, not counted`);
      }
      throw e;
    }
    return p.version.hash;
  }

  /** What a failed prepare or broadcast answers, the same for an unwind and a burn. */
  private sendFailure(e: unknown): { status: "REFUSED"; reason: string } | { status: "FAILED"; error: string; waiting?: boolean } {
    if (e instanceof NonceOutAnswer) return { status: "FAILED", waiting: true, error: e.message };
    const rv = revertName(e);
    if (rv && GRANT_ERRORS.has(rv.name)) return { status: "REFUSED", reason: `send reverted ${rv.name}` };
    return { status: "FAILED", error: `send failed: ${errMsg(e)}` };
  }

  /**
   * RT-20261203-1: the signed transactions this record persisted under `nonce`, newest first — each one checked: it
   * hashes to its persisted hash, sits at `nonce`, names a target, is on this chain, and is signed by the keeper (so a
   * store edit cannot hand the keeper a call it never signed).
   */
  private async storedSends(record: DispatchRecord, nonce: number): Promise<{ hash: Hex; raw: Hex; to: Address; data: Hex; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }[]> {
    if (record.sentNonce !== nonce) return [];
    const out: { hash: Hex; raw: Hex; to: Address; data: Hex; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }[] = [];
    for (const v of [...(record.sentVersions ?? [])].reverse()) {
      if (!v.raw) continue;
      try {
        const raw = v.raw as Hex;
        if (keccak256(raw).toLowerCase() !== v.hash.toLowerCase()) continue;
        const tx = parseTransaction(raw);
        if (tx.nonce !== nonce || !tx.to || tx.gas === undefined || tx.maxFeePerGas === undefined || tx.maxPriorityFeePerGas === undefined) continue;
        if (this.d.wallet.chain?.id !== undefined && tx.chainId !== this.d.wallet.chain.id) continue;
        const signer = await recoverTransactionAddress({ serializedTransaction: raw as never });
        if (signer.toLowerCase() !== this.d.keeper.toLowerCase()) continue;
        out.push({ hash: v.hash as Hex, raw, to: tx.to as Address, data: (tx.data ?? "0x") as Hex, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas });
      } catch {
        continue;
      }
    }
    return out;
  }

  /**
   * RT-20261126-34: a send still unmined under its nonce that the market has priced out — its max fee under the
   * latest base fee, or its tip under the node's suggestion — is re-sent at the SAME nonce, same call and gas limit,
   * at viem's fees for now, raised to at least 110 % of the highest offered under the nonce (the node's replacement
   * rule: go-ethereum's txpool `PriceBump`, 10). Only one version can ever mine. Returns the new hash, or null when it is
   * not stuck, its version cannot be told to be ours (after a restart the node's own copy, read by any hash the record
   * persisted, must name the keeper and the nonce), the replacement would pass `repriceMaxFeePerGasWei`, its
   * pre-broadcast write fails, or the node refuses it — the caller keeps the send as it is.
   * Review of 129002f: the replacement is signed here and, when `persist` is given, written (hash and fees, with every
   * earlier version) BEFORE it is broadcast — kept only in memory, a restart left the record naming the replaced hash,
   * which the node no longer returns, and the send was never re-priced again.
   */
  private async reprice(record: DispatchRecord, hash: Hex, signal: AbortSignal | undefined, log: Logger, persist?: PersistSentVersions, queued = false, requireHeld = false): Promise<Hex | null> {
    const nonce = record.sentNonce;
    if (nonce === undefined || !this.d.wallet?.account) return null;
    const versions = this.sentUnder.get(nonce) ?? [];
    let last: SentVersion | undefined = versions.find((v) => v.hash.toLowerCase() === hash.toLowerCase());
    if (!last) {
      // After a restart (RT-20261203-1): the replacement is rebuilt ONLY from a signed transaction the record persisted —
      // never from the node's copy, whose to / input / gas a lying RPC chooses (the keeper once signed the attacker's call
      // at its own nonce). Each stored transaction must hash to its persisted hash, be signed by the keeper and sit at
      // this nonce. The node is consulted only to tell which stored version it holds, and its copy only counts when every
      // field matches the stored one. A record persisted before signed transactions were kept is not re-priced from here
      // (its replay re-plans normally).
      const stored = await this.storedSends(record, nonce);
      if (stored.length === 0) {
        log.warn("a send of this record may be priced out, but the record keeps no signed transaction for it (persisted before RT-20261203-1) — not re-priced from the node's copy; its replay re-plans", { nonce, hash });
        return null;
      }
      let pick: (typeof stored)[number] | undefined;
      for (const st of stored) {
        let copy: Awaited<ReturnType<PublicClient["getTransaction"]>> | null = null;
        try {
          copy = await this.call("getTransaction", signal, () => this.d.client.getTransaction({ hash: st.hash }));
        } catch {
          copy = null;
        }
        if (!copy) continue;
        const same =
          copy.nonce === nonce &&
          copy.from.toLowerCase() === this.d.keeper.toLowerCase() &&
          !!copy.to && copy.to.toLowerCase() === st.to.toLowerCase() &&
          copy.input.toLowerCase() === st.data.toLowerCase() &&
          copy.gas === st.gas &&
          copy.maxFeePerGas === st.maxFeePerGas &&
          copy.maxPriorityFeePerGas === st.maxPriorityFeePerGas;
        if (!same) {
          log.warn("the node's copy of a keeper send does not match the signed transaction the record keeps — not trusted", { nonce, hash: st.hash });
          continue;
        }
        if (copy.blockNumber !== null) return null; // that version mined: nothing to re-price
        pick = st;
        break;
      }
      // Another record's nonce (`requireHeld`) is re-priced only when the node verifiably holds this record's version; a
      // record's own send falls back to its newest stored version (what it last broadcast).
      if (!pick) {
        if (requireHeld) return null;
        pick = stored[0];
      }
      last = { hash: pick.hash, key: record.key, to: pick.to, data: pick.data, gas: pick.gas, maxFeePerGas: pick.maxFeePerGas, maxPriorityFeePerGas: pick.maxPriorityFeePerGas, raw: pick.raw };
    }
    let baseFee: bigint | null | undefined;
    let now: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
    try {
      baseFee = (await this.call("getBlock(latest)", signal, () => this.d.client.getBlock({ blockTag: "latest" }))).baseFeePerGas;
      now = await this.fees(signal);
    } catch {
      return null;
    }
    if (baseFee === null || baseFee === undefined) return null;
    const tipNow = now.maxPriorityFeePerGas;
    if (last.maxFeePerGas >= baseFee && last.maxPriorityFeePerGas >= tipNow) return null;
    // Over the highest offered under the nonce, not only the held version's (review of 129002f).
    const known = [last, ...this.feesKnown(record, nonce)];
    const maxKnown = (pick: (v: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => bigint) => known.reduce((a, v) => maxOf(a, pick(v)), 0n);
    const tip = maxOf(tipNow, bump(maxKnown((v) => v.maxPriorityFeePerGas)));
    const maxFee = maxOf(maxOf(now.maxFeePerGas, bump(maxKnown((v) => v.maxFeePerGas))), tip);
    const cap = this.d.config.repriceMaxFeePerGasWei;
    if (cap !== undefined && maxFee > cap) {
      log.error("a send priced out by the market cannot be re-priced inside the keeper's fee cap — it stays unmined", { nonce, hash, baseFee: baseFee.toString(), wouldOffer: maxFee.toString(), cap: cap.toString() });
      return null;
    }
    const held = last;
    let raw: Hex;
    try {
      raw = (await this.call("signTransaction(reprice)", signal, () =>
        this.d.wallet.signTransaction({ to: held.to, data: held.data, value: 0n, nonce, gas: held.gas, type: "eip1559", maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, account: this.d.wallet.account, chain: this.d.wallet.chain } as never)
      )) as Hex;
    } catch (e) {
      log.warn("re-pricing a stuck send failed — it is kept as it is", { nonce, hash, error: errMsg(e) });
      return null;
    }
    const version: SentVersion = { hash: keccak256(raw), key: record.key, to: held.to, data: held.data, gas: held.gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, raw };
    if (persist) {
      const own = this.ownVersions(record, nonce);
      const all = own.some((v) => v.hash.toLowerCase() === held.hash.toLowerCase()) ? own : [...own, persisted(held)];
      try {
        await persist({ nonce, txHash: version.hash, versions: [...all, persisted(version)] });
      } catch (e) {
        log.warn("could not persist a re-priced version before its broadcast — not sent; the send is kept as it is", { nonce, hash, error: errMsg(e) });
        return null;
      }
    }
    try {
      // `queued`: the caller already holds the send queue (review W9-R2) — waiting on it again would never return.
      const send = async () => {
        const before = this.sentUnder.get(nonce) ?? versions;
        const withHeld = before.some((v) => v.hash.toLowerCase() === held.hash.toLowerCase()) ? before : [...before, held];
        // Before the node answers (a lost answer may still have been relayed), as `broadcastExec`.
        this.sentUnder.set(nonce, [...withHeld, version]);
        try {
          await this.call("sendRawTransaction(reprice)", signal, () => this.d.wallet.sendRawTransaction({ serializedTransaction: raw } as never));
        } catch (e) {
          if (NONCE_OUT_ANSWER.test(errMsg(e)) || (e instanceof BaseError && NONCE_OUT_ANSWER.test(e.details ?? ""))) this.sentUnder.set(nonce, withHeld);
          throw e;
        }
      };
      if (queued) await send();
      else await this.serialised(send);
    } catch (e) {
      log.warn("re-pricing a stuck send failed — it is kept as it is", { nonce, hash, error: errMsg(e) });
      return null;
    }
    log.warn("re-priced a send the market had priced out — same nonce, same call", { nonce, was: hash, now: version.hash, baseFee: baseFee.toString(), oldMaxFee: held.maxFeePerGas.toString(), maxFee: maxFee.toString(), tip: tip.toString() });
    return version.hash;
  }

  /** Chain time; falls back to the host clock only when the head cannot be read. */
  private async chainNowS(signal?: AbortSignal): Promise<bigint> {
    try {
      const head = await this.d.reader.head(signal);
      return head.timestamp;
    } catch {
      return BigInt(Math.floor(this.now().getTime() / 1000));
    }
  }

  async dispatch(intent: DispatchIntent, signal?: AbortSignal): Promise<DispatchResult> {
    const { record } = intent;
    const log = this.d.log.child({ account: record.account, key: record.key, action: record.action });

    if (record.action === "notify") {
      // A notification nobody receives is not a notification: only report
      // NOTIFIED when a PERSON-FACING channel accepted it (audit C-MED-7, and
      // wave 2 N-MED-1: the keeper's own log and store accept everything).
      let delivery;
      try {
        delivery = await this.deliver({
          kind: "notify",
          severity: "warn",
          account: record.account,
          rung: record.rung,
          action: record.action,
          hf: record.hf,
          key: record.key,
        });
      } catch (e) {
        return { status: "FAILED", error: `notification not delivered: ${errMsg(e)}` };
      }
      if (!delivery.personReached) {
        log.warn("NOTIFY: health warning written to the keeper's own log/store only — nobody was told", { rung: record.rung, hf: record.hf });
        return { status: "LOGGED_ONLY", reason: "no person-facing channel accepted it (set NOTIFY_WEBHOOK_URL); the keeper's own log and store are not a notification" };
      }
      log.warn("NOTIFY: health warning delivered", { rung: record.rung, hf: record.hf });
      return { status: "NOTIFIED" };
    }

    // 0a. RT-20261126-15: the record's action is its rung's — a store edit cannot turn a repay into an unwind of everything.
    const rungAction = this.d.ladder.find((r) => r.id === record.rung)?.action;
    // RT-20261126-15 (triage bypass): a rung that is not on the ladder names no action and no disarm the keeper can
    // recompute — it was taken on the store's word ({rung: "Repay", action: "emergency-unwind", disarmHf: 3.0}). Refused.
    if (rungAction === undefined) {
      return { status: "REFUSED", permanent: true, reason: `the record's rung "${record.rung}" is not on the ladder — the keeper store was edited, or written by another build; nothing is done on it` };
    }
    if (record.action !== rungAction) {
      return { status: "REFUSED", permanent: true, reason: `the record's action "${record.action}" is not its rung's (${record.rung} acts "${rungAction}") — the keeper store was edited, or written by another build; nothing is done on it` };
    }

    // 0. A replay of a record whose send may already be out (M-2) — before the world is read.
    const inFlight = await this.replayGuard(record, signal, log, intent.persistVersions);
    if (inFlight) return inFlight;

    // 1. World check.
    const world = await this.worldCheck(record, intent.valuation, signal, log);
    if (world.kind !== "ACT") return world.result;
    const valuation = world.valuation;
    const account = record.account;

    // 2. The one grant this keeper can ever need, read whole.
    const selector = GRANT_SELECTORS["StrategyRouter.unwind"];
    let grant: GrantState;
    try {
      grant = await this.readGrant(account, this.d.router, selector, signal);
    } catch (e) {
      return { status: "REFUSED", reason: `cannot read grant for ${this.d.router} ${selector}: ${errMsg(e)}` };
    }
    intent.onGrantRead?.({ target: this.d.router, selector, active: grant.active, allowCallback: grant.allowCallback, expiry: grant.expiry });
    if (!grant.active) {
      return {
        status: "REFUSED",
        permanent: true,
        reason: `no active grant for keeper on ${this.d.router} selector ${selector} (expiry ${grant.expiry}) — the owner must (re-)grant protection`,
      };
    }
    if (!grant.allowCallback) {
      return {
        status: "REFUSED",
        permanent: true,
        reason:
          `grant for ${this.d.router} ${selector} has allowCallback=false — the router must act back on the account, ` +
          "so every dispatch would revert NotActivePeripheral(). This is a mis-issued grant, not a market condition.",
      };
    }
    const nowS = await this.chainNowS(signal);
    if (grant.expiry > 0 && BigInt(grant.expiry) - nowS <= BigInt(this.d.config.grantExpiryWarnS)) {
      const secondsLeft = Number(BigInt(grant.expiry) - nowS);
      log.warn("protection grant expiring", { expiry: grant.expiry, secondsLeft });
      await this.deliver({
        kind: "grant-expiring",
        severity: "warn",
        account,
        detail: { expiry: grant.expiry, secondsLeft, target: this.d.router, selector },
      }).catch(() => undefined);
    }

    // 3. Price the position.
    let positions: PlannedPosition[];
    let pools: Map<Hex, PoolInfo>;
    let idleUsdc: bigint;
    try {
      const state = await this.readLpState(account, signal);
      positions = state.positions;
      pools = state.pools;
      idleUsdc = state.idleUsdc;
    } catch (e) {
      // Cannot enumerate / price ⇒ cannot plan safely. Fail closed.
      return { status: "REFUSED", reason: `cannot read LP state (fail closed): ${errMsg(e)}` };
    }

    const disarmHf = world.disarmHf;
    const bandToleranceBps = this.bandToleranceFor(record.attempts);
    const usdcNeeded = disarmHf !== null ? usdcNeededFor(valuation, disarmHf, this.d.usdc) : null;
    const step = { account, record, valuation, positions, pools, idleUsdc, usdcNeeded, bandToleranceBps, nowS, selector, signal, log };

    // 3b–5 through the dominant collateral. Next up 150: when the router names it paused (KeeperAssetNotAllowed) because
    // its lending contracts CHANGED since the owner allowed it, the same steps through each other held collateral whose
    // exit list reaches every book the account owes, largest first. One is used only when its own simulation passes;
    // otherwise the dominant's hold stands, as before, with what each other collateral answered. A collateral the owner
    // never allowed or revoked is the owner's word: no other is used in its place. Nothing is sent in between.
    const dominant = valuation.dominantCollateral;
    let ready = await this.planAndSimulate(step, dominant.asset, true);
    let through: CollateralShare | null = null;
    if (ready.kind === "PAUSED") {
      const hold = ready.hold;
      const allowed = await this.keeperAllowedFlag(account, dominant.asset, signal);
      if (allowed === false) {
        return { ...hold, reason: `the owner has not allowed the keeper on ${dominant.symbol} (never allowed, or revoked), so the keeper does not act through it, nor through another collateral in its place. Only the owner can allow it — on the dashboard, "Keep the keeper on" it, after reading the contracts it lists. The keeper tries again every tick and acts as soon as they do` };
      }
      if (allowed !== true) return { ...hold, reason: `${hold.reason}. Whether the owner revoked the keeper on ${dominant.symbol} could not be read, so no other collateral is used in its place` };
      const { candidates, why } = await this.alternateCollaterals(account, valuation, signal);
      // The ids' values do not depend on which allowed collateral is named (only the router's gate does): probed through
      // the first collateral that is not paused itself, then reused — the paused path stays near one probe round.
      let probed = false;
      for (const c of candidates) {
        const next = await this.planAndSimulate(step, c.asset, !probed);
        if (next.kind !== "PAUSED") probed = true;
        if (next.kind === "READY") {
          ready = next;
          through = c;
          break;
        }
        why.push(`${c.symbol}: ${next.kind === "PAUSED" ? "paused too (KeeperAssetNotAllowed)" : resultText(next.result)}`);
      }
      if (!through) return why.length ? { ...hold, reason: `${hold.reason}. No other collateral could carry the protection: ${why.join("; ")}` } : hold;
      log.warn("the dominant collateral is paused for the keeper: protecting through another", { paused: dominant.symbol, through: through.symbol });
    }
    if (ready.kind !== "READY") return ready.kind === "STOP" ? ready.result : ready.hold;
    const { plan, calls } = ready;

    // 6. Persist what we are about to broadcast BEFORE broadcasting it — the nonce, the ids, and
    //    every book the account has right now (slice 5), which is what confirm() judges an
    //    untouched venue against. A snapshot that cannot be read is a dispatch that cannot be
    //    judged: fail closed before the send, not after. The nonce too (M-2): the send is pinned to
    //    exactly the nonce persisted, and a nonce that cannot be read is a send that a replay could
    //    not be told apart from.
    let venueBooks: VenueBook[] | undefined;
    try {
      venueBooks = (await this.readBooks(account, signal)) ?? undefined;
    } catch (e) {
      return { status: "REFUSED", reason: `cannot snapshot the account's books before sending (fail closed): ${errMsg(e)}` };
    }
    // RT-20261124-12 (Next up 40, PK-4 ported): from the nonce read to the broadcast, one send at a time — dispatches run
    // in parallel, and two reading the same pending nonce lost the second send to the node ("replacement underpriced").
    const sent = await this.serialised(async (): Promise<DispatchResult> => {
    if (intent.sendByMs !== undefined && this.now().getTime() > intent.sendByMs) {
      return { status: "FAILED", error: "the dispatch deadline passed while this send was queued behind others — not broadcast; the next attempt re-plans" };
    }
    // RT-20261126-34 (second triage bypass): a send held under a lower nonce — whatever its record's status — is re-priced
    // first, so this one is not queued behind it; inside the queue, so two re-prices of one nonce never race (W9-R2).
    await this.repriceHeldBelow(undefined, record.sentNonce, signal, log, true);
    let nonce: number;
    try {
      nonce = await this.pendingNonce(signal);
    } catch (e) {
      return { status: "FAILED", error: `cannot read the keeper's nonce before sending (fail closed): ${errMsg(e)}` };
    }
    let prepared: PreparedSend;
    try {
      prepared = await this.prepareExec(record, account, calls, nonce, signal, log);
    } catch (e) {
      return this.sendFailure(e);
    }
    if (intent.persistBeforeSend) {
      try {
        await intent.persistBeforeSend({ nonce, txHash: prepared.version.hash, versions: [...this.ownVersions(record, nonce), persisted(prepared.version)], closeIds: plan.closeIds, venueBooks, leftOver: plan.leftOver });
      } catch (e) {
        // Without the pre-send record a crash could replay the action: fail closed.
        return { status: "REFUSED", reason: `could not persist pre-send state (fail closed): ${errMsg(e)}` };
      }
    }

    // Review of Next up 40: checked again here, after the nonce read and the persist — a send that entered the queue
    // just before its deadline must not broadcast after the monitor gave up on it. Its persisted nonce reaches the
    // node empty, which the next attempt's replay guard reads as "nothing out".
    if (intent.sendByMs !== undefined && this.now().getTime() > intent.sendByMs) {
      return { status: "FAILED", error: "the dispatch deadline passed before the broadcast — not sent; the next attempt re-plans" };
    }
    // 7. Broadcast.
    log.warn("sending execAsKeeper", {
      collateral: (through ?? dominant).symbol,
      closeIds: plan.closeIds.map(String),
      calls: calls.length,
      hf: valuation.hf,
      sizing: plan.sizing,
      expectedProceedsUsdc: plan.expectedProceedsUsdc?.toString() ?? null,
      usdcNeeded: usdcNeeded?.toString() ?? null,
      bandToleranceBps,
      nonce,
    });
    let txHash: Hex;
    try {
      txHash = await this.broadcastExec(prepared, signal);
    } catch (e) {
      return this.sendFailure(e);
    }
    log.info("sent", { txHash });
    return { status: "SENT", txHash };
    });
    if (through && sent.status === "SENT") {
      // Next up 150: the owner still has to re-allow the dominant collateral — the next rung may find no other way. Not
      // awaited: a notifier slow past the dispatch deadline must never turn this SENT into a stall the monitor counts.
      void this.deliver({
        kind: "grant-misconfigured",
        severity: "warn",
        account,
        rung: record.rung,
        action: record.action,
        key: record.key,
        txHash: sent.txHash,
        reasons: [`the keeper is paused on ${dominant.symbol} (its lending contracts changed since the owner allowed it), so this protection went through ${through.symbol}, whose contracts reach the same debt. Only the owner can allow the keeper on ${dominant.symbol} again — on the dashboard, "Keep the keeper on" it`],
        detail: { pausedAsset: dominant.asset, pausedSymbol: dominant.symbol, throughAsset: through.asset, throughSymbol: through.symbol },
      }).catch(() => undefined);
    }
    return sent;
  }

  // ------------------------------------------------------------------ the cross-chain burn (D6 / A5.2)

  /**
   * `StrategyRouter.closeLpAndBurn` for a paired account, on the Solana side's word (the intent carries the
   * need; there is no Base debt to value): the grant for THAT selector read whole, the account's recorded
   * Solana recipient checked against what the Solana Account expects (a mismatch is a half-link, refused
   * permanently), the LP state priced as for an unwind, one burn per pool, simulated, persisted, sent. The
   * receipt is judged by `confirmBurn`.
   */
  async dispatchBurn(intent: BurnIntent, signal?: AbortSignal): Promise<BurnResult> {
    const { record } = intent;
    const log = this.d.log.child({ account: record.account, key: record.key, action: record.action });
    const account = record.account;
    const selector = GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"];
    // 0. RT-20261124-15 (Next up 50): only an account the factory made — anyone can set a recipient on the router and
    // answer grantOf, and an estimateGas over a stranger's code is the stranger's to choose. Nothing is simulated,
    // estimated or sent before this holds.
    const made = await this.madeByFactory(account, signal);
    if (made !== true) return made;

    // 1. The destination is the router's record, and it must be the Solana Account's token account.
    let recipient: `0x${string}`;
    try {
      recipient = (await this.call("solanaRecipient", signal, () =>
        this.d.client.readContract({ address: this.d.router, abi: strategyRouterAbi, functionName: "solanaRecipient", args: [account] })
      )) as `0x${string}`;
    } catch (e) {
      return { status: "REFUSED", reason: `cannot read the account's Solana recipient: ${errMsg(e)}` };
    }
    if (recipient.toLowerCase() !== intent.expectedRecipient.toLowerCase()) {
      return {
        status: "REFUSED",
        permanent: true,
        reason: `the router records ${recipient} as this account's Solana recipient, the Solana Account expects ${intent.expectedRecipient} — not a linked pair; the owner must set the recipient`,
      };
    }

    // 2. The grant for the burn selector.
    let grant: GrantState;
    try {
      grant = await this.readGrant(account, this.d.router, selector, signal);
    } catch (e) {
      return { status: "REFUSED", reason: `cannot read grant for ${this.d.router} ${selector}: ${errMsg(e)}` };
    }
    intent.onGrantRead?.({ target: this.d.router, selector, active: grant.active, allowCallback: grant.allowCallback, expiry: grant.expiry });
    if (!grant.active) return { status: "REFUSED", permanent: true, reason: `no active grant for keeper on ${this.d.router} selector ${selector} (closeLpAndBurn) — the owner must grant the cross-chain protection` };
    if (!grant.allowCallback) return { status: "REFUSED", permanent: true, reason: `grant for ${this.d.router} ${selector} has allowCallback=false — a mis-issued grant` };
    const nowS = await this.chainNowS(signal);
    // RT-20261126-35 (seventh triage bypass): a burn's on-chain deadline is the plan's head time + txDeadlineS, and the
    // head comes from this keeper's own Base RPC. A head ahead of the host clock (a lying RPC, or a host clock behind the
    // chain) made a burn valid long past the burn validity the Solana side's hold allows for. The deadline now counts from
    // the earlier of the head and the host clock (eighth pass: not host + drift), so with the host clock at most
    // CLOCK_DRIFT_MAX_S ahead of Base it never runs past host time + drift + txDeadlineS — whatever the RPC says. A head that
    // disagrees with the host clock by more than that drift is told once (the deadline is already bounded: a head behind
    // makes the burn expire sooner, never later).
    const hostS = BigInt(Math.floor(this.now().getTime() / 1000));
    const driftS = BigInt(this.d.config.clockDriftMaxS ?? CONFIG_DEFAULTS.clockDriftMaxS);
    const gapS = nowS > hostS ? nowS - hostS : hostS - nowS;
    if (gapS > driftS) {
      const why = `the Base head's time (${nowS}) and the host clock (${hostS}) differ by ${gapS} s, more than CLOCK_DRIFT_MAX_S (${driftS} s) — a burn's deadline is counted from the host clock`;
      log.error("the Base head and the host clock disagree — the burn's deadline is bounded by the host clock", { headS: nowS.toString(), hostS: hostS.toString(), gapS: gapS.toString(), driftS: driftS.toString() });
      if (!this.driftTold) {
        this.driftTold = true;
        await this.d.notifier
          ?.deliver(eventNow({ kind: "escalation", severity: "critical", account, key: record.key, reasons: [`${why}. Check the keeper's Base RPC and the host clock.`], detail: { chain: "base", leg: "cross-chain" } }, this.now))
          .catch((e: unknown) => log.warn("could not tell a person about the clock disagreement", { error: errMsg(e) }));
      }
    } else this.driftTold = false;
    // Eighth triage bypass: from min(head, host) — not host + drift. The hold ends in HOST seconds (latest send +
    // txDeadlineS + drift); a deadline of host + drift + txDeadlineS in CHAIN seconds, with the host clock ahead of Base by
    // δ ≤ drift, stayed landable δ past the hold. From min(head, host) it lasts at most txDeadlineS + δ ≤ the validity.
    const planNowS = nowS < hostS ? nowS : hostS;

    // 2b. A replay of a burn that may already be out (M-2) — before the LP state is read.
    const inFlight = await this.replayGuard(record, signal, log, intent.persistVersions);
    if (inFlight) return inFlight;

    // 2c. RT-20261126-35 (Next up 61): a burn whose send answer was lost (the nonce was persisted, no bridge was
    // recorded) may have mined. Before anything is re-planned, the router's BurnedToSolana for this account emitted by
    // the keeper's transaction at the record's persisted nonce is looked for and adopted as the crossing — never a second burn for the same need.
    // The Solana dispatcher has already searched (`searchLostBurn`, review of RT-20261126-35) before asking, on every route,
    // and holds what could duplicate the burn while it is unresolved, so a refusal above stays what it is (permanent ones too).
    // Second triage bypass (ed5ad00): the same search as `searchLostBurn` — an absent log is never proof. A nonce the node
    // never took (`replayGuard` let it through: the replay is pinned to it, so no second burn can mine) needs no proof.
    // Third triage bypass: whether that search PROVED nothing of this record left Base — only then may a burn of it go out
    // at any nonce but the one persisted.
    let lostProvenNotSent = false;
    if (record.sentNonce !== undefined && !record.bridge) {
      const found = await this.searchLostBurn(record, signal);
      if (found.kind === "not-sent") lostProvenNotSent = true;
      if (found.kind === "landed") {
        log.warn("an earlier burn of this record landed though its send answer was lost — adopted as the crossing, nothing new sent", { sentNonce: record.sentNonce, burnTxHash: found.txHash });
        return { status: "SENT", txHash: found.txHash, bridge: { chain: "base", stage: "burn-sent", burnTxHash: found.txHash, amountUsdc: "0", recipient } };
      }
      if (found.kind === "unresolved") {
        let latest: number;
        try {
          latest = await this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
        } catch (e) {
          return { status: "FAILED", error: `a burn may already be out under nonce ${record.sentNonce} (${found.why}) and the keeper's nonce cannot be read (fail closed): ${errMsg(e)}` };
        }
        if (latest > record.sentNonce) return { status: "FAILED", waiting: true, error: `a burn may already be out under nonce ${record.sentNonce} and is not resolved yet: ${found.why} — nothing new is sent until it is` };
      }
    }

    // 3. Price the Base leg.
    let positions: PlannedPosition[];
    let pools: Map<Hex, PoolInfo>;
    let idleUsdc: bigint;
    try {
      const state = await this.readLpState(account, signal);
      positions = state.positions;
      pools = state.pools;
      idleUsdc = state.idleUsdc;
    } catch (e) {
      return { status: "REFUSED", reason: `cannot read LP state (fail closed): ${errMsg(e)}` };
    }
    const bandToleranceBps = this.bandToleranceFor(record.attempts);
    if (positions.length > 0) await this.probeValues(account, intent.collateralAssetForProbe, positions, pools, nowS, bandToleranceBps, signal, log, "burn");

    // 4. Plan.
    const plan = planBurn({
      account,
      action: record.action,
      router: this.d.router,
      book: bookOf(positions),
      positions,
      pools,
      idleUsdc,
      usdcNeeded: intent.usdcNeeded,
      maxFeeBps: intent.maxFeeBps,
      minFinalityThreshold: intent.minFinalityThreshold,
      bandToleranceBps,
      // Seventh/eighth triage bypass: the deadline counts from min(head, host).
      nowS: planNowS,
      txDeadlineS: this.d.config.txDeadlineS,
    });
    if (plan.kind === "NOTHING") return { status: "REFUSED", reason: plan.reason };
    if (plan.kind === "REFUSE") return plan.held ? quoteHold(plan.reason) : { status: "REFUSED", reason: plan.reason };
    // RT-20261124-23: one transaction closes at most MAX_CLOSE_IDS_PER_TX ids, most valuable first; the rest wait for a
    // later tick. Many ids beyond the bound are most likely a stranger's dust minted to the account.
    if (plan.leftOver > 0) log.warn("close capped for one transaction: ids left for a later tick", { leftOver: plan.leftOver, closing: plan.closeIds.length });
    const outside = plan.grantsNeeded.filter((g) => g.target !== this.d.router || g.selector !== selector);
    if (outside.length) return { status: "REFUSED", permanent: true, reason: `plan needs a grant outside the signed one: ${outside.map((g) => `${g.target}:${g.selector}`).join(", ")}` };

    // 5. Simulate, persist, send — the same three steps as an unwind.
    const calls = plan.calls.map((c: KeeperCall) => ({ target: c.target, value: c.value, data: c.data, callback: c.callback }));
    try {
      await this.call("simulate execAsKeeper", signal, () => this.d.client.simulateContract({ address: account, abi: keeperExecAbi, functionName: "execAsKeeper", args: [calls], account: this.d.keeper }));
    } catch (e) {
      const rv = revertName(e);
      if (rv && GRANT_ERRORS.has(rv.name)) return { status: "REFUSED", reason: `simulation reverted ${rv.name}(${rv.args.join(",")})` };
      if (rv && CONFIG_ERRORS.has(rv.name)) return { status: "REFUSED", permanent: true, reason: `simulation reverted ${rv.name}(${rv.args.join(",")}) — mis-issued grant` };
      if (rv && (rv.name === "CrossChainDisabled" || rv.name === "NoSolanaRecipient")) return { status: "REFUSED", permanent: true, reason: `simulation reverted ${rv.name}: the deployment or the account cannot burn` };
      const held = twapGuardRefusal(rv);
      if (held) return held;
      // RT-20261126-20: a simulation that reverted sent nothing, so it is REFUSED — the Solana side may answer the rung
      // this tick (CC-2). FAILED is kept for a call that may have reached the chain, or a read that did not answer.
      if (rv) return { status: "REFUSED", reason: `simulation reverted ${rv.name}(${rv.args.join(",")}) — nothing was sent` };
      return { status: "FAILED", error: `simulation failed: ${errMsg(e)}` };
    }
    // RT-20261124-12 (Next up 40): one send at a time from the nonce read to the broadcast, as `dispatch`.
    return this.serialised(async (): Promise<BurnResult> => {
    if (intent.sendByMs !== undefined && this.now().getTime() > intent.sendByMs) {
      return { status: "FAILED", error: "the dispatch deadline passed while this burn was queued behind others — not broadcast; the next attempt re-plans" };
    }
    // RT-20261126-34 (second triage bypass): as `dispatch` — a send held under a lower nonce is re-priced first, in the queue.
    await this.repriceHeldBelow(undefined, record.sentNonce, signal, log, true);
    let nonce: number;
    try {
      nonce = await this.pendingNonce(signal);
    } catch (e) {
      return { status: "FAILED", error: `cannot read the keeper's nonce before sending (fail closed): ${errMsg(e)}` };
    }
    // RT-20261126-35 (third triage bypass): a record whose earlier burn may be out is never burned at another nonce — the
    // held send may have mined since the search above (a second closeLpAndBurn then went out at sent+1 and the record's
    // nonce was overwritten). Searched again: a landed burn is adopted; proven not sent goes on; anything else waits.
    if (record.sentNonce !== undefined && !record.bridge && !lostProvenNotSent && nonce !== record.sentNonce) {
      const again = await this.searchLostBurn(record, signal);
      if (again.kind === "landed") {
        log.warn("the earlier burn of this record mined while the replay was being prepared — adopted, nothing new sent", { sentNonce: record.sentNonce, burnTxHash: again.txHash });
        return { status: "SENT", txHash: again.txHash, bridge: { chain: "base", stage: "burn-sent", burnTxHash: again.txHash, amountUsdc: "0", recipient } };
      }
      if (again.kind !== "not-sent") {
        return { status: "FAILED", waiting: true, error: `a burn of this record may be out under nonce ${record.sentNonce} and the keeper's next nonce is now ${nonce}: ${again.why} — never a second burn at another nonce` };
      }
    }
    let prepared: PreparedSend;
    try {
      prepared = await this.prepareExec(record, account, calls, nonce, signal, log);
    } catch (e) {
      return this.sendFailure(e);
    }
    if (intent.persistBeforeSend) {
      try {
        await intent.persistBeforeSend({ nonce, txHash: prepared.version.hash, versions: [...this.ownVersions(record, nonce), persisted(prepared.version)], closeIds: plan.closeIds, leftOver: plan.leftOver });
      } catch (e) {
        return { status: "REFUSED", reason: `could not persist pre-send state (fail closed): ${errMsg(e)}` };
      }
    }
    if (intent.sendByMs !== undefined && this.now().getTime() > intent.sendByMs) {
      return { status: "FAILED", error: "the dispatch deadline passed before the broadcast — not sent; the next attempt re-plans" };
    }
    log.warn("sending execAsKeeper (closeLpAndBurn)", { closeIds: plan.closeIds.map(String), calls: calls.length, usdcNeeded: intent.usdcNeeded?.toString() ?? null, expectedProceedsUsdc: plan.expectedProceedsUsdc?.toString() ?? null, recipient, nonce });
    let txHash: Hex;
    try {
      txHash = await this.broadcastExec(prepared, signal);
    } catch (e) {
      return this.sendFailure(e);
    }
    log.info("sent", { txHash });
    return { status: "SENT", txHash, bridge: { chain: "base", stage: "burn-sent", burnTxHash: txHash, amountUsdc: "0", recipient } };
    });
  }

  /**
   * A burn receipt is CONFIRMED only when our router, Circle's messenger and the transmitter's message agree
   * on the amount and the recipient; anything else is FAILED by name. The bridge info returned carries what
   * Stream C needs to fetch the attestation and deliver on Solana.
   */
  /** Review of Next up 50: the receipt's block is at or below the safe head and still canonical. Unreadable = not final. */
  private async receiptIsFinal(receipt: { blockNumber: bigint; blockHash: Hex }, signal?: AbortSignal): Promise<boolean> {
    try {
      const safe = await this.call("getBlock(safe)", signal, () => this.d.client.getBlock({ blockTag: "safe" }));
      if (receipt.blockNumber > safe.number) return false;
      const at = await this.call("getBlock", signal, () => this.d.client.getBlock({ blockNumber: receipt.blockNumber }));
      return !!at.hash && at.hash.toLowerCase() === receipt.blockHash.toLowerCase();
    } catch {
      return false;
    }
  }

  /**
   * Review of RT-20261126-35 (H): the fate of a burn whose send answer was lost (`sentNonce` persisted, no `bridge`), read
   * with no precondition — no factory, recipient or grant read, none of which a search needs — so the caller can track it
   * on every route before anything acts. Never throws.
   *
   * Second triage bypass (ed5ad00): an ABSENT log is never proof. One empty eth_getLogs answer (a lagging log index, a
   * load-balanced node, a withholding RPC) used to turn a landed burn into "never left". Now:
   *   1. one safe block is read, and the keeper's nonce is read AT that block number;
   *   2. the router's BurnedToSolana are searched up to the head, which must reach that block (else unresolved) — a
   *      burn found is `landed`;
   *   3. nonce not mined at that block: `unresolved`;
   *   4. mined, no log: the receipts of every hash known under the nonce (the record's `sentTxHash` and `sentVersions`,
   *      and every version this process signed under it, any record's) settle it. A mined receipt is proof either way:
   *      a BurnedToSolana for the account in it is `landed`; a receipt without one (reverted, or another transaction of
   *      the keeper's that took the nonce) is `not-sent`. No receipt found, or one unreadable, or in a block past the safe
   *      one: `unresolved` (the caller holds inside its stall window), never `not-sent`.
   */
  async searchLostBurn(record: DispatchRecord, signal?: AbortSignal): Promise<LostBurnSearch> {
    if (record.sentNonce === undefined || record.bridge) return { kind: "not-sent", why: "no burn of this record can be out: no nonce was persisted for it, or its crossing is already tracked" };
    return this.burnFate(record, record.sentNonce, [], signal);
  }

  /**
   * RT-20261126-35 (ninth triage bypass): what became of the burn persisted under `sent`, ONE rule shared by
   * `searchLostBurn` and `confirmBurn`'s "dead, final" path — confirmBurn used to accept an absent receipt plus an empty
   * log read as "never sent", the rule 42e6ca3 removed from the search. Not sent ONLY on a mined receipt of a known
   * version (`extra` hashes, the record's sentTxHash / sentVersions, this process's versions under the nonce) that burned
   * nothing, read against one pinned safe block; anything else that is not a landed burn is unresolved. Never throws.
   */
  private async burnFate(record: DispatchRecord, sent: number, extra: readonly (string | undefined)[], signal?: AbortSignal): Promise<LostBurnSearch> {
    let safeBlock: bigint;
    let atSafe: number;
    try {
      safeBlock = (await this.call("getBlock(safe)", signal, () => this.d.client.getBlock({ blockTag: "safe" }))).number;
      atSafe = await this.call("getTransactionCount(at safe block)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockNumber: safeBlock }));
    } catch (e) {
      return { kind: "unresolved", why: `the keeper's nonce at the safe block cannot be read: ${errMsg(e)}` };
    }
    let landed: { hash: Hex } | null;
    try {
      landed = await this.landedBurnSince(record.account, record.createdAt, sent, signal, safeBlock);
    } catch (e) {
      return { kind: "unresolved", why: `the router's burns since the record was made cannot be read up to the safe block ${safeBlock}: ${errMsg(e)}` };
    }
    if (landed) return { kind: "landed", txHash: landed.hash };
    if (!(atSafe > sent)) return { kind: "unresolved", why: `the keeper's nonce ${sent} is not mined at the safe block ${safeBlock} yet (nonce there ${atSafe}) and no burn from it has landed` };
    const hashes: Hex[] = [];
    const seen = new Set<string>();
    const add = (h: string | undefined) => {
      if (!h || !/^0x[0-9a-fA-F]{64}$/.test(h) || seen.has(h.toLowerCase())) return;
      seen.add(h.toLowerCase());
      hashes.push(h as Hex);
    };
    for (const h of extra) add(h);
    for (const v of record.sentVersions ?? []) add(v.hash);
    add(record.sentTxHash);
    for (const v of this.sentUnder.get(sent) ?? []) add(v.hash);
    if (hashes.length === 0) return { kind: "unresolved", why: `the keeper's nonce ${sent} is mined at the safe block ${safeBlock} and no burn log came back, but no hash of a send under it is known — an absent log is not proof the burn never left` };
    for (const h of hashes) {
      let r: TransactionReceipt | null;
      try {
        r = await this.call("getTransactionReceipt(lost burn)", signal, () =>
          this.d.client.getTransactionReceipt({ hash: h }).catch((e: unknown) => {
            if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
            throw e;
          })
        );
      } catch (e) {
        return { kind: "unresolved", why: `the receipt of ${h} under the keeper's nonce ${sent} cannot be read: ${errMsg(e)}` };
      }
      if (!r) continue;
      if (r.blockNumber > safeBlock) return { kind: "unresolved", why: `a receipt of ${h} is in block ${r.blockNumber}, past the safe block ${safeBlock} the nonce was read at — read again` };
      const b = summarizeBurns(r.logs, record.account, this.d.router);
      if (r.status === "success" && b.events > 0 && b.burned > 0n) return { kind: "landed", txHash: r.transactionHash };
      if (b.cctp !== null) return { kind: "unresolved", why: `the receipt of ${h} carries Circle's burn for this account but no BurnedToSolana from this keeper's router — not judged` };
      return { kind: "not-sent", why: `the keeper's transaction ${r.transactionHash} under nonce ${sent} mined (block ${r.blockNumber}, at or below the safe block ${safeBlock}) ${r.status === "success" ? "without a burn of this account" : "and reverted"} — nothing of this record left Base` };
    }
    return { kind: "unresolved", why: `the keeper's nonce ${sent} is mined at the safe block ${safeBlock} and no burn log came back, but no receipt of the ${hashes.length} known send(s) under it is found — an absent log or receipt is not proof the burn never left` };
  }

  /**
   * RT-20261126-35: the router `BurnedToSolana` for `account` that the keeper's own transaction under `nonce` emitted,
   * in a block at or after `createdAt` (ISO), or null. The first block searched is the head less the seconds since
   * then — every block is at least a second after its parent, so that block is at or before the record's. Review of
   * e3611bc: only the burn sent from the keeper at the record's persisted nonce is this record's — one transaction can
   * ever mine under it, whichever re-priced version — so an earlier crossing for the same account (a de-risk burn
   * already delivered, the window reaching before the record) is never adopted as this record's burn. Throws when the
   * head, the logs or a candidate's transaction cannot be read.
   */
  private async landedBurnSince(account: Address, createdAt: string, nonce: number, signal?: AbortSignal, atLeast?: bigint): Promise<{ hash: Hex } | null> {
    const createdMs = Date.parse(createdAt);
    if (!Number.isFinite(createdMs)) throw new Error(`the record's creation time ${createdAt} is unreadable`);
    const head = await this.d.reader.head(signal);
    // Second triage bypass of RT-20261126-35: the search must cover the block the caller's nonce read was pinned to.
    if (atLeast !== undefined && head.number < atLeast) throw new Error(`the head read (${head.number}) is behind the safe block ${atLeast} the nonce was read at`);
    const createdS = BigInt(Math.floor(createdMs / 1000));
    const back = head.timestamp > createdS ? head.timestamp - createdS : 0n;
    const from = head.number > back ? head.number - back : 0n;
    const logs = (await scanLogs(this.d.client, this.d.router, BURNED_TO_SOLANA, from, head.number, { deadlineMs: this.d.config.deadlineMs, label: "BurnedToSolana" }, signal)) as {
      args?: { account?: string };
      blockNumber?: bigint | null;
      logIndex?: number | null;
      transactionHash?: Hex | null;
    }[];
    const candidates = logs
      .filter((l) => !!l.transactionHash && l.args?.account?.toLowerCase() === account.toLowerCase())
      .map((l) => ({ hash: l.transactionHash!, block: l.blockNumber ?? 0n, index: l.logIndex ?? 0 }))
      .sort((a, b) => (a.block !== b.block ? (a.block > b.block ? -1 : 1) : b.index - a.index));
    const known = new Set((this.sentUnder.get(nonce) ?? []).map((v) => v.hash.toLowerCase()));
    const seen = new Set<string>();
    for (const c of candidates) {
      const h = c.hash.toLowerCase();
      if (seen.has(h)) continue;
      seen.add(h);
      if (known.has(h)) return { hash: c.hash };
      const tx = await this.call("getTransaction(landed burn)", signal, () => this.d.client.getTransaction({ hash: c.hash }));
      if (tx.from.toLowerCase() === this.d.keeper.toLowerCase() && tx.nonce === nonce) return { hash: c.hash };
    }
    return null;
  }

  /** Next up 50: is `account` one the Oilskin factory made? `true`, or the refusal to return. */
  private async madeByFactory(account: Address, signal?: AbortSignal): Promise<true | BurnResult> {
    if (this.factoryMade.has(account.toLowerCase())) return true;
    if (!this.d.factory) return { status: "REFUSED", reason: "no account factory configured — cannot tell an Oilskin account from a contract posing as one (RT-20261124-15)" };
    const notOurs = (why: string): BurnResult => ({ status: "REFUSED", permanent: true, reason: `not an account the Oilskin factory made: ${why}` });
    const answeredNo = (e: unknown) => e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError);
    let owner: Address;
    try {
      owner = (await this.call("owner", signal, () => this.d.client.readContract({ address: account, abi: oilskinAccountAbi, functionName: "owner" }))) as Address;
    } catch (e) {
      if (answeredNo(e)) return notOurs(`owner() did not answer (${errMsg(e)})`);
      return { status: "REFUSED", reason: `cannot read the account's owner: ${errMsg(e)}` };
    }
    let predicted: Address;
    try {
      predicted = (await this.call("accountOf", signal, () => this.d.client.readContract({ address: this.d.factory!, abi: oilskinAccountFactoryAbi, functionName: "accountOf", args: [owner] }))) as Address;
    } catch (e) {
      return { status: "REFUSED", reason: `cannot read the factory's account for ${owner}: ${errMsg(e)}` };
    }
    if (predicted.toLowerCase() !== account.toLowerCase()) return notOurs(`the factory's account for its owner ${owner} is ${predicted}`);
    this.factoryMade.add(account.toLowerCase());
    return true;
  }

  async confirmBurn(record: DispatchRecord, signal?: AbortSignal, opts?: ConfirmOptions): Promise<BurnResult> {
    // A Solana record carries the Base hash in `bridge.burnTxHash` (its `txHash` is Solana-shaped); a Base record in `txHash`.
    const sentHash = (record.bridge?.burnTxHash ?? record.txHash) as Hex | undefined;
    if (!sentHash) return { status: "FAILED", error: "confirmBurn called without a Base transaction hash" };
    let hash: Hex = sentHash;
    let receipt;
    try {
      receipt = await this.call("getTransactionReceipt", signal, () =>
        this.d.client.getTransactionReceipt({ hash }).catch((e: unknown) => {
          if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
          throw e;
        })
      );
    } catch (e) {
      return { status: "FAILED", error: `receipt read failed: ${errMsg(e)}` };
    }
    if (!receipt) {
      // RT-20261124-11 (Next up 40): a send the node forgot, or whose nonce another transaction took, never mines —
      // answering SENT for ever left the burn silently gone.
      let v = await this.unminedVerdict(record, hash, signal);
      if (v.kind === "dead" && v.final) {
        // RT-20261126-35 (ninth triage bypass): "never left Base" is judged by the search's own rule (`burnFate`): a burn of
        // this record landed under any hash is judged instead; not sent ONLY on a mined receipt of a known version that
        // burned nothing; an absent or unreadable receipt, or a log read short of the pinned safe block, is unresolved —
        // the crossing stays open (its stall-window fallback and notice take over), never closed as never sent.
        const fate = await this.burnFate(record, record.sentNonce!, [hash, record.bridge?.burnTxHash, record.txHash], signal);
        if (fate.kind === "not-sent") return { status: "FAILED", waiting: true, notSent: true, error: `${v.why}; ${fate.why}` };
        if (fate.kind === "unresolved") return { status: "FAILED", waiting: true, error: `${v.why}; not judged final: ${fate.why}` };
        let other: TransactionReceipt | null = null;
        try {
          other = await this.call("getTransactionReceipt(landed)", signal, () =>
            this.d.client.getTransactionReceipt({ hash: fate.txHash }).catch((e: unknown) => {
              if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
              throw e;
            })
          );
        } catch (e) {
          return { status: "FAILED", waiting: true, error: `${v.why}; a burn for this account landed in ${fate.txHash} and its receipt cannot be read yet: ${errMsg(e)}` };
        }
        if (!other) return { status: "FAILED", waiting: true, error: `${v.why}; but a burn for this account landed in ${fate.txHash} and its receipt is not readable yet — not judged final` };
        v = { kind: "receipt", receipt: other };
      }
      if (v.kind === "dead") return { status: "FAILED", waiting: true, error: v.why };
      if (v.kind === "out") {
        // RT-20261126-34: a burn the market priced out is re-sent at its nonce; the crossing follows the new hash. A send held
        // under a lower nonce (any record's, whatever its status) is re-priced first: it holds this one behind it.
        const clog = this.d.log.child({ account: record.account, key: record.key });
        if (record.sentNonce !== undefined) await this.serialised(() => this.repriceHeldBelow(record.sentNonce, record.sentNonce, signal, clog, true));
        const next = await this.reprice(record, hash, signal, clog, opts?.persistVersions);
        if (next) return { status: "SENT", txHash: next, ...(record.bridge ? { bridge: { ...(record.bridge as BridgeInfo), burnTxHash: next } } : {}) };
        return { status: "SENT", txHash: hash };
      }
      receipt = v.receipt;
      hash = receipt.transactionHash; // the version that mined (RT-20261126-34: an earlier one, if a re-price lost the race)
    }
    // Next up 50: a burn that burned nothing is final — nothing left the account, so nothing is in flight to deliver —
    // but only once its block is at or below the chain's safe head and still canonical (review: a receipt read at the
    // unsafe head can be reorged into a burn that succeeded). Until then it is an ordinary, retried failure.
    if (receipt.status !== "success") {
      return (await this.receiptIsFinal(receipt, signal))
        ? { status: "FAILED", permanent: true, notSent: true, error: "burn transaction reverted on chain — nothing left the account" }
        : { status: "FAILED", error: "burn transaction reverted in a block not yet safe — read again until it is" };
    }
    const s = summarizeBurns(receipt.logs, record.account, this.d.router);
    if (s.events === 0 || s.burned === 0n) {
      // Circle's own events for this account mean USDC did leave (a router address that changed since the send, say):
      // never judged dead, so the crossing stays open and a person is told at the cap (review of Next up 50).
      if (s.cctp !== null || s.message !== null) {
        return { status: "FAILED", error: "the receipt carries Circle's burn events for this account but no BurnedToSolana from this keeper's router — check the router address; the crossing stays open" };
      }
      const keptLeg = legsKeptBurnNote(s);
      return (await this.receiptIsFinal(receipt, signal))
        ? { status: "FAILED", permanent: true, notSent: true, error: `receipt succeeded but carries no BurnedToSolana for this account with a positive amount — not a burn${keptLeg ? `: ${keptLeg}, and no USDC crossed; the owner must act` : ""}` }
        : { status: "FAILED", error: `receipt carries no BurnedToSolana, in a block not yet safe — read again until it is${keptLeg ? ` (${keptLeg})` : ""}` };
    }
    if (!s.cctp || s.cctp.amount !== s.burned) return { status: "FAILED", error: `Circle's DepositForBurn (${s.cctp?.amount ?? "none"}) does not match the router's burn (${s.burned})` };
    if (!s.recipient || s.cctp.mintRecipient.toLowerCase() !== s.recipient.toLowerCase()) return { status: "FAILED", error: "the messenger's mint recipient is not the router's recorded recipient" };
    if (!s.message || s.message.amount !== s.burned) return { status: "FAILED", error: "no MessageSent carrying this burn's amount to the recorded recipient" };
    // RT-20261124-14: Circle's V2 transmitter leaves the source message's nonce empty — Iris assigns it at attestation.
    // An all-zero nonce is not recorded: the crossing then finds the attestation by this transaction and adopts it.
    const emptyNonce = /^0x0+$/.test(s.message.nonce);
    const bridge: BridgeInfo = { chain: "base", stage: "burn-confirmed", burnTxHash: hash, amountUsdc: s.burned.toString(), ...(emptyNonce ? {} : { nonce: s.message.nonce }), messageHex: s.message.hex, recipient: s.recipient };
    const keptLeg = legsKeptBurnNote(s);
    const note = `burned ${s.burned} USDC to Solana (${s.closed} ids closed, ${s.failed} skipped, ${s.usdcFromLp} from the LP); ${emptyNonce ? "Circle assigns the nonce at attestation" : `Circle nonce ${s.message.nonce}`} — delivery on Solana is the next leg${keptLeg ? ` · ${keptLeg}` : ""}`;
    return { status: "CONFIRMED", txHash: hash, note, bridge };
  }

  async confirm(record: DispatchRecord, signal?: AbortSignal, opts?: ConfirmOptions): Promise<DispatchResult> {
    if (!record.txHash) return { status: "FAILED", error: "confirm called without txHash" };
    const sentHash: Hex = record.txHash;
    let minedHash: Hex = sentHash;
    let receipt;
    try {
      receipt = await this.call("getTransactionReceipt", signal, () =>
        this.d.client.getTransactionReceipt({ hash: sentHash }).catch((e: unknown) => {
          // viem throws TransactionReceiptNotFoundError while pending.
          if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
          throw e;
        })
      );
    } catch (e) {
      return { status: "FAILED", error: `receipt read failed: ${errMsg(e)}` };
    }
    if (!receipt) {
      // RT-20261124-11 (Next up 40, PK-2 ported): still pending keeps SENT — but a send the node forgot (pending ≤ its
      // nonce) or whose nonce another transaction took (latest > its nonce, still no receipt) never mines, and answering
      // SENT for ever left the emergency unwind silently gone. Those are a re-plan, not an attempt.
      const v = await this.unminedVerdict(record, sentHash, signal);
      if (v.kind === "dead") return { status: "FAILED", waiting: true, error: v.why };
      if (v.kind === "out") {
        // RT-20261126-34: a send the market priced out holds every later keeper nonce behind it: re-price it in place —
        // after any send held under a lower nonce (any record's, a superseded one included), which holds this one.
        const clog = this.d.log.child({ account: record.account, key: record.key });
        if (record.sentNonce !== undefined) await this.serialised(() => this.repriceHeldBelow(record.sentNonce, record.sentNonce, signal, clog, true));
        const next = await this.reprice(record, sentHash, signal, clog, opts?.persistVersions);
        return { status: "SENT", txHash: next ?? sentHash };
      }
      receipt = v.receipt;
      // RT-20261126-34: the version that mined — an earlier one, if a re-price lost the race — is the one confirmed.
      minedHash = receipt.transactionHash;
    }
    if (receipt.status === "success") {
      // A successful transaction is not a successful PROTECTION. The router's
      // `unwind` is a no-op when the venue it resolved holds nothing of the
      // account's — after a registry venue switch every position on the old
      // venue read exactly like that: repaid 0, closed 0, receipt status 1,
      // and this method called it CONFIRMED while the Aave debt rode to
      // liquidation (audit wave 2, M-HIGH-1). Read what the unwind DID from
      // its own event and refuse to confirm a repay that repaid nothing.
      const moved = summarizeUnwinds(receipt.logs, record.account, this.d.router);
      if (moved.events === 0) {
        return {
          status: "FAILED",
          error: `transaction ${minedHash} succeeded but its receipt carries no LeveragedLpUnwound for this account — cannot confirm that anything moved`,
        };
      }
      if (moved.repaid === 0n) return { status: "FAILED", error: repaidNothingError(minedHash, moved) };
      // The total says something was repaid; the router's `VenueRepaid` events say WHERE. Every
      // venue the account still owes USDC on must be among them, or the repay landed on another
      // book than the one that fired the rung — dust collateral or a small healthy debt on the
      // registry's new pointer used to take it while the Aave debt rode (RISKS §8 residual (a),
      // closed 2026-09-09). Read the venues NOW, through the same reader the world check uses:
      // a venue that cannot be read may be the one still owing, so that is not confirmed either.
      const where = await this.untouchedVenues(record.account, moved.byVenue, signal);
      if (where.unreadable !== null) {
        return {
          status: "FAILED",
          error:
            `transaction ${minedHash} succeeded and repaid ${moved.repaid}, but the registry's venues could not be re-read to prove ` +
            `no debt was left untouched (${where.unreadable}) — not confirming what cannot be verified`,
        };
      }
      if (where.untouched.length) {
        // Slice 5: judged against the books persisted at dispatch. An honest shortfall (the worse
        // book paid, USDC exhausted, a book owed then left for the retry) is CONFIRMED and said;
        // a skipped book, or debt on a venue that owed nothing at dispatch, is FAILED.
        const reached = [...moved.byVenue].map(([v, amt]) => `${v} ${amt}`).join(", ") || "no venue named";
        const left = where.untouched.map((u) => `${u.venue} (${u.debtUsdc} USDC still owed)`).join(", ");
        const verdict = judgeUntouched(record.venueBooks, moved.byVenue, where.untouched, where.heldAfter);
        if (!verdict.honest) {
          return {
            status: "FAILED",
            error: `transaction ${minedHash} succeeded and repaid ${moved.repaid} (${reached}) but left USDC debt untouched on ${left}: ${verdict.why}`,
          };
        }
        return { status: "CONFIRMED", txHash: minedHash, note: [verdict.note, keptNotes(moved)].filter((n): n is string => !!n).join(" · ") || undefined };
      }
      const kept = keptNotes(moved);
      return kept ? { status: "CONFIRMED", txHash: minedHash, note: kept } : { status: "CONFIRMED", txHash: minedHash };
    }

    // A revert on chain after a clean simulation is usually the grant or a
    // budget consumed in between (audit C-MED-8). That is PERMANENT and needs
    // the user — retrying it five times and calling it transient hides the
    // only thing a human could fix.
    try {
      const grant = await this.readGrant(record.account, this.d.router, GRANT_SELECTORS["StrategyRouter.unwind"], signal);
      if (!grant.active || !grant.allowCallback) {
        return {
          status: "REFUSED",
          permanent: true,
          reason: `transaction reverted on-chain (${minedHash}) and the grant is ${grant.active ? "not callback-enabled" : "no longer active"} — the owner must re-grant`,
        };
      }
    } catch {
      /* fall through to FAILED */
    }
    return { status: "FAILED", error: `transaction reverted on-chain (${minedHash})` };
  }

  // ---- internals ----------------------------------------------------------

  private async deliver(e: Parameters<typeof eventNow>[0]): Promise<{ personReached: boolean }> {
    if (!this.d.notifier) return { personReached: false };
    return this.d.notifier.deliver(eventNow(e, this.now));
  }

  private bandToleranceFor(attempts: number): number {
    const base = this.d.config.bandToleranceBps;
    const max = Math.max(base, this.d.config.bandMaxToleranceBps);
    // Each retry widens the window: the price move that triggered an emergency
    // exit is exactly what breaks a 1 % band, and an exit at a worse price
    // beats no exit at all (audit C-MED-4).
    return Math.min(max, base * (Math.max(0, attempts) + 1));
  }

  /**
   * Venues where the account STILL owes USDC that the receipt's `VenueRepaid` events do not name.
   * Without a venue reader (no router configured: the Aave-only, observe-and-value shape) there is
   * no registry to ask and the total is all there is — `[]`. Any read failure is `unreadable`:
   * confirm() fails closed on it rather than confirming a receipt it cannot check.
   */
  private async untouchedVenues(
    account: Address,
    byVenue: ReadonlyMap<string, bigint>,
    signal?: AbortSignal
  ): Promise<{ unreadable: string | null; untouched: { venue: Address; debtUsdc: bigint }[]; heldAfter: bigint | null }> {
    if (!this.d.venues) return { unreadable: null, untouched: [], heldAfter: null };
    let ctx;
    let snap;
    try {
      ctx = await this.d.venues.readContext(signal);
      snap = await this.d.venues.readAccount(account, ctx, signal);
    } catch (e) {
      return { unreadable: errMsg(e), untouched: [], heldAfter: null };
    }
    const problems = [
      ...ctx.unreadableAssets.map((u) => `registry ${u.symbol}: ${u.reason}`),
      ...snap.unreadable.map((u) => `venue ${u.venue}: ${u.reason}`),
    ];
    if (problems.length) return { unreadable: problems.join("; "), untouched: [], heldAfter: null };
    const untouched = snap.venues
      // A residual at or below LOAN_DUST_UNITS is rounding, not a book still owed (slice C, RISKS §8).
      .filter((v) => !isLoanDust(v.debtUsdc) && (byVenue.get(v.venue.toLowerCase()) ?? 0n) === 0n)
      .map((v) => ({ venue: v.venue, debtUsdc: v.debtUsdc }));
    let heldAfter: bigint | null = null;
    if (untouched.length) {
      // Only for the message: did the router run dry on the worse book, or skip this one?
      try {
        heldAfter = await this.call("usdc.balanceOf", signal, () =>
          this.d.client.readContract({ address: this.d.usdc, abi: erc20BalanceAbi, functionName: "balanceOf", args: [account] })
        );
      } catch {
        heldAfter = null;
      }
    }
    return { unreadable: null, untouched, heldAfter };
  }

  /**
   * Every venue the registry names for the account, with the USDC it owes there and its health
   * factor there — the dispatch-time snapshot `confirm()` judges an untouched venue against.
   * `null` without a venue reader (the Aave-only shape has no registry to ask); throws when the
   * registry or a venue cannot be read, and the dispatch fails closed on that.
   */
  private async readBooks(account: Address, signal?: AbortSignal): Promise<VenueBook[] | null> {
    if (!this.d.venues) return null;
    const ctx = await this.d.venues.readContext(signal);
    const snap = await this.d.venues.readAccount(account, ctx, signal);
    const problems = [
      ...ctx.unreadableAssets.map((u) => `registry ${u.symbol}: ${u.reason}`),
      ...snap.unreadable.map((u) => `venue ${u.venue}: ${u.reason}`),
    ];
    if (problems.length) throw new Error(problems.join("; "));
    return snap.venues.map((v) => ({ venue: v.venue, debtUsdc: v.debtUsdc.toString(), hfWad: v.healthFactorWad.toString() }));
  }

  /** RT-20261126-9 (Next up 39): the standing check's read — the same grant a dispatch reads, judged at chain time. */
  async grantFor(account: Address, signal?: AbortSignal): Promise<StandingGrant> {
    const selector = GRANT_SELECTORS["StrategyRouter.unwind"];
    const g = await this.readGrant(account, this.d.router, selector, signal);
    const nowS = Number(await this.chainNowS(signal));
    const why = !g.active
      ? "no active grant names this keeper for the router's unwind (never given, revoked, or given to another key)"
      : !g.allowCallback
        ? "the grant lacks allowCallback — every unwind would revert NotActivePeripheral (a mis-issued grant)"
        : g.expiry > 0 && g.expiry <= nowS
          ? `the grant expired at ${g.expiry}`
          : undefined;
    return { live: why === undefined, ...(why ? { why } : {}), target: this.d.router, selector, active: g.active, allowCallback: g.allowCallback, expiry: g.expiry, nowS };
  }

  async readGrant(account: Address, target: Address, selector: Hex, signal?: AbortSignal): Promise<GrantState> {
    const g = await this.call(`grantOf(${target},${selector})`, signal, () =>
      this.d.client.readContract({
        address: account,
        abi: oilskinAccountAbi,
        functionName: "grantOf",
        args: [this.d.keeper, target, selector],
      })
    );
    const [active, maxValuePerPeriod, valueSpent, , expiry, , allowCallback] = g;
    return { active, maxValuePerPeriod, valueSpent, expiry: Number(expiry), allowCallback };
  }

  /**
   * RT-20261129-11, triage bypass 6: the ids the direct venue minted for `account` from block `from` to `head` (the block
   * `positionsOf` was read at, triage bypass 7),
   * from its `LpMinted` log filtered to the account's own topic (only the venue emits it, for the account that called
   * `open`, so no stranger can add an id). Read newest first in windows of `NAMED_SCAN_CHUNK`, at most
   * `OWN_MINTS_SINCE_READS` of them; `complete` is false when the range was longer than that (the older blocks are the
   * record's to read).
   */
  private async ownMintsSince(venue: Address, account: Address, from: bigint, head: bigint, signal?: AbortSignal): Promise<{ ids: Set<bigint>; complete: boolean }> {
    const ids = new Set<bigint>();
    let end = head;
    for (let reads = 0; end >= from; reads++) {
      if (reads >= OWN_MINTS_SINCE_READS) return { ids, complete: false };
      const start = end - NAMED_SCAN_CHUNK + 1n > from ? end - NAMED_SCAN_CHUNK + 1n : from;
      const logs = (await this.call(`eth_getLogs LpMinted(${start}-${end}, own)`, signal, () =>
        this.d.client.getLogs({ address: venue, event: lpMintedEvent, args: { account }, fromBlock: start, toBlock: end, strict: true })
      )) as { args?: Record<string, unknown> }[];
      for (const log of logs) {
        const who = log.args?.account;
        const id = log.args?.positionId;
        if (typeof who === "string" && who.toLowerCase() === account.toLowerCase() && typeof id === "bigint") ids.add(id);
      }
      end = start - 1n;
    }
    return { ids, complete: true };
  }

  private async readLpState(
    account: Address,
    signal?: AbortSignal
  ): Promise<{ positions: PlannedPosition[]; pools: Map<Hex, PoolInfo>; idleUsdc: bigint }> {
    // Both LP venues (2026-09-11): the engine venue and, when the router names one, the direct
    // Slipstream venue. Each pool id belongs to exactly one venue; the price and token reads for a
    // pool go to the venue that listed it, and the router resolves the unwind's ids the same way.
    const venues: { venue: Address; direct: boolean }[] = [{ venue: this.d.lpVenue, direct: false }];
    if (this.d.lpVenueDirect) venues.push({ venue: this.d.lpVenueDirect, direct: true });
    const positions: PlannedPosition[] = [];
    const venueOfPool = new Map<Hex, Address>();
    for (const { venue, direct } of venues) {
      const label = direct ? "direct venue" : "engine venue";
      let ids: readonly bigint[];
      // RT-20261129-11, triage bypass 7: the direct venue's positions and the account's own mints since the record's
      // cursor are read at ONE block — the head read here, uncached (viem's cache could hand back a head older than the
      // block `positionsOf` sees at `latest`, and an id minted in between was listed but missing from the own-mint read).
      // `positionsOf` is read pinned to that head; if the node will not answer at that block (one that lags it), it is
      // read at `latest` and the own-mint read can then never count as complete (`planPinned`).
      const ownRead = direct && this.d.ownMints && this.d.ownMints.through() !== null;
      let planHead: bigint | null = null;
      let planPinned = false;
      if (ownRead) {
        try {
          planHead = await this.call("eth_blockNumber(lp state)", signal, () => this.d.client.getBlockNumber({ cacheTime: 0 }));
        } catch (e) {
          this.d.log.warn("direct venue: the head could not be read — the account's own mints since the record are not read, and every unplaced id is possibly its own this dispatch", { account, error: errMsg(e) });
        }
      }
      try {
        let pinnedIds: readonly bigint[] | null = null;
        if (direct && planHead !== null) {
          try {
            pinnedIds = await this.call(`positionsOf[${label}]@${planHead}`, signal, () =>
              this.d.client.readContract({ address: venue, abi: directLpVenueAbi, functionName: "positionsOf", args: [account], blockNumber: planHead! })
            );
            planPinned = true;
          } catch (e) {
            if (signal?.aborted) throw e;
            this.d.log.warn("direct venue: positionsOf at the planning head failed — read at latest; every unplaced id is possibly the account's own this dispatch", { account, block: planHead.toString(), error: errMsg(e) });
          }
        }
        ids = pinnedIds
          ? pinnedIds
          : direct
          ? await this.call(`positionsOf[${label}]`, signal, () =>
              this.d.client.readContract({ address: venue, abi: directLpVenueAbi, functionName: "positionsOf", args: [account] })
            )
          : await this.call(`positionsOf[${label}]`, signal, () =>
              this.d.client.readContract({ address: venue, abi: lpVenueAbi, functionName: "positionsOf", args: [account] })
            );
      } catch (e) {
        // Slice A (RISKS §12): the engine venue refuses to enumerate when gas, shape, consistency
        // or ownership disagree, and says why; the direct venue refuses with `PositionsUnreadable`
        // when the gauge or the position manager did not answer. Carry the name into the REFUSED
        // reason; the dispatch never proceeds as if the account held no positions there.
        const rv = revertName(e);
        const named =
          describeLpEnumerationFault(rv?.name, rv?.args) ??
          (rv?.name === "PositionsUnreadable" ? `${label}: the gauge or the position manager did not answer (PositionsUnreadable)` : null);
        throw named ? new Error(`positionsOf refused — ${named}`) : e;
      }
      if (direct) {
        // Audit wave 3, W3-MED-2: unstaked tokens beyond the venue's window are not listed (a
        // stranger can pad an account's holdings; the account's own staked list is always whole).
        // Named here so a plan that closes only what is visible is never mistaken for the whole.
        try {
          const [held, scanned] = await this.call("unstakedOverflow", signal, () =>
            this.d.client.readContract({ address: venue, abi: directLpVenueAbi, functionName: "unstakedOverflow", args: [account] })
          );
          if (held > scanned) {
            this.d.log.warn("direct venue: unstaked Slipstream tokens beyond the enumeration window are not listed — the staked positions are whole; the rest may be a stranger's", {
              account,
              held: held.toString(),
              scanned: scanned.toString(),
            });
          }
        } catch (e) {
          this.d.log.warn("direct venue: unstakedOverflow unreadable", { account, error: errMsg(e) });
        }
      }
      // RT-20261124-23 (review of Next up 32, F2): `positionsOf` lists the ids this venue staked for the account first
      // (its own record, which no stranger can add to), then the account's unstaked NFTs. Within that list the gauge
      // says "staked" for exactly that prefix, so it is read until the first id that is not: those ids are the
      // account's own positions and go first in any close. An unreadable answer ends the prefix there (the order then
      // falls back to probed value, as before), never a refusal.
      let ownPrefix = direct;
      // An unreadable `positionRange` ends the prefix with its answer unknown: an id after it may be staked (own).
      let stakedUnknown = false;
      // RT-20261129-11: and every id the venue's mint log names for this account (only the venue emits it, for the
      // account that called `open`), so a position the venue could not stake is still the account's own.
      const minted = direct && this.d.ownMints ? new Set(this.d.ownMints.ids(account)) : null;
      const recordThrough = direct && this.d.ownMints ? this.d.ownMints.through() : null;
      if (direct && this.d.ownMints && recordThrough === null) {
        this.d.log.warn("direct venue: the mint record has not been read yet — own positions are the staked ones only, and no other id is taken for a stranger's in a cross-chain burn", { account });
      }
      // RT-20261129-11, triage bypass 6: the record is read once a tick, after the tick's dispatches, and past a held
      // discovery cursor it may lag further; an open minted since is not in it. This account's own LpMinted logs since
      // the record's cursor are read here, up to the head this dispatch plans against, so its own positions are known
      // whatever the record's lag (`ownMintsSince`).
      let sinceRead = false;
      if (minted && recordThrough !== null && planHead !== null) {
        try {
          const since = await this.ownMintsSince(venue, account, recordThrough + 1n, planHead, signal);
          for (const id of since.ids) minted.add(id);
          sinceRead = since.complete && planPinned;
        } catch (e) {
          this.d.log.warn("direct venue: this account's mints since the record's cursor could not be read — every unplaced id is possibly its own this dispatch", { account, error: errMsg(e) });
        }
      }
      const incompleteFrom = direct ? (this.d.ownMints?.incompleteFrom?.(account) ?? null) : null;
      // Review W8-R2: the mint record vouches for this account when it has been read (through set), the account is not
      // marked incomplete, this dispatch read the account's own mints from the record's cursor to the pinned head itself
      // (triage bypass 6, 7), and the record's reader held nothing back (`vouching`, or `wholeToCoverage` short of the
      // head). Triage bypass 8: when that own-mint read did not complete — the head unreadable, the pinned block refused,
      // the range longer than `OWN_MINTS_SINCE_READS` windows — the record does NOT vouch for this dispatch, whatever its
      // reader says (the reader's coverage is judged against the tick's head, which a dispatch before the tick's head
      // read, or one at latest, may pass): every unplaced direct-venue id is then possibly the account's own. With no
      // record kept at all, own is the staked record alone (as before 26b2ec5) and every other id is a stranger's.
      const vouches =
        !this.d.ownMints ||
        (recordThrough !== null &&
          incompleteFrom === null &&
          sinceRead &&
          ((this.d.ownMints.vouching?.() ?? true) || (this.d.ownMints.wholeToCoverage?.() ?? false)));
      if (incompleteFrom !== null) {
        this.d.log.warn("direct venue: the mint record left this account's own mints out from a block it flooded — an unstaked own position minted there is ranked by value, as anyone's", {
          account,
          fromBlock: incompleteFrom.toString(),
        });
      }
      for (const id of ids) {
        let poolId: Hex;
        let own = false;
        if (ownPrefix) {
          try {
            const [, , , staked] = await this.call(`positionRange(${id})`, signal, () =>
              this.d.client.readContract({ address: venue, abi: directLpVenueAbi, functionName: "positionRange", args: [id, account] })
            );
            own = staked;
          } catch (e) {
            this.d.log.warn("direct venue: positionRange unreadable — the account's own positions are ranked by value from here", { account, id: id.toString(), error: errMsg(e) });
            stakedUnknown = true;
          }
          if (!own) ownPrefix = false;
        }
        if (!own && minted?.has(id)) own = true;
        if (direct) {
          // A staked id is the gauge's on the NFT's books and the account's on the gauge's: ask
          // the venue whether the ACCOUNT owns it, never the NFT owner.
          const [pid, owned] = await this.call(`ownedPool(${id})`, signal, () =>
            this.d.client.readContract({ address: venue, abi: directLpVenueAbi, functionName: "ownedPool", args: [id, account] })
          );
          if (!owned) continue;
          poolId = pid;
        } else {
          [poolId] = await this.call(`poolOf(${id})`, signal, () =>
            this.d.client.readContract({ address: venue, abi: lpVenueAbi, functionName: "poolOf", args: [id] })
          );
          // RT-20261126-20 (third bypass): the engine venue lists only the engine's own record for the account
          // (`userPositions(account, i)`, filled by `deposit`, which takes no recipient: the depositor is the owner,
          // ISnuggleVault FACT 1/4), and refuses an id whose recorded owner is not the account (`OwnerMismatch`). A
          // stranger cannot add to it, so every id it lists is a position this account opened.
          own = true;
        }
        // RT-20261126-20 (review W8-R2): a direct-venue id that is not own is a STRANGER's only when the records vouch —
        // the staked prefix was read through, and the mint record has read the account whole (`vouches`). Otherwise it
        // may be the account's own position that the record cannot yet name, and it is left unplaced.
        const stranger = direct && !own && vouches && !stakedUnknown;
        positions.push(own ? { id, poolId, valueUsdc: null, own: true } : stranger ? { id, poolId, valueUsdc: null, stranger: true } : { id, poolId, valueUsdc: null });
        venueOfPool.set(poolId, venue);
      }
      // RT-20261129-11, review F2: the venue lists unstaked tokens only up to its enumeration window, so a stranger's
      // dust can push the account's own unstaked position out of `positionsOf` altogether. Every minted id it did not
      // list is asked directly; one the account still holds is added as its own.
      if (minted) {
        const listed = new Set(ids);
        for (const id of minted) {
          if (listed.has(id)) continue;
          let held: readonly [Hex, boolean];
          try {
            held = (await this.call(`ownedPool(${id})`, signal, () =>
              this.d.client.readContract({ address: venue, abi: directLpVenueAbi, functionName: "ownedPool", args: [id, account] })
            )) as readonly [Hex, boolean];
          } catch (e) {
            this.d.log.warn("direct venue: a minted position could not be read — left to the next dispatch", { account, id: id.toString(), error: errMsg(e) });
            continue;
          }
          if (!held[1]) continue;
          positions.push({ id, poolId: held[0], valueUsdc: null, own: true });
          venueOfPool.set(held[0], venue);
        }
      }
    }
    // Next up 70: which book each id is (the router's `lpOnlyId` record). Every id is asked, so a re-key loses nothing
    // this read can see. An unreadable answer is `undefined` — held with neither book (`PlannedPosition.lpOnly`).
    for (const p of positions) {
      try {
        p.lpOnly = await this.call(`lpOnlyId(${p.id})`, signal, () =>
          this.d.client.readContract({
            address: this.d.router,
            abi: strategyRouterAbi,
            functionName: "lpOnlyId",
            args: [account, p.id],
          })
        );
      } catch (e) {
        this.d.log.warn("lpOnlyId unreadable — the id is held with neither book this dispatch", { account, id: p.id.toString(), error: errMsg(e) });
      }
    }
    const pools = new Map<Hex, PoolInfo>();
    for (const poolId of new Set(positions.map((p) => p.poolId))) {
      const venue = venueOfPool.get(poolId) ?? this.d.lpVenue;
      const sqrtPriceX96 = await this.call(`poolSqrtPriceX96(${poolId})`, signal, () =>
        this.d.client.readContract({ address: venue, abi: lpVenueAbi, functionName: "poolSqrtPriceX96", args: [poolId] })
      );
      const [token0, token1, pool] = await this.call(`poolTokens(${poolId})`, signal, () =>
        this.d.client.readContract({ address: venue, abi: lpVenueAbi, functionName: "poolTokens", args: [poolId] })
      );
      const usdc = this.d.usdc.toLowerCase();
      const needsSwap = token0.toLowerCase() !== usdc || token1.toLowerCase() !== usdc;
      let swap: SwapQuote = NO_SWAP;
      let quoteHeld: string | undefined;
      if (needsSwap && sqrtPriceX96 > 0n) {
        try {
          const nonUsdc = (token0.toLowerCase() === usdc ? token1 : token0) as Address;
          const nonUsdcDecimals = await this.tokenDecimals(nonUsdc, signal);
          const tickSpacing = await this.poolTickSpacing(pool as Address, signal);
          swap = quoteForPool({
            sqrtPriceX96,
            token0: token0 as Address,
            token1: token1 as Address,
            usdc: this.d.usdc,
            nonUsdcDecimals,
            maxSlippageBps: this.d.config.swapMaxSlippageBps,
            tickSpacing,
          }).quote;
        } catch (e) {
          // Leave the quote empty: the planner refuses this pool by name rather
          // than the keeper guessing a floor. Never a swap without a price.
          if (e instanceof QuoteUnpriceableError) quoteHeld = e.message;
          this.d.log.warn("could not build a swap quote for a pool — it will be refused, not guessed", {
            poolId,
            error: errMsg(e),
          });
        }
      }
      pools.set(poolId, { sqrtPriceX96, swap, needsSwap, ...(quoteHeld ? { quoteHeld } : {}) });
    }
    const idleUsdc = await this.call("usdc.balanceOf", signal, () =>
      this.d.client.readContract({ address: this.d.usdc, abi: erc20BalanceAbi, functionName: "balanceOf", args: [account] })
    );
    return { positions, pools, idleUsdc };
  }

  private async tokenDecimals(token: Address, signal?: AbortSignal): Promise<number> {
    const k = token.toLowerCase();
    const hit = this.decimalsCache.get(k);
    if (hit !== undefined) return hit;
    const d = await this.call(`decimals(${token})`, signal, () =>
      this.d.client.readContract({ address: token, abi: erc20BalanceAbi, functionName: "decimals" })
    );
    const n = Number(d);
    this.decimalsCache.set(k, n);
    return n;
  }

  private async poolTickSpacing(pool: Address, signal?: AbortSignal): Promise<number> {
    const k = pool.toLowerCase();
    const hit = this.tickSpacingCache.get(k);
    if (hit !== undefined) return hit;
    const t = await this.call(`tickSpacing(${pool})`, signal, () =>
      this.d.client.readContract({ address: pool, abi: clPoolAbi, functionName: "tickSpacing" })
    );
    const n = Number(t);
    this.tickSpacingCache.set(k, n);
    return n;
  }

  /**
   * Fill in `valueUsdc` for as many ids as the probe budget allows, by
   * simulating the very call the plan would make for that id alone. The
   * simulation is an `eth_call`: nothing is broadcast, nothing is mutated, and
   * the number is the router's own answer rather than an estimate of ours.
   */
  /**
   * Steps 3b–5 of `dispatch` for one collateral asset: probe the ids' values through it, plan, keep the plan inside the
   * signed grant, simulate. PAUSED: the router refused the keeper on this asset (KeeperAssetNotAllowed), so another
   * held collateral may still carry the protection (Next up 150); STOP: any other refusal, as before.
   */
  private async planAndSimulate(
    s: {
      account: Address;
      record: DispatchRecord;
      valuation: OkValuation;
      positions: PlannedPosition[];
      pools: Map<Hex, PoolInfo>;
      idleUsdc: bigint;
      usdcNeeded: bigint | null;
      bandToleranceBps: number;
      nowS: bigint;
      selector: Hex;
      signal?: AbortSignal;
      log: Logger;
    },
    collateralAsset: Address,
    /** false: reuse the values an earlier collateral's probes set (Next up 150 — they do not depend on the asset). */
    probe: boolean
  ): Promise<
    | { kind: "READY"; plan: Extract<ReturnType<typeof planAction>, { kind: "CALLS" }>; calls: { target: Address; value: bigint; data: Hex; callback: boolean }[] }
    | { kind: "PAUSED"; hold: Extract<DispatchResult, { status: "REFUSED" }> }
    | { kind: "STOP"; result: DispatchResult }
  > {
    const { account, valuation, positions, pools, bandToleranceBps, nowS, signal, log } = s;
    // Value every id the plan might close, by simulating what the router would
    // hand back for it. Bounded; unprobed ids sort last.
    if (probe && positions.length > 0) {
      await this.probeValues(account, collateralAsset, positions, pools, nowS, bandToleranceBps, signal, log);
    }

    // 4. Plan — one unwind per pool, one selector, one grant.
    const plan = planAction({
      account,
      action: s.record.action,
      collateralAsset,
      router: this.d.router,
      book: bookOf(positions),
      positions,
      pools,
      idleUsdc: s.idleUsdc,
      usdcNeeded: s.usdcNeeded,
      bandToleranceBps,
      nowS,
      txDeadlineS: this.d.config.txDeadlineS,
    });
    if (plan.kind === "NOTHING") return { kind: "STOP", result: { status: "REFUSED", reason: plan.reason } };
    if (plan.kind === "REFUSE") return { kind: "STOP", result: plan.held ? quoteHold(plan.reason) : { status: "REFUSED", reason: plan.reason } };
    // RT-20261124-23: one transaction closes at most MAX_CLOSE_IDS_PER_TX ids, most valuable first; the rest wait for a
    // later tick. Many ids beyond the bound are most likely a stranger's dust minted to the account.
    if (plan.leftOver > 0) log.warn("close capped for one transaction: ids left for a later tick", { leftOver: plan.leftOver, closing: plan.closeIds.length });

    const outside = plan.grantsNeeded.filter((g) => g.target !== this.d.router || g.selector !== s.selector);
    if (outside.length) {
      // Defensive: this is the C-HIGH-1 class (a plan reaching outside the
      // user's single signed Permission). It must never happen again.
      return {
        kind: "STOP",
        result: {
          status: "REFUSED",
          permanent: true,
          reason: `plan needs a grant outside the signed one: ${outside.map((g) => `${g.target}:${g.selector}`).join(", ")}`,
        },
      };
    }

    // 5. Simulate from the keeper address.
    const calls = plan.calls.map((c: KeeperCall) => ({ target: c.target, value: c.value, data: c.data, callback: c.callback }));
    try {
      await this.call("simulate execAsKeeper", signal, () =>
        this.d.client.simulateContract({
          address: account,
          abi: keeperExecAbi,
          functionName: "execAsKeeper",
          args: [calls],
          account: this.d.keeper,
        })
      );
    } catch (e) {
      const rv = revertName(e);
      if (rv && GRANT_ERRORS.has(rv.name)) return { kind: "STOP", result: { status: "REFUSED", reason: `simulation reverted ${rv.name}(${rv.args.join(",")})` } };
      const assetHold = keeperAssetHold(rv);
      if (assetHold) return { kind: "PAUSED", hold: assetHold as Extract<DispatchResult, { status: "REFUSED" }> };
      if (rv && CONFIG_ERRORS.has(rv.name)) {
        return { kind: "STOP", result: { status: "REFUSED", permanent: true, reason: `simulation reverted ${rv.name}(${rv.args.join(",")}) — mis-issued grant` } };
      }
      const held = twapGuardRefusal(rv);
      if (held?.status === "REFUSED" && rv?.name === "KeeperAccountHealthy" && valuation.oracleDisagreement?.direction === "venue-optimistic") {
        // Next up 10, the founder's rule of 2026-11-27: the chain's gate reads the venue's own HF, and the venue's oracle
        // values this collateral higher than the keeper's feed. The keeper judges the rung fired; the chain will not let
        // it act until the venue's oracle agrees. A person hears this at once, not after a wait.
        return { kind: "STOP", result: { ...held, escalateNow: true, reason: `${held.reason}. The venue's oracle reads this collateral higher than the keeper's price feed (venue HF ${formatUnits(valuation.oracleDisagreement.venueHfWad, 18)}, the feed implies at least ${formatUnits(valuation.oracleDisagreement.impliedFloorWad, 18)}): the keeper's protection is held until the venue's own price moves — the owner can repay or close now` } };
      }
      if (held) return { kind: "STOP", result: held };
      return { kind: "STOP", result: { status: "FAILED", error: `simulation failed: ${rv ? `${rv.name}(${rv.args.join(",")})` : errMsg(e)}` } };
    }
    return { kind: "READY", plan, calls };
  }

  /** Next up 150: the router's allow flag for the keeper on `asset`; null when it cannot be read (fail closed: the hold stands). */
  private async keeperAllowedFlag(account: Address, asset: Address, signal?: AbortSignal): Promise<boolean | null> {
    try {
      const v = await this.call("keeperAssetAllowed", signal, () =>
        this.d.client.readContract({ address: this.d.router, abi: strategyRouterAbi, functionName: "keeperAssetAllowed", args: [account, asset] })
      );
      return typeof v === "boolean" ? v : null;
    } catch {
      return null;
    }
  }

  /**
   * Next up 150: the account's other held collaterals, largest first, a keeper's unwind may name instead of a paused
   * dominant one — only those whose exit list (the registry's current venue and every previous one, the router's
   * `_exitVenues`) contains EVERY venue the account owes above dust on, so the repay reaches the same books and
   * `confirm()` never meets a book skipped for want of a list. No venue reader, or any registry or venue read that
   * fails: none, and the dominant's hold stands. `why` says what each collateral left out lacked.
   */
  private async alternateCollaterals(account: Address, valuation: OkValuation, signal?: AbortSignal): Promise<{ candidates: CollateralShare[]; why: string[] }> {
    const dominant = valuation.dominantCollateral.asset.toLowerCase();
    const others = valuation.collateral.filter((c) => c.asset.toLowerCase() !== dominant);
    if (others.length === 0) return { candidates: [], why: [] };
    if (!this.d.venues) return { candidates: [], why: ["no venue reader to prove another collateral's lending contracts reach the debt"] };
    let ctx;
    let snap;
    try {
      ctx = await this.d.venues.readContext(signal);
      snap = await this.d.venues.readAccount(account, ctx, signal);
    } catch (e) {
      return { candidates: [], why: [`the registry's lending contracts could not be read (${errMsg(e)})`] };
    }
    const problems = [...ctx.unreadableAssets.map((u) => `registry ${u.symbol}: ${u.reason}`), ...snap.unreadable.map((u) => `venue ${u.venue}: ${u.reason}`)];
    if (problems.length) return { candidates: [], why: [`the registry's lending contracts could not be read (${problems.join("; ")})`] };
    const owing = snap.venues.filter((v) => !isLoanDust(v.debtUsdc)).map((v) => v.venue.toLowerCase());
    if (owing.length === 0) return { candidates: [], why: ["no lending contract reads as owing"] };
    const candidates: CollateralShare[] = [];
    const why: string[] = [];
    for (const c of others) {
      const list = new Set(ctx.venues.filter((v) => v.assets.some((a) => a.asset.toLowerCase() === c.asset.toLowerCase())).map((v) => v.venue.toLowerCase()));
      const missing = owing.filter((v) => !list.has(v));
      if (missing.length) why.push(`${c.symbol}: its lending contracts do not reach the debt on ${missing.join(", ")}`);
      else candidates.push(c);
    }
    return { candidates, why };
  }

  private async probeValues(
    account: Address,
    collateralAsset: Address,
    positions: PlannedPosition[],
    pools: Map<Hex, PoolInfo>,
    nowS: bigint,
    bandToleranceBps: number,
    signal: AbortSignal | undefined,
    log: Logger,
    /** "unwind" (the default) or "burn": the probe rides the selector the account's grant covers (A5.2). */
    via: "unwind" | "burn" = "unwind"
  ): Promise<void> {
    const budget = Math.max(0, this.d.config.maxValueProbes);
    let probed = 0;
    let failed = 0;
    // RT-20261126-20 (third bypass; review W8-R2): the account's own ids are probed first, then ids the records cannot
    // place (possibly its own), then a vouched stranger's, so a stranger's flood cannot spend the budget before them
    // (stable: within each group, the order they were listed in). The array is not reordered.
    const order = [
      ...positions.filter((p) => p.own === true),
      ...positions.filter((p) => p.own !== true && p.stranger !== true),
      ...positions.filter((p) => p.own !== true && p.stranger === true),
    ];
    for (const p of order) {
      if (probed >= budget) break;
      const info = pools.get(p.poolId);
      if (!info || info.sqrtPriceX96 <= 0n) continue;
      const single =
        via === "burn"
          ? planBurn({
              account,
              action: "burn-emergency", // "this id, whole" — the probe closes exactly one id and burns its proceeds (a simulation burns nothing)
              router: this.d.router,
              positions: [{ ...p, valueUsdc: null }],
              pools,
              idleUsdc: 0n,
              usdcNeeded: null,
              maxFeeBps: 0,
              minFinalityThreshold: 1000,
              bandToleranceBps,
              nowS,
              txDeadlineS: this.d.config.txDeadlineS,
              probe: true, // plan this one id whoever it belongs to: a simulation, never sent
            })
          : planAction({
              account,
              action: "emergency-unwind", // "this id, whole" — the probe closes exactly one id
              collateralAsset,
              router: this.d.router,
              positions: [{ ...p, valueUsdc: null }],
              pools,
              idleUsdc: 0n,
              usdcNeeded: null,
              bandToleranceBps,
              nowS,
              txDeadlineS: this.d.config.txDeadlineS,
              repay: false, // measure the close, nothing else
            });
      if (single.kind !== "CALLS") continue;
      probed += 1;
      try {
        const sim = await this.call(`probe unwind(${p.id})`, signal, () =>
          this.d.client.simulateContract({
            address: account,
            abi: keeperExecAbi,
            functionName: "execAsKeeper",
            args: [single.calls.map((c) => ({ target: c.target, value: c.value, data: c.data, callback: c.callback }))],
            account: this.d.keeper,
          })
        );
        const results = sim.result as readonly Hex[];
        const [usdcFromLp] = decodeFunctionResult({ abi: strategyRouterAbi, functionName: via === "burn" ? "closeLpAndBurn" : "unwind", data: results[0] }) as readonly bigint[];
        p.valueUsdc = usdcFromLp;
      } catch (e) {
        failed += 1;
        p.valueUsdc = null;
        if (revertName(e)?.name === "KeeperAssetNotAllowed") {
          // Next up 150: the router refuses the keeper on this collateral before any id; the simulation names it.
          log.info("value probes stopped: the keeper is paused on this collateral (KeeperAssetNotAllowed)", { id: p.id.toString(), collateralAsset });
          break;
        }
        if (revertName(e)?.name === "KeeperAccountHealthy") {
          // Next up 10: the health gate refuses every id alike; the send will be held the same way, so stop probing.
          log.info("value probes stopped: the router's health gate holds the keeper's LP close (KeeperAccountHealthy)", { id: p.id.toString() });
          break;
        }
        log.debug("value probe failed — id sorts last", { id: p.id.toString(), error: errMsg(e) });
      }
    }
    if (positions.length > budget || failed > 0) {
      log.info("value probes bounded", { ids: positions.length, probed, failed, budget });
    }
  }

  /** Fresh valuation; decides whether the recorded action is still warranted. */
  private async worldCheck(
    record: DispatchRecord,
    given: OkValuation | null,
    signal: AbortSignal | undefined,
    log: Logger
  ): Promise<{ kind: "ACT"; valuation: OkValuation; disarmHf: number } | { kind: "STOP"; result: DispatchResult }> {
    let valuation: Valuation;
    if (given) {
      valuation = given;
    } else {
      try {
        const valuer = { reader: this.d.reader, venues: this.d.venues ?? null };
        const head = await this.d.reader.head(signal);
        const ctx = await readTickContexts(valuer, signal);
        const av = await valueAccount(
          valuer,
          record.account,
          ctx,
          head.number,
          {
            nowS: head.timestamp,
            priceMaxAgeS: this.d.config.priceMaxAgeS,
            priceMaxAgeBySymbol: this.d.config.priceMaxAgeBySymbol,
            oracleDeviationBps: this.d.config.oracleDeviationBps,
            hfToleranceBps: this.d.config.hfToleranceBps,
          },
          signal
        );
        valuation = av.valuation;
      } catch (e) {
        return { kind: "STOP", result: { status: "REFUSED", reason: `world check failed (fail closed): ${errMsg(e)}` } };
      }
    }
    if (valuation.kind === "UNKNOWN") {
      return { kind: "STOP", result: { status: "REFUSED", reason: `account unvaluable (fail closed): ${valuation.reasons.join("; ")}` } };
    }
    if (valuation.kind === "NO_DEBT") {
      return { kind: "STOP", result: { status: "SUPERSEDED", reason: "no debt — nothing to protect" } };
    }
    // A fresh firing carries the disarm of the ladder the monitor read this tick. A RESUMED record is judged on the
    // ladder the router records now (RT-20261126-36: the owner may have re-recorded it since; RT-20261126-15: the store's
    // `disarmHf` is not taken on trust when the chain can say).
    const disarmHf = given ? this.disarmFor(record) : await this.disarmNow(record, signal, log);
    if (disarmHf === null) return { kind: "STOP", result: { status: "REFUSED", reason: `unknown rung ${record.rung}` } };
    if (valuation.hf >= disarmHf) {
      return { kind: "STOP", result: { status: "SUPERSEDED", reason: `HF ${valuation.hf.toFixed(4)} ≥ ${record.rung} disarm ${disarmHf}` } };
    }
    return { kind: "ACT", valuation, disarmHf };
  }

  /**
   * RT-20261126-36 / RT-20261126-15: the rung's disarm on the ladder the router records for the account NOW
   * (`entryHfWad`, the floor's ladder when it reads 0). When it cannot be read, the record's own level, as before.
   */
  private async disarmNow(record: DispatchRecord, signal: AbortSignal | undefined, log: Logger): Promise<number | null> {
    const recorded = this.disarmFor(record);
    let wad: bigint;
    try {
      wad = await this.call("entryHfWad", signal, () => this.d.client.readContract({ address: this.d.router, abi: strategyRouterAbi, functionName: "entryHfWad", args: [record.account] }));
    } catch (e) {
      log.warn("the router's entry HF is unreadable — a resumed record is judged against its own disarm level", { disarmHf: recorded, error: errMsg(e) });
      return recorded;
    }
    const entryHf = hfFromWad(wad);
    const now = ladderOf(entryHf > 0 ? entryHf : null, this.d.ladder).find((r) => r.id === record.rung)?.disarmHf;
    // RT-20261126-15 (triage bypass): an unknown rung gets no level — never the store's own `disarmHf`.
    if (now === undefined) return null;
    if (recorded !== null && now !== recorded) {
      log.warn("the account's ladder is not the one this record fired on — judged against the ladder the router records now", { rung: record.rung, recordDisarmHf: recorded, disarmHfNow: now, entryHfNow: entryHf });
    }
    return now;
  }

  /**
   * The disarm threshold the record was fired against. Since A4 (BUILD-PLAN-2026-09-12 D7) the
   * monitor writes it on the record — the account's ladder derives from its recorded entry HF, so
   * the rung id alone no longer names a threshold. A record from before that carries only the id
   * and is judged against the floor's ladder, the one every position ran on then.
   */
  private disarmFor(record: DispatchRecord): number | null {
    const floor = this.d.ladder.find((r) => r.id === record.rung)?.disarmHf;
    // RT-20261126-15 (triage bypass): a rung not on the ladder has no level, whatever the record says.
    if (floor === undefined) return null;
    if (typeof record.disarmHf === "number" && Number.isFinite(record.disarmHf)) return record.disarmHf;
    return floor;
  }
}

export type { KeeperCall };
