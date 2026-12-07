/**
 * Dispatch on HyperEVM — the third chain's twin of `dispatch/keeperDispatcher.ts` and `solana/dispatcher.ts`
 * (design §5, "dispatcher"). The keeper's whole on-chain surface is one `protect(rung, topUpE6, reduceSz)`
 * per rung, reached through the account's `execAsKeeper`, and this module:
 *   1. re-values the account NOW at the head (a resumed record never acts on the valuation that created it);
 *   2. reads BOTH grants as the venue will judge them — the account's `Permission` on (venue, protect) with
 *      `allowCallback`, and the venue's `PerpGrant` (keeper, expiry, epoch, rungs, budgets after the period
 *      roll) — and surfaces them to the store;
 *   3. sizes the action with `policy.ts`;
 *   4. SIMULATES `execAsKeeper([{venue, protect(...)}])` from the keeper address — a revert is read by name and
 *      classified: permanent when only the owner can clear it, superseding when the world moved, refused when
 *      a budget or the reserve binds, failed otherwise;
 *   5. persists the nonce AND the intent (what was asked, the size and reserve it was asked against) BEFORE
 *      broadcasting, sends, and returns SENT;
 *   6. `confirm` on a later tick: the receipt, then — because a CoreWriter action lands on HyperCore seconds
 *      after the receipt and cannot revert it — at least `actionDelayBlocks` more blocks, then a re-read of the
 *      position and the spot reserve judged against the intent. An IOC that did not fill is CONFIRMED with the
 *      shortfall said: it is a rung that re-arms and re-plans, not a failure (design §5), and the budget it
 *      charged is said too.
 * Without a keeper key the observe-only dispatcher delivers `notify` rungs and REFUSES every action by name.
 */
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, keccak256, type Account, type Chain, type PublicClient, type TransactionReceipt, type Transport, type WalletClient } from "viem";
import { PERP_RUNG_INDEX, perpLadderFor, type HfRungId } from "@zyo/shared";
import { hyperliquidPerpVenueAbi, oilskinAccountAbi } from "../abi/oilskin.js";
import type { Logger } from "../log.js";
import { eventNow, type Notifier } from "../notify/notifier.js";
import { AbortedError, withDeadline } from "../services/deadline.js";
import type { DispatchRecord } from "../store/keeperStore.js";
import type { Address, Hex } from "../types/evm.js";
import { MemoryPerpSendJournal, type PerpSendJournal, type PerpSendVersion } from "./sendJournal.js";
import { planPerpProtect, type PerpGrantBounds, type PerpProtectPlan, type PerpRungTarget } from "./policy.js";
import type { PerpsGrantReads, PerpsReader } from "./reader.js";
import { evaluatePerps, spotToE6, type PerpsValuation, type PerpsValuationParams } from "./valuation.js";

export type PerpsDispatchRecord = DispatchRecord<Address, Hex>;
export type PerpIntent = NonNullable<PerpsDispatchRecord["perp"]>;

export type PerpsDispatchResult =
  | { status: "NOTIFIED" }
  | { status: "LOGGED_ONLY"; reason: string }
  | { status: "SENT"; txHash: Hex; note?: string }
  | { status: "CONFIRMED"; txHash: Hex; note?: string }
  | { status: "REFUSED"; reason: string; permanent?: boolean }
  | { status: "SUPERSEDED"; reason: string }
  /**
   * `waiting`: only time clears it (a send of this record still settling, another protect for the account in
   * flight). Retried every tick and NOT counted as an attempt — the Base keeper's rule (types.ts `waiting`),
   * missing here until AUDIT-2026-11-22 fourth batch, PK-1, where counting it abandoned live records.
   */
  | { status: "FAILED"; error: string; permanent?: boolean; waiting?: boolean };

export interface PerpsGrantSnapshot {
  live: boolean;
  /** Why not, when not. */
  why?: string;
  expiry: number;
  allowedRungs: number;
  topUpLeft: bigint;
  reduceLeft: bigint;
  reduceAllowed: boolean;
  maxSlippageBps: number;
}

export interface PerpsDispatchIntent {
  record: PerpsDispatchRecord;
  /**
   * The caller stops waiting at this host time (ms). Work queued behind other sends that starts after it is
   * not broadcast: the caller has already given up on it, and a later attempt of the same record would
   * otherwise send beside it (RV-send-1).
   */
  sendByMs?: number;
  /** Persist the nonce and the intent BEFORE the broadcast (audit C-MED-1's rule). Rejecting fails closed. */
  persistBeforeSend?: (info: { nonce?: number; perp: PerpIntent; plan: PerpProtectPlan }) => Promise<void>;
  onGrantRead?: (g: PerpsGrantSnapshot) => void;
  /**
   * The last-resort rung (RT-20261128-1, rule 4): when another record's protect for this account is journaled and
   * unmined, this send REPLACES it at its nonce with fees bumped — exactly one of the two can mine — instead of
   * waiting behind it. The monitor sets it for the last resort only.
   */
  replaceInFlight?: boolean;
}

export interface PerpsDispatcher {
  /** Which process this is. The monitor re-arms a rung that an observe-only process refused, once a keeper runs (K-8). */
  readonly mode?: "keeper" | "observe-only";
  /** The account's grants as `protect` would judge them now — the keeper's standing check (K-7). Keeper mode only. */
  grantFor?(account: Address, head: { number: bigint; timestamp: bigint }, signal?: AbortSignal): Promise<PerpsGrantSnapshot>;
  dispatch(intent: PerpsDispatchIntent, signal?: AbortSignal): Promise<PerpsDispatchResult>;
  confirm(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<PerpsDispatchResult>;
  /**
   * Whether the send this record's `sentNonce` names has settled (mined and past the CoreWriter delay, or never
   * reached the node) — the replay guard's own judgement, with no send. The monitor's attempt cap asks it before
   * ABANDONING a record whose send may be out, so a record is never abandoned with its last protect unconfirmed and
   * dropped from the in-flight view while a more severe rung plans beside it (review of RT-20261127-10). Unreadable
   * counts as not settled (fail closed). A request under that nonce still on its way from this process is not
   * settled either, though the node may not show it yet (Next up 0). Optional: without it the cap abandons as before.
   */
  sendSettled?(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<boolean>;
  /** Startup, before the first tick: seed and flush a fresh send journal (keeper mode only; RT-20261128-1). */
  init?(signal?: AbortSignal, o?: { accounts?: number }): Promise<void>;
  /** A record held at the attempt cap: keep its send alive (re-broadcast, cancel on price evidence); never re-plans. */
  maintain?(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<void>;
}

/** ABI for the `execAsKeeper` simulation and send: the account's functions plus every error the venue can bubble. */
export const perpKeeperExecAbi = [...oilskinAccountAbi, ...hyperliquidPerpVenueAbi] as const;

/** Refusals only the OWNER can clear (a re-grant, a re-record, a new period): retrying them is noise. */
const PERMANENT_REFUSALS = new Set(["NotGranted", "NotActivePeripheral", "CallbackNotPermitted", "UnbudgetableSelector", "NotGrantedKeeper", "GrantExpired", "GrantEpochStale", "RungNotAllowed", "NoEntry", "NotKeeperPath", "ReduceNotAllowedAtRung"]);
/** The world moved between valuation and send: re-evaluate rather than retry the same plan. */
// `PositionIsolated` (Next up 56): the short turned isolated between the read and the send — the next valuation's P4
// names it; nothing the owner re-grants would clear it.
const SUPERSEDING = new Set(["RungNotCrossed", "NoPosition", "PositionIsolated"]);
/**
 * RT-20261128-1, v5.1 (founder, 2026-11-29): the keeper's nonces come from its own journal of signed sends
 * (`sendJournal.ts`), never from the node's pending count. A `latest` read more than MAX_LATEST_JUMP past the
 * journal's next nonce is not believed for an allocation, and no node answer moves the journal further than that in
 * one step. At most MAX_HOLE_FILL un-journaled holes are filled per attempt. A send is replaced at its own nonce only
 * on price evidence (under the base fee, or refused as underpriced), at BUMP_NUM / BUMP_DEN of the newest version
 * the node took (geth refuses a replacement under +10 %) or the node's own estimate, whichever is higher.
 */
export const MAX_LATEST_JUMP = 8;
export const MAX_HOLE_FILL = 8;
/** The most self-transfers the startup flush sends (a lying pending read must not make it send without bound). */
export const MAX_FLUSH = 128;
const BUMP_NUM = 1125n;
const BUMP_DEN = 1000n;

interface Fees {
  maxFee: bigint;
  tip: bigint;
}
const bumpOf = (v: PerpSendVersion): Fees => ({ maxFee: (BigInt(v.maxFee) * BUMP_NUM + BUMP_DEN - 1n) / BUMP_DEN, tip: (BigInt(v.tip) * BUMP_NUM + BUMP_DEN - 1n) / BUMP_DEN });
/** What `resolve` found under a record's persisted nonce. */
type Resolution = null | { error: string; waiting: boolean } | { pinTo: number; minFees: Fees; why: string } | { superseded: string };
/** Node answers that say the bytes are already there or the nonce is already spent: a re-broadcast's normal outcomes. */
const BENIGN_REBROADCAST = /already known|nonce too low|replacement transaction underpriced|known transaction/i;
/** A bound that binds this tick and may not next: the plan is re-sized on the next tick. */
const TRANSIENT_REFUSALS = new Set(["TopUpBudgetExceeded", "ReduceBudgetExceeded", "ReserveShort", "ReduceExceedsPosition", "NothingToDo", "OtherPositionsOpen", "OrderBelowMinimum"]);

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

/**
 * The node's own words, for matching: viem files a JSON-RPC -32000 under "Missing or invalid parameters" and keeps
 * the node's message ("nonce too low: next nonce N, tx nonce M") in `details`, so `shortMessage` alone hides it.
 */
function nodeMsg(e: unknown): string {
  if (e instanceof BaseError) return [e.shortMessage, e.details, ...(e.metaMessages ?? [])].filter(Boolean).join(" | ");
  return e instanceof Error ? e.message : String(e);
}

const fmtArgs = (args: readonly unknown[]): string => args.map((a) => (typeof a === "bigint" ? a.toString() : String(a))).join(", ");

/**
 * The two grants, judged as `execAsKeeper` → `protect` will judge them at chain time `nowS`: the account's
 * Permission (active, unexpired, with the callback right the venue needs to act back on the account) and the
 * venue's PerpGrant (this keeper, unexpired, the account's current epoch), with the budgets after the roll
 * `_rollPeriod` would apply. Exported for the tests.
 */
export function perpGrantBounds(reads: PerpsGrantReads, keeper: Address, nowS: bigint): PerpsGrantSnapshot {
  const { permission: p, grant: g } = reads;
  const now = Number(nowS);
  let why: string | undefined;
  if (!p.active) why = "no Permission on (venue, protect) for this keeper";
  else if (p.expiry <= now) why = `the Permission expired at ${p.expiry}`;
  else if (!p.allowCallback) why = "the Permission lacks allowCallback — the venue acts back on the account and protect would revert NotActivePeripheral (a mis-issued grant)";
  else if (g.keeper !== keeper.toLowerCase()) why = g.keeper === "0x0000000000000000000000000000000000000000" ? "no PerpGrant on the venue for this account" : `the PerpGrant names another keeper (${g.keeper})`;
  else if (g.expiry <= now) why = `the PerpGrant expired at ${g.expiry}`;
  else if (g.epoch !== reads.accountEpoch) why = `the PerpGrant is of epoch ${g.epoch}, the account is at ${reads.accountEpoch} (revokeAll)`;
  const rolled = now >= g.periodStart + g.period;
  const topUpSpent = rolled ? 0n : g.topUpSpent < g.topUpUsdcPerPeriod ? g.topUpSpent : g.topUpUsdcPerPeriod;
  const reduceSpent = rolled ? 0n : g.reduceSpent < g.reduceSzPerPeriod ? g.reduceSpent : g.reduceSzPerPeriod;
  return {
    live: why === undefined,
    why,
    expiry: Math.min(p.expiry, g.expiry),
    allowedRungs: g.allowedRungs,
    topUpLeft: g.topUpUsdcPerPeriod - topUpSpent,
    reduceLeft: g.reduceSzPerPeriod - reduceSpent,
    reduceAllowed: g.reduceSzPerPeriod > 0n,
    maxSlippageBps: g.maxSlippageBps,
  };
}

export interface KeeperPerpsDispatcherDeps {
  client: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  keeper: Address;
  venue: Address;
  reader: PerpsReader;
  valuationParams: PerpsValuationParams;
  deriskFractionBps: number;
  planMarginBps: number;
  /** Blocks after the receipt before a CoreWriter action is judged by a read (design §5). */
  actionDelayBlocks: number;
  deadlineMs: number;
  log: Logger;
  notifier?: Notifier;
  now?: () => Date;
  /** The journal of signed sends (RT-20261128-1). The keeper wires the store's; the default lives in this process only. */
  journal?: PerpSendJournal;
}

export class KeeperPerpsDispatcher implements PerpsDispatcher {
  readonly mode = "keeper" as const;
  private readonly now: () => Date;
  /**
   * Nonce allocation, the pre-send write and the broadcast run one at a time (PK-4): the monitor dispatches
   * several accounts concurrently, and two `pending` reads before either send returned the SAME nonce — the
   * second send was rejected or replaced the first. No local nonce floor beside it: if a node forgets a send it
   * accepted, a floor would leave a gap that blocks every later send, while a repeated nonce is only refused.
   */
  private sendQueue: Promise<unknown> = Promise.resolve();
  /**
   * Nonces whose broadcast request from THIS process has not settled (Next up 0, review of 31d5473). A send's
   * deadline rejects the wait, not the request: viem's http transport runs it on to its own timeout
   * (`rpcDeadlineMs`, one retry). While it runs, the node may not show the nonce yet (`pending == sent`), which the
   * replay guard reads as "never reached the node". While its nonce is here, `sendSettled` is false and the replay
   * guard waits; and a replay the guard let through is sent only under that same nonce (`pinTo`), never a new one.
   */
  private readonly broadcasting = new Map<number, number>();
  /** (account, grant expiry) pairs already told their zero slippage band — once each, never on the send path. */
  private readonly slippageTold = new Set<string>();
  private readonly journal: PerpSendJournal;
  /** The node's last answer to each journaled version's broadcast (in process; a restart re-learns it on re-broadcast). */
  private readonly verdict = new Map<string, "accepted" | "too-low" | "underpriced" | "funds" | "other">();
  /** Nonces whose journaled version this process saw mined, and where — the last resort's bounded wait (v5.1). */
  private readonly minedSeen = new Map<number, { block: bigint; v: PerpSendVersion }>();
  /** A record's nonce below the floor with none of its versions kept: the head when that was first seen. */
  private readonly floorSeenAt = new Map<number, bigint>();
  constructor(private readonly d: KeeperPerpsDispatcherDeps) {
    this.now = d.now ?? (() => new Date());
    this.journal = d.journal ?? new MemoryPerpSendJournal();
  }

  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const run = this.sendQueue.then(work, work);
    this.sendQueue = run.catch(() => undefined);
    return run;
  }

  /** Runs the broadcast and keeps its nonce in `broadcasting` until the REQUEST settles, not its deadline. */
  private tracked<T>(nonce: number, send: () => Promise<T>): Promise<T> {
    this.broadcasting.set(nonce, (this.broadcasting.get(nonce) ?? 0) + 1);
    const done = () => {
      const n = (this.broadcasting.get(nonce) ?? 1) - 1;
      if (n <= 0) this.broadcasting.delete(nonce);
      else this.broadcasting.set(nonce, n);
    };
    let p: Promise<T>;
    try {
      p = send();
    } catch (e) {
      done();
      throw e;
    }
    p.then(done, done);
    return p;
  }

  private hostNowS(): number {
    return Math.floor(this.now().getTime() / 1000);
  }

  async grantFor(account: Address, head: { number: bigint; timestamp: bigint }, signal?: AbortSignal): Promise<PerpsGrantSnapshot> {
    return perpGrantBounds(await this.d.reader.grants(account, this.d.keeper, head.number, signal), this.d.keeper, head.timestamp);
  }

  private call<T>(label: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    return withDeadline(label, this.d.deadlineMs, signal, work);
  }

  async dispatch(intent: PerpsDispatchIntent, signal?: AbortSignal): Promise<PerpsDispatchResult> {
    const { record } = intent;
    const log = this.d.log.child({ key: record.key, account: record.account });
    if (record.action === "notify") return this.notify(record, log);

    const account = record.account;
    const rungIx = PERP_RUNG_INDEX[record.rung as HfRungId];
    if (rungIx === undefined || rungIx === 0) return { status: "REFUSED", permanent: true, reason: `rung ${record.rung} is not one the venue acts on` };

    // 1. Re-value now, at the head — unless a send of this record may already be out (M-2).
    const head = await this.d.reader.head(signal);
    const res = await this.resolve(record, head.number, signal, log, true);
    if (res && "error" in res) return { status: "FAILED", error: res.error, waiting: res.waiting };
    if (res && "superseded" in res) return { status: "SUPERSEDED", reason: res.superseded };
    // This record's own send is stuck under its nonce: whatever goes out now REPLACES it there (one of the two mines).
    let pinTo = res?.pinTo;
    let minFees = res?.minFees;
    const ownPin = pinTo !== undefined;
    // RT-20261128-1, rule 4: the last resort never waits behind another rung's unresolved protect — it replaces that
    // send at its nonce, fees bumped, so exactly one of the two can mine.
    if (pinTo === undefined && intent.replaceInFlight) {
      const r = await this.inFlightOf(account, record.key, head.number, signal, log);
      if (r && "error" in r) return { status: "FAILED", error: r.error, waiting: r.waiting };
      if (r) {
        pinTo = r.pinTo;
        minFees = r.minFees;
        log.warn("the last resort replaces another rung's unmined protect at its nonce", { nonce: pinTo, why: r.why });
      }
    }
    // A record whose own send is stuck and that has nothing left to do cancels that send rather than ending while it can land.
    const ownStuckWait = async (why: string): Promise<PerpsDispatchResult> => {
      const c = await this.serialised(() => this.sendCanceller(pinTo!, minFees!, record, head.number, signal, log));
      return { status: "FAILED", waiting: true, error: `${why} — but this record's send under nonce ${pinTo} has not mined: ${c}` };
    };
    // An owner action (addMargin, reduce, withdrawToEvm) sent in the last `actionDelayBlocks` may not have landed on
    // HyperCore: the precompiles still show the position before it, and a plan sized against that closes more of
    // the short (or moves more reserve) than the owner left (K-3). The same delay `confirm` waits after a keeper send.
    let ownerAt: bigint;
    try {
      ownerAt = await this.d.reader.lastOwnerActionBlock(account, head.number, signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { status: "FAILED", error: `the venue's last owner action could not be read (fail closed): ${errMsg(e)}` };
    }
    if (ownerAt > 0n && head.number - ownerAt < BigInt(this.d.actionDelayBlocks)) {
      return { status: "FAILED", waiting: true, error: `the owner acted on this account at block ${ownerAt}; its CoreWriter action may not have landed (${this.d.actionDelayBlocks} block(s)) — waiting rather than planning against the position before it` };
    }
    const snap = await this.d.reader.snapshot(account, head, signal);
    const valuation: PerpsValuation = evaluatePerps(snap, this.d.valuationParams, this.hostNowS());
    // RT-20261203-3: NO_ZEC_POSITION is the same answer — no ZEC position left to protect (the account may carry
    // another perp, which is not this product).
    if (valuation.kind === "NO_POSITION" || valuation.kind === "NO_ZEC_POSITION") return ownPin ? ownStuckWait("no short left to protect") : { status: "SUPERSEDED", reason: "no short left to protect" };
    if (valuation.kind === "UNKNOWN") return { status: "FAILED", error: `valuation UNKNOWN before send: ${valuation.reasons.join("; ")}` };
    // The disarm level is the ACCOUNT's (the monitor derived its ladder from the recorded entry and wrote the
    // level on the record); the floor's ladder only for a record from before that.
    const disarmHfBps = record.disarmHf !== undefined ? Math.round(record.disarmHf * 10_000) : perpLadderFor(snap.params.minEntryDistanceBps)[rungIx]!.disarmHfBps;
    const rung: PerpRungTarget = { index: rungIx, disarmHfBps };
    if (valuation.hfBps >= disarmHfBps) {
      const reason = `HF ${(valuation.hfBps / 10_000).toFixed(4)} already at or above the disarm level ${(disarmHfBps / 10_000).toFixed(4)}`;
      return ownPin ? ownStuckWait(reason) : { status: "SUPERSEDED", reason };
    }
    if (!valuation.entry) return { status: "REFUSED", permanent: true, reason: "the venue holds no entry record for this account — protect reverts NoEntry; any owner action (addMargin, reduce, withdrawToEvm) re-records it" };

    // 2. Both grants, as the venue will judge them.
    let grants: PerpsGrantReads;
    try {
      grants = await this.d.reader.grants(account, this.d.keeper, head.number, signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { status: "FAILED", error: `grant read failed: ${errMsg(e)}` };
    }
    const bounds = perpGrantBounds(grants, this.d.keeper, head.timestamp);
    intent.onGrantRead?.(bounds);
    if (!bounds.live) return { status: "REFUSED", permanent: true, reason: bounds.why! };

    // 3. Size the action.
    const grant: PerpGrantBounds = { live: true, allowedRungs: bounds.allowedRungs, topUpLeft: bounds.topUpLeft, reduceLeft: bounds.reduceLeft, reduceAllowed: bounds.reduceAllowed, maxSlippageBps: bounds.maxSlippageBps };
    const plan = planPerpProtect({ valuation, rung, grant, deriskFractionBps: this.d.deriskFractionBps, marginBps: this.d.planMarginBps });
    if (plan.kind === "refused") return { status: "REFUSED", permanent: plan.permanent, reason: plan.reason };
    if (plan.reduceSz > 0n && bounds.maxSlippageBps === 0) {
      // The venue prices protect's buy at the mark with a zero band, then rounds its ceiling DOWN to the price
      // quantum: an IOC at or under the mark that a short's buy-back rarely fills. The top-up still acts, so the
      // plan goes out; the owner is told the reduce half needs a re-grant with a band (PK-11).
      const told = `${account}:${bounds.expiry}`;
      if (!this.slippageTold.has(told)) {
        this.slippageTold.add(told);
        const reason = "the PerpGrant's maxSlippageBps is 0: protect's reduce-only buy is priced at or under the mark and will rarely fill — re-grant with a slippage band";
        log.warn("grant cannot reduce", { reason });
        void this.d.notifier?.deliver(eventNow({ kind: "grant-misconfigured", severity: "warn", account, rung: record.rung, key: record.key, reasons: [reason], detail: { chain: "hyperevm" } }, this.now))?.catch(() => undefined);
      }
    }
    log.info("plan", { rung: plan.rung, topUpE6: plan.topUpE6.toString(), reduceSz: plan.reduceSz.toString(), size: valuation.size.toString(), distanceBps: valuation.distanceBps, expectedDistanceBps: plan.expectedDistanceBps, expectedHf: (plan.expectedHfBps / 10_000).toFixed(4), note: plan.note });

    // 4. Simulate from the keeper address; classify a revert by name.
    const calls = [{ target: this.d.venue, value: 0n, data: encodeFunctionData({ abi: hyperliquidPerpVenueAbi, functionName: "protect", args: [plan.rung, plan.topUpE6, plan.reduceSz] }), callback: false }] as const;
    try {
      await this.call("simulate execAsKeeper(protect)", signal, () =>
        this.d.client.simulateContract({ address: account, abi: perpKeeperExecAbi, functionName: "execAsKeeper", args: [[...calls]], account: this.d.keeper })
      );
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      const r = revertName(e);
      const detail = r ? `${r.name}(${fmtArgs(r.args)})` : errMsg(e);
      if (r && PERMANENT_REFUSALS.has(r.name)) return { status: "REFUSED", permanent: true, reason: `simulation refused: ${detail}` };
      if (r && SUPERSEDING.has(r.name)) return { status: "SUPERSEDED", reason: `simulation refused: ${detail}` };
      if (r && TRANSIENT_REFUSALS.has(r.name)) return { status: "REFUSED", permanent: false, reason: `simulation refused: ${detail}` };
      return { status: "FAILED", error: `simulation failed: ${detail}` };
    }

    // 5. Persist the nonce and the intent before the broadcast. The send is pinned to that nonce, so a send
    //    with no readable nonce is not made: an unpinned send is the one a replay cannot be told apart from.
    const perp: PerpIntent = { rung: plan.rung, topUpE6: plan.topUpE6.toString(), reduceSz: plan.reduceSz.toString(), sziBefore: valuation.szi.toString(), spotE6Before: valuation.spotE6.toString() };
    return this.serialised(async (): Promise<PerpsDispatchResult> => {
      if (intent.sendByMs !== undefined && this.now().getTime() > intent.sendByMs) {
        return { status: "FAILED", error: "the dispatch deadline passed while this send was queued behind others — not broadcast; the next attempt re-plans" };
      }
      let nonce: number;
      if (pinTo !== undefined) {
        nonce = pinTo;
      } else {
        try {
          const a = await this.allocate(head.number, signal, log);
          if (typeof a !== "number") return { status: "FAILED", waiting: true, error: a.wait };
          nonce = a;
        } catch (e) {
          if (e instanceof AbortedError) throw e;
          return { status: "FAILED", error: `refusing to send: the keeper's nonce could not be read (${errMsg(e)})` };
        }
      }
      let signed: { raw: Hex; hash: Hex; version: PerpSendVersion };
      try {
        signed = await this.sign(nonce, { to: account, data: encodeFunctionData({ abi: perpKeeperExecAbi, functionName: "execAsKeeper", args: [[...calls]] }) }, { kind: "protect", key: record.key, account, perp }, minFees, head.number, signal);
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { status: "FAILED", error: `refusing to send: the transaction could not be prepared or signed (${errMsg(e)})` };
      }
      if (intent.persistBeforeSend) {
        try {
          await intent.persistBeforeSend({ nonce, perp, plan });
        } catch (e) {
          return { status: "FAILED", error: `refusing to send: the pre-send store write failed (${errMsg(e)})` };
        }
      }
      // The journal entry is written AFTER the record's nonce and BEFORE the broadcast: a record with a nonce but no
      // journaled version under it never broadcast, and nothing is ever broadcast that the journal does not hold.
      try {
        await this.journal.add(signed.version, { exempt: intent.replaceInFlight === true });
      } catch (e) {
        return { status: "FAILED", error: `refusing to send: the send journal write failed (${errMsg(e)})` };
      }
      log.warn("sending execAsKeeper(protect)", { rung: plan.rung, topUpE6: plan.topUpE6.toString(), reduceSz: plan.reduceSz.toString(), nonce, replaces: pinTo !== undefined });
      try {
        await this.broadcastVersion(signed.version, signal);
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        const msg = nodeMsg(e);
        // Under a pin the nonce is already taken by a version the journal holds: which one mined is read from the receipts.
        if (pinTo !== undefined && BENIGN_REBROADCAST.test(msg)) return { status: "FAILED", waiting: true, error: `the replacement under nonce ${nonce} was not taken (${msg}) — the receipts tell which version mines` };
        if (pinTo === undefined && /nonce too low/i.test(msg)) {
          await this.corroboratedSkip(nonce, msg, signal, log);
          return { status: "FAILED", waiting: true, error: `the node refused nonce ${nonce} as spent (${msg}) — the journal's next nonce moved; the next attempt sends above it` };
        }
        return { status: "FAILED", error: `send failed: ${errMsg(e)}${msg.includes(errMsg(e)) ? "" : ` (${msg})`}` };
      }
      return { status: "SENT", txHash: signed.hash };
    });
  }

  /**
   * Whether the send this record's `sentNonce` names has settled — `resolve`'s own judgement, with nothing sent. The
   * monitor's attempt cap asks it before abandoning a record. Settled: nothing of this record's is unresolved (never
   * broadcast, or its version mined and is past the CoreWriter delay, or another version took the nonce).
   */
  async sendSettled(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<boolean> {
    if (record.sentNonce === undefined) return true;
    if (this.broadcasting.has(record.sentNonce)) return false;
    try {
      const head = await this.d.reader.head(signal);
      const r = await this.resolve(record, head.number, signal, this.d.log.child({ key: record.key, account: record.account }), false);
      return r === null || "superseded" in r;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return false;
    }
  }

  /**
   * A record held at the attempt cap still has its send kept alive (attacker #6 on v5): its journaled bytes are
   * re-broadcast, holes below it filled, and on price evidence a canceller replaces it at its nonce — so another
   * account's protect never queues for ever behind it. The cap stops re-planning, not unsticking. Never re-plans.
   */
  async maintain(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<void> {
    if (record.sentNonce === undefined) return;
    const log = this.d.log.child({ key: record.key, account: record.account });
    const head = await this.d.reader.head(signal);
    const r = await this.resolve(record, head.number, signal, log, true);
    if (!r || !("pinTo" in r)) return;
    // never cancel another record's replacement at the shared nonce (the last resort's): only this record's own send
    const newest = (this.journal.state()?.sends ?? []).filter((v) => v.nonce === r.pinTo).at(-1);
    if (newest && newest.key !== record.key) return;
    await this.serialised(() => this.sendCanceller(r.pinTo, r.minFees, record, head.number, signal, log));
  }

  /** The receipt of `hash`, or null when the node has none (yet). Any other failure throws. */
  private receipt(hash: Hex, signal: AbortSignal | undefined): Promise<TransactionReceipt | null> {
    return this.call("getTransactionReceipt", signal, () =>
      this.d.client.getTransactionReceipt({ hash }).catch((e: unknown) => {
        if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
        throw e;
      })
    );
  }

  /**
   * Which journaled version under `nonce` mined, if one did — every version is asked (a replacement may have won).
   * A receipt read is the ONLY thing that raises the journal's floor (EVM nonces mine in order).
   */
  private async minedAt(nonce: number, signal: AbortSignal | undefined): Promise<{ v: PerpSendVersion; r: TransactionReceipt } | null> {
    const versions = (this.journal.state()?.sends ?? []).filter((x) => x.nonce === nonce);
    for (const v of versions) {
      const r = await this.receipt(v.hash, signal);
      if (r) {
        this.minedSeen.set(nonce, { block: r.blockNumber, v });
        await this.journal.raiseFloor(nonce + 1);
        return { v, r };
      }
    }
    return null;
  }

  private latestNonce(signal: AbortSignal | undefined): Promise<number> {
    return this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
  }

  /** Whether the keeper's nonce count at block `head − actionDelayBlocks` is past `n`: consumed at least that long ago. */
  private async consumedLongAgo(n: number, headNumber: bigint, signal: AbortSignal | undefined): Promise<boolean> {
    const at = headNumber - BigInt(this.d.actionDelayBlocks);
    if (at < 0n) return false;
    try {
      const then = await this.call("getTransactionCount(at block)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockNumber: at }));
      return then > n;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return false;
    }
  }

  private async baseFee(signal: AbortSignal | undefined): Promise<bigint | null> {
    try {
      const b = await this.call("getBlock(latest)", signal, () => this.d.client.getBlock({ blockTag: "latest" }));
      return b.baseFeePerGas ?? null;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return null;
    }
  }

  /**
   * The fees a replacement under a nonce must at least pay: 112.5 % of the newest version the node did not refuse for
   * funds or as underpriced (attacker #2 on v5: a refused, unaffordable version is never the base — bumping from it
   * wedges the nonce). `sign` then takes the larger of this and the node's own estimate, per field.
   */
  private feesOver(versions: PerpSendVersion[]): Fees | undefined {
    const base = [...versions].reverse().find((v) => {
      const s = this.verdict.get(v.hash);
      return s !== "funds" && s !== "underpriced";
    });
    return base ? bumpOf(base) : undefined;
  }

  /** Price evidence that the newest version under a nonce will not mine as it stands: under the base fee, or refused as underpriced. */
  private underpriced(newest: PerpSendVersion, base: bigint | null): boolean {
    if (this.verdict.get(newest.hash) === "too-low") return false;
    return (base !== null && BigInt(newest.maxFee) < base) || this.verdict.get(newest.hash) === "underpriced";
  }

  /**
   * RT-20261128-1, v5.1 (founder-approved 2026-11-29). What is under this record's persisted nonce, told by the
   * keeper's own journal and receipts it can read — never by one read of the node's counts:
   *   - no version of THIS record is journaled there: it never broadcast — plan fresh; unless the nonce is below the
   *     floor (mined for certain, its versions pruned): then wait actionDelayBlocks from the first time that is seen;
   *   - a journaled version there has a receipt: this record's protect — re-plan once the CoreWriter delay from ITS
   *     block has passed; a canceller or filler, or another account's send — plan fresh; another record's protect of
   *     this account (the last resort replaced it) — superseded;
   *   - no receipt, and the newest version is priced out (under the base fee, or refused underpriced): replace it at
   *     the same nonce (`pinTo`) — at most one of the two mines;
   *   - no receipt and latest > sent: the journaled bytes are re-broadcast for the node's verdict, and the nonce is left
   *     only once the count at head − actionDelayBlocks also passes it (by then any action of ours has landed);
   *   - no receipt otherwise: re-broadcast the journaled bytes and fill un-journaled holes below it (with `act`); wait.
   * The node's pending count is never read.
   */
  private async resolve(record: PerpsDispatchRecord, headNumber: bigint, signal: AbortSignal | undefined, log: Logger, act: boolean): Promise<Resolution> {
    const sent = record.sentNonce;
    if (sent === undefined) return null;
    if (this.broadcasting.has(sent)) {
      return { error: `the broadcast under the persisted nonce ${sent} is still on its way from this keeper — waiting for it rather than sending a second`, waiting: true };
    }
    const st = this.journal.state();
    const all = (st?.sends ?? []).filter((x) => x.nonce === sent);
    const mine = all.filter((x) => x.key === record.key);
    if (mine.length === 0) {
      if (st && sent < st.floor) {
        const first = this.floorSeenAt.get(sent) ?? headNumber;
        this.floorSeenAt.set(sent, first);
        if (headNumber < first + BigInt(this.d.actionDelayBlocks)) {
          return { error: `nonce ${sent} is below the journal's floor (mined) and no version of this record is kept under it — waiting ${this.d.actionDelayBlocks} block(s) before planning, so any action of its has landed`, waiting: true };
        }
        return null;
      }
      log.warn("no version of this record is journaled under its persisted nonce — it never broadcast; planning afresh", { sentNonce: sent });
      return null;
    }
    let mined: Awaited<ReturnType<KeeperPerpsDispatcher["minedAt"]>>;
    try {
      mined = await this.minedAt(sent, signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { error: `a send may be out under nonce ${sent} and its receipts cannot be read (fail closed): ${errMsg(e)}`, waiting: false };
    }
    if (mined) {
      const { v, r } = mined;
      if (v.kind === "protect" && v.key === record.key) {
        const due = r.blockNumber + BigInt(this.d.actionDelayBlocks);
        if (headNumber < due) return { error: `a transaction under the persisted nonce ${sent} was mined within the last ${this.d.actionDelayBlocks} block(s) — its CoreWriter action may not have landed yet; waiting rather than sending a second`, waiting: true };
        log.warn("this record's send under its persisted nonce mined and settled — the next plan is sized by the world it re-reads", { sentNonce: sent, block: r.blockNumber.toString() });
        return null;
      }
      if (v.kind === "protect" && v.account?.toLowerCase() === record.account.toLowerCase()) {
        return { superseded: `nonce ${sent} was taken by ${v.key ?? "another record"}'s protect for this account, which replaced this record's send` };
      }
      return null;
    }
    let latest: number;
    try {
      latest = await this.latestNonce(signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { error: `a send may be out under nonce ${sent} and its fate cannot be read (fail closed): ${errMsg(e)}`, waiting: false };
    }
    const newest = all[all.length - 1]!;
    if (act) await this.advanceFloor(signal);
    if (act) await this.checkFloor(latest, headNumber, signal, log);
    if (act) await this.serialised(() => this.unstick(Math.min(latest, sent), sent, headNumber, signal, log));
    const base = await this.baseFee(signal);
    if (this.underpriced(newest, base)) {
      const why = this.verdict.get(newest.hash) === "underpriced" ? "the node refused its newest version as underpriced" : `its maxFee ${newest.maxFee} is under the base fee ${base}`;
      return { pinTo: sent, minFees: this.feesOver(all) ?? { maxFee: 0n, tip: 0n }, why };
    }
    // the newest bytes cost more than the keeper holds (V51-5): re-sign at the node's estimate — never above an affordable
    // version still pooled there (if one is, the node refuses this as underpriced and the next attempt bumps from it)
    if (this.verdict.get(newest.hash) === "funds" && latest <= sent) {
      return { pinTo: sent, minFees: { maxFee: 0n, tip: 0n }, why: "the node refused its newest version for funds" };
    }
    if (latest > sent) {
      // both: the node refused the keeper's own bytes as spent, AND its count actionDelayBlocks back passes the nonce
      if (this.verdict.get(newest.hash) === "too-low" && (await this.consumedLongAgo(sent, headNumber, signal))) {
        log.warn("the persisted nonce is spent and was spent at least the CoreWriter delay ago — planning from the world, which includes any action that landed", { sentNonce: sent, latest });
        // left on evidence: its bytes are never re-broadcast again (v5.1 review F6)
        if (act) await this.journal.dropBytes(sent);
        return null;
      }
      return { error: `the node says nonce ${sent} is spent (latest ${latest}) but no version the keeper signed under it has a receipt it can read — not read as consumed until the node refuses the keeper's own bytes as spent and its count ${this.d.actionDelayBlocks} block(s) back passes it; waiting (fail closed)`, waiting: true };
    }
    return { error: `this record's send under nonce ${sent} is unmined (latest ${latest}); the keeper's journaled sends up to it were re-broadcast — waiting`, waiting: true };
  }

  /**
   * The last resort's replacement target (rule 4): the lowest nonce at or above the floor where another record's protect
   * for this account is journaled and has no receipt. It is never skipped on one high latest read (attacker #4 / H2):
   * the last resort replaces it there — if the nonce really is spent, the replacement is refused "nonce too low",
   * harmless — and moves past it only once the count at head − actionDelayBlocks passes it. A protect of this account
   * mined within the CoreWriter delay is waited out (bounded). Nonces below the floor are mined: not scanned (#7).
   */
  private async inFlightOf(account: Address, key: string, headNumber: bigint, signal: AbortSignal | undefined, log: Logger): Promise<{ pinTo: number; minFees: Fees; why: string } | { error: string; waiting: boolean } | null> {
    const st = this.journal.state();
    if (!st) return null;
    const ours = (v: PerpSendVersion) => v.kind === "protect" && v.account?.toLowerCase() === account.toLowerCase() && v.key !== key;
    for (const [n, m] of this.minedSeen) {
      if (ours(m.v) && headNumber < m.block + BigInt(this.d.actionDelayBlocks)) {
        return { error: `another rung's protect under nonce ${n} mined at block ${m.block}; its CoreWriter action may not have landed — the last resort waits ${this.d.actionDelayBlocks} block(s) from it`, waiting: true };
      }
    }
    const nonces = [...new Set(st.sends.filter((v) => ours(v) && v.nonce >= st.floor).map((v) => v.nonce))].sort((a, b) => a - b);
    if (nonces.length === 0) return null;
    let latest: number;
    try {
      latest = await this.latestNonce(signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { error: `the keeper's nonce could not be read before the last resort's send (${errMsg(e)})`, waiting: false };
    }
    await this.advanceFloor(signal);
    await this.checkFloor(latest, headNumber, signal, log);
    for (const n of nonces) {
      if (this.broadcasting.has(n)) return { error: `another rung's broadcast under nonce ${n} is still on its way from this keeper — the last resort replaces it once it is out`, waiting: true };
      let mined;
      try {
        mined = await this.minedAt(n, signal);
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { error: `another rung's send under nonce ${n} cannot be judged (fail closed): ${errMsg(e)}`, waiting: false };
      }
      if (mined) {
        if (mined.v.kind === "protect" && headNumber < mined.r.blockNumber + BigInt(this.d.actionDelayBlocks)) {
          return { error: `another rung's protect under nonce ${n} mined at block ${mined.r.blockNumber}; its CoreWriter action may not have landed — the last resort waits ${this.d.actionDelayBlocks} block(s) from it`, waiting: true };
        }
        continue;
      }
      const at = st.sends.filter((v) => v.nonce === n);
      const newest = at[at.length - 1]!;
      if (latest > n) {
        if (this.verdict.get(newest.hash) === "too-low" && (await this.consumedLongAgo(n, headNumber, signal))) {
          await this.journal.dropBytes(n);
          continue;
        }
        if (this.verdict.get(newest.hash) === "too-low") {
          return { error: `the node refused the keeper's own bytes under nonce ${n} as spent; the last resort waits until the count ${this.d.actionDelayBlocks} block(s) back confirms it`, waiting: true };
        }
      }
      await this.serialised(() => this.unstick(Math.min(latest, n), n, headNumber, signal, log));
      return { pinTo: n, minFees: this.feesOver(at) ?? { maxFee: 0n, tip: 0n }, why: `${newest.key ?? "a protect"} is unmined under nonce ${n}` };
    }
    return null;
  }

  /**
   * The next nonce: the journal's, unless the node's latest is ahead of it by at most MAX_LATEST_JUMP (a read further
   * ahead is not believed — it would open a gap every later send queues behind). While the startup flush (`init`) has
   * not mined and settled, no nonce is given. Never the node's pending count.
   */
  private async allocate(headNumber: bigint, signal: AbortSignal | undefined, log: Logger): Promise<number | { wait: string }> {
    const gate = await this.flushGateOpen(headNumber, signal, log);
    if (gate) return { wait: gate };
    const latest = await this.latestNonce(signal);
    let st = this.journal.state();
    if (!st) {
      const seed = await this.boundedSeed(headNumber, latest, signal);
      if (seed === null) return { wait: "the send journal is empty and the node's count at the head could not be read — not seeding it from one latest read" };
      await this.journal.seed(seed);
      return seed;
    }
    await this.advanceFloor(signal);
    await this.checkFloor(latest, headNumber, signal, log);
    st = this.journal.state()!;
    const next = Math.max(st.next, st.floor);
    if (latest <= next) return next;
    if (latest - next > MAX_LATEST_JUMP) {
      log.warn("the node's latest nonce is far past the keeper's journal — not believed for this allocation", { latest, journalNext: next, bound: MAX_LATEST_JUMP });
      return next;
    }
    return latest;
  }

  /**
   * The startup flush's gate (persisted in the journal, so a restart keeps it — v5.1 review F4). Every flush nonce is
   * worked in ONE pass (review: one per attempt took 130 attempts for 128 fillers): a nonce with no filler gets one
   * (F5), a filler a fee rise priced out is replaced at its nonce, the newest is re-broadcast. A nonce settles on a
   * receipt for a filler, or on the node refusing the filler's own bytes as spent — never on a latest read (nor on an
   * at-block count, which a lagging backend holds back as it does latest). Then actionDelayBlocks more. Returns why it is shut, or null.
   */
  private async flushGateOpen(headNumber: bigint, signal: AbortSignal | undefined, log: Logger): Promise<string | null> {
    const flush = this.journal.state()?.flush;
    if (!flush) return null;
    if (flush.doneAt === undefined) {
      const base = await this.baseFee(signal);
      const floorFee = base !== null ? (base * 11n + 9n) / 10n + 1n : 0n;
      const open: number[] = [];
      for (const n of flush.nonces) {
        const at = (this.journal.state()?.sends ?? []).filter((v) => v.nonce === n);
        let f = at.filter((v) => v.raw !== "0x").at(-1);
        if (at.length && (await this.minedAt(n, signal))) continue;
        const newest = at.at(-1);
        // the node refusing the keeper's own flush bytes as spent settles the nonce: a lagging backend's at-block count
        // must not hold the gate shut (review F8 traded for that; RISKS: a node lying "nonce too low" on the flush)
        if (newest && this.verdict.get(newest.hash) === "too-low") continue;
        if (!f || this.underpriced(f, base)) {
          const over = this.feesOver(at);
          const min = { maxFee: over && over.maxFee > floorFee ? over.maxFee : floorFee, tip: over && over.tip > floorFee ? over.tip : floorFee };
          try {
            const g = await this.sign(n, { to: this.d.keeper }, { kind: "filler" }, min, headNumber, signal);
            await this.journal.add(g.version);
            f = g.version;
          } catch (e) {
            if (e instanceof AbortedError) throw e;
            log.warn("a startup flush send could not be signed or journaled — the next attempt tries again", { nonce: n, error: errMsg(e) });
          }
        }
        if (f) await this.broadcastVersion(f, signal).catch((e: unknown) => { if (e instanceof AbortedError) throw e; });
        open.push(n);
      }
      if (open.length) return `the startup flush has not settled at nonce(s) ${open.slice(0, 8).join(", ")}${open.length > 8 ? " …" : ""} — no protect beside a send a previous process may have left`;
      await this.journal.setFlush({ nonces: flush.nonces, doneAt: headNumber.toString() });
      return `the startup flush settled at block ${headNumber}; waiting ${this.d.actionDelayBlocks} block(s) for any action it displaced to land`;
    }
    if (headNumber < BigInt(flush.doneAt) + BigInt(this.d.actionDelayBlocks)) return `the startup flush settled at block ${flush.doneAt}; waiting ${this.d.actionDelayBlocks} block(s) for any action it displaced to land`;
    const st = this.journal.state();
    const spent = flush.nonces.filter((n) => st?.sends.some((v) => v.nonce === n && this.verdict.get(v.hash) === "too-low"));
    if (spent.length) await this.journal.advanceNext(Math.max(...spent) + 1);
    await this.journal.setFlush(null);
    return null;
  }

  /**
   * The seed for an empty journal: the node's latest nonce, but never more than MAX_LATEST_JUMP past its count AT the
   * head; null (fail closed) when that count cannot be read (v5.1 review F1: one high latest with a failed at-head read
   * seeded the journal a million nonces ahead of the chain).
   */
  private async boundedSeed(headNumber: bigint, latest: number, signal: AbortSignal | undefined): Promise<number | null> {
    try {
      const atHead = await this.call("getTransactionCount(at head)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockNumber: headNumber }));
      return Math.min(latest, atHead + MAX_LATEST_JUMP);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return null;
    }
  }

  /**
   * The floor follows the keeper's own receipts upward from where it is (fillers included), so the cap counts only what
   * is really unjudged (v5.1 review F1: filler receipts were never read and 512 live versions stopped the journal).
   */
  private async advanceFloor(signal: AbortSignal | undefined): Promise<void> {
    for (let i = 0; i < 32; i++) {
      const st = this.journal.state();
      if (!st) return;
      // the lowest nonce the keeper journaled at or above the floor: a receipt there proves every nonce below it mined
      const n = st.sends.filter((v) => v.nonce >= st.floor).reduce((m, v) => Math.min(m, v.nonce), Number.POSITIVE_INFINITY);
      if (!Number.isFinite(n)) return;
      let mined;
      try {
        mined = await this.minedAt(n, signal);
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return;
      }
      if (!mined) return;
    }
  }

  /**
   * A floor the chain does not reach is unproven (v5.1 review F2: one fabricated receipt raised it past a nonce the
   * node never mined, and nothing below it was ever re-sent or filled again). When latest is below the floor and the
   * node's count actionDelayBlocks back is too, the floor comes down to that count; what lies between is then the
   * keeper's own journaled bytes or holes, re-sent or filled as anywhere else.
   */
  private async checkFloor(latest: number, headNumber: bigint, signal: AbortSignal | undefined, log: Logger): Promise<void> {
    const st = this.journal.state();
    if (!st || latest >= st.floor) return;
    const at = headNumber - BigInt(this.d.actionDelayBlocks);
    if (at < 0n) return;
    let then: number;
    try {
      then = await this.call("getTransactionCount(at block)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockNumber: at }));
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return;
    }
    if (then < st.floor && latest < st.floor) {
      log.warn("the journal's floor is past what the chain shows, now and the CoreWriter delay ago — lowering it to the chain's count", { floor: st.floor, latest, then });
      await this.journal.lowerFloor(Math.max(then, latest));
    }
  }

  /**
   * "nonce too low" on a fresh nonce. The node that would mine it says the nonce is spent; neither its "next nonce N"
   * nor a latest read is believed further than MAX_LATEST_JUMP past this nonce, and only `next` moves (never the floor),
   * so a lie leaves fillable holes, not a wall (review C1). A real gap is walked in steps of that size.
   */
  private async corroboratedSkip(nonce: number, refusal: string, signal: AbortSignal | undefined, log: Logger): Promise<void> {
    let to = Number(/next nonce (\d+)/i.exec(refusal)?.[1] ?? 0);
    try {
      const latest = await this.latestNonce(signal);
      if (latest > to) to = latest;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
    }
    to = Math.min(to, nonce + MAX_LATEST_JUMP);
    if (to > nonce) {
      log.warn("the node refused a fresh nonce as too low — the journal's next nonce moves, at most MAX_LATEST_JUMP", { nonce, to });
      await this.journal.advanceNext(to);
    }
  }

  /**
   * At startup, before the first tick, on an EMPTY journal (a first run, or a lost store): seed it from the node's
   * latest nonce (bounded by the count at the head, so one high latest read cannot set it far ahead), then — when the
   * node holds sends above that nonce — FLUSH: zero-value self-transfers from there (MAX_LATEST_JUMP plus the accounts
   * the store knows, or as many as the node holds),
   * with tip and maxFee each at least 110 % of the base fee (maxFee may be higher: the node's own estimate). A stale send a previous process left that cannot mine (maxFee
   * under the base fee, hence tip too) is replaced; one that can mine refuses the replacement and mines. No protect is
   * allocated until the flush has mined and actionDelayBlocks has passed (review M2).
   */
  async init(signal?: AbortSignal, o: { accounts?: number } = {}): Promise<void> {
    if (this.journal.state()) return; // a persisted flush (`flush`) keeps its gate across a restart
    const log = this.d.log.child({ svc: "perps-journal" });
    const head = await this.d.reader.head(signal);
    const latest = await this.latestNonce(signal);
    const seed = await this.boundedSeed(head.number, latest, signal);
    if (seed === null) {
      log.warn("the node's count at the head could not be read at startup — the journal is seeded at the first allocation instead");
      return;
    }
    // One read decides whether there is anything to flush: sends pooled above the latest nonce (a previous process's,
    // the lost-store case) — or the read fails. A wrong answer either way costs a needless flush, or leaves the lost-store
    // residual for a node that both hides its pool and lies about it.
    let pending: number | null = null;
    try {
      pending = await this.call("getTransactionCount(pending), startup only", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
    } catch (e) {
      if (e instanceof AbortedError) throw e;
    }
    await this.journal.seed(seed);
    if (pending !== null && pending <= seed) return;
    const count = Math.min(Math.max(MAX_LATEST_JUMP + Math.max(0, o.accounts ?? 0), (pending ?? 0) - seed), MAX_FLUSH);
    const nonces = Array.from({ length: count }, (_, i) => seed + i);
    // the gate is persisted BEFORE any flush send, so a restart mid-flush keeps it shut (F4)
    await this.journal.setFlush({ nonces });
    log.warn("a fresh send journal: flushing the nonces a previous process may have left", { from: seed, count });
    await this.serialised(async () => {
      await this.flushGateOpen(head.number, signal, log);
    });
  }

  /** Prepare and sign (nothing is broadcast): fees at least `minFees` on both fields. */
  private async sign(
    nonce: number,
    tx: { to: Address; data?: Hex },
    meta: { kind: PerpSendVersion["kind"]; key?: string; account?: Address; perp?: PerpSendVersion["perp"] },
    minFees: Fees | undefined,
    headNumber: bigint,
    signal: AbortSignal | undefined
  ): Promise<{ raw: Hex; hash: Hex; version: PerpSendVersion }> {
    const w = this.d.wallet;
    const prepared = await this.call("prepareTransactionRequest", signal, () => w.prepareTransactionRequest({ account: w.account, chain: w.chain, to: tx.to, data: tx.data, value: 0n, nonce, type: "eip1559" }));
    let maxFee = (prepared as { maxFeePerGas?: bigint }).maxFeePerGas ?? 0n;
    let tip = (prepared as { maxPriorityFeePerGas?: bigint }).maxPriorityFeePerGas ?? 0n;
    if (minFees) {
      if (minFees.tip > tip) tip = minFees.tip;
      if (minFees.maxFee > maxFee) maxFee = minFees.maxFee;
    }
    if (tip > maxFee) maxFee = tip;
    const raw = (await w.signTransaction({ ...(prepared as object), maxFeePerGas: maxFee, maxPriorityFeePerGas: tip } as never)) as Hex;
    const hash = keccak256(raw);
    return { raw, hash, version: { nonce, hash, raw, maxFee: maxFee.toString(), tip: tip.toString(), kind: meta.kind, key: meta.key, account: meta.account, atBlock: headNumber.toString(), perp: meta.perp } };
  }

  private broadcast(nonce: number, raw: Hex, signal: AbortSignal | undefined): Promise<Hex> {
    return this.call("sendRawTransaction", signal, () => this.tracked(nonce, () => this.d.wallet.sendRawTransaction({ serializedTransaction: raw })));
  }

  /** Broadcast a journaled version and keep the node's verdict on it (in process; a restart re-learns it on re-broadcast). */
  private async broadcastVersion(v: PerpSendVersion, signal: AbortSignal | undefined): Promise<void> {
    try {
      await this.broadcast(v.nonce, v.raw, signal);
      this.verdict.set(v.hash, "accepted");
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      const m = nodeMsg(e);
      this.verdict.set(
        v.hash,
        /already known|known transaction/i.test(m) ? "accepted" : /nonce too low/i.test(m) ? "too-low" : /underpriced/i.test(m) ? "underpriced" : /insufficient funds/i.test(m) ? "funds" : "other"
      );
      throw e;
    }
  }

  /**
   * From `from` up to `upto`: re-broadcast the newest journaled version at each nonce (the same bytes — at most one
   * lands) and fill a nonce with no journaled version at all with a zero-value self-transfer (a hole: every protect is
   * journaled before it is sent, so none can be there). Below the journal's floor nothing is touched. Errors are kept
   * as the node's verdict and left to the next attempt.
   */
  private async unstick(from: number, upto: number, headNumber: bigint, signal: AbortSignal | undefined, log: Logger): Promise<void> {
    const st = this.journal.state();
    if (!st) return;
    let holes = 0;
    for (let n = Math.max(from, st.floor); n <= upto; n++) {
      let newest = st.sends.filter((v) => v.nonce === n && v.raw !== "0x").at(-1);
      if (newest && newest.kind === "filler" && !newest.key) {
        // a hole filler a fee rise priced out is replaced at its nonce like any send (V51-1): nothing above it can mine
        const base = await this.baseFee(signal);
        if (this.underpriced(newest, base)) {
          const floorFee = base !== null ? (base * 11n + 9n) / 10n + 1n : 0n;
          const over = this.feesOver(st.sends.filter((v) => v.nonce === n));
          const min = { maxFee: over && over.maxFee > floorFee ? over.maxFee : floorFee, tip: over && over.tip > floorFee ? over.tip : floorFee };
          try {
            const g = await this.sign(n, { to: this.d.keeper }, { kind: "filler" }, min, headNumber, signal);
            await this.journal.add(g.version);
            newest = g.version;
          } catch (e) {
            if (e instanceof AbortedError) throw e;
            log.warn("re-pricing a hole filler failed — the next attempt tries again", { nonce: n, error: errMsg(e) });
          }
        }
      }
      if (newest) {
        try {
          await this.broadcastVersion(newest, signal);
        } catch (e) {
          if (e instanceof AbortedError) throw e;
          if (!BENIGN_REBROADCAST.test(nodeMsg(e))) log.warn("re-broadcast of a journaled send failed", { nonce: n, error: nodeMsg(e) });
        }
        continue;
      }
      if (st.sends.some((v) => v.nonce === n)) continue; // journaled, bytes dropped (superseded): nothing to send
      if (n >= upto) continue;
      if (holes++ >= MAX_HOLE_FILL) {
        log.warn("more un-journaled holes below a send than one attempt fills — the rest on the next attempt", { from: n, upto, bound: MAX_HOLE_FILL });
        return;
      }
      try {
        const f = await this.sign(n, { to: this.d.keeper }, { kind: "filler" }, undefined, headNumber, signal);
        await this.journal.add(f.version);
        await this.broadcastVersion(f.version, signal);
        log.warn("filled an un-journaled hole below a send", { nonce: n });
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        log.warn("filling a hole failed — the next attempt tries again", { nonce: n, error: nodeMsg(e) });
        return;
      }
    }
  }

  /** Replace this record's own stuck send at `nonce` with a zero-value self-transfer, fees bumped. Returns what happened. */
  private async sendCanceller(nonce: number, minFees: Fees, record: PerpsDispatchRecord, headNumber: bigint, signal: AbortSignal | undefined, log: Logger): Promise<string> {
    try {
      const c = await this.sign(nonce, { to: this.d.keeper }, { kind: "canceller", key: record.key, account: record.account }, minFees, headNumber, signal);
      await this.journal.add(c.version);
      await this.broadcastVersion(c.version, signal);
      log.warn("cancelled this record's stuck send at its nonce", { nonce });
      return `a canceller went out under it (${c.hash})`;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return `the canceller was not taken (${errMsg(e)}); the receipts tell which version mines`;
    }
  }

  /**
   * The receipt, then the CoreWriter delay, then the judgement: the position moved by `reduceSz` and the spot
   * reserve by `topUpE6`, or it did not, and the record says which (design §5). A record without an intent
   * (written before this build) is confirmed on the receipt alone, and says so.
   */
  async confirm(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<PerpsDispatchResult> {
    if (!record.txHash) return { status: "FAILED", error: "confirm called without txHash" };
    const log = this.d.log.child({ key: record.key, account: record.account });
    let txHash: Hex = record.txHash;
    let perp = record.perp;
    let receipt: TransactionReceipt | null;
    try {
      receipt = await this.receipt(txHash, signal);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { status: "FAILED", error: `receipt read failed: ${errMsg(e)}` };
    }
    // A receipt read raises the journal's floor (attacker #1 on v5: on the normal path nothing else did, so ordinary
    // use filled the journal's cap and every send was refused).
    if (receipt && record.sentNonce !== undefined) {
      // and where it mined: the last resort waits out this protect's CoreWriter delay (V51-3)
      const v = this.journal.state()?.sends.find((x) => x.hash.toLowerCase() === txHash.toLowerCase());
      if (v) this.minedSeen.set(record.sentNonce, { block: receipt.blockNumber, v });
      await this.journal.raiseFloor(record.sentNonce + 1);
    }
    if (!receipt && record.sentNonce !== undefined) {
      // RT-20261128-1, fifth design: no receipt for the hash on the record. Which journaled version under its nonce
      // mined (a replacement of this record, the last resort's, a canceller) is read from their receipts; with none,
      // the journaled bytes are re-broadcast and a stuck send is handed to `dispatch` to replace at the same nonce.
      const sent = record.sentNonce;
      let mined;
      try {
        mined = await this.minedAt(sent, signal);
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { status: "FAILED", waiting: true, error: `the receipts under nonce ${sent} could not be read: ${errMsg(e)}` };
      }
      if (mined) {
        const { v, r } = mined;
        if (v.kind === "protect" && v.key === record.key) {
          receipt = r;
          txHash = v.hash;
          perp = v.perp ?? perp;
        } else if (v.kind === "protect" && v.account?.toLowerCase() === record.account.toLowerCase()) {
          return { status: "SUPERSEDED", reason: `nonce ${sent} was taken by ${v.key ?? "another record"}'s protect for this account, which replaced this record's send` };
        } else {
          return { status: "FAILED", waiting: true, error: `nonce ${sent} was taken by the keeper's ${v.kind} — this record's protect never mined; the next attempt plans afresh` };
        }
      } else {
        const head0 = await this.d.reader.head(signal);
        const res = await this.resolve(record, head0.number, signal, log, true);
        if (res && "pinTo" in res) return { status: "FAILED", waiting: true, error: `transaction ${txHash} has no receipt and ${res.why} — the next attempt replaces it at nonce ${sent}` };
        if (res && "superseded" in res) return { status: "SUPERSEDED", reason: res.superseded };
        if (res === null) return { status: "FAILED", waiting: true, error: `transaction ${txHash} has no receipt and nonce ${sent} is settled without it (never broadcast, or spent at least the CoreWriter delay ago) — the next attempt plans from the world` };
        return { status: "SENT", txHash, note: "no receipt yet" };
      }
    }
    if (!receipt) return { status: "SENT", txHash, note: "no receipt yet" };
    if (receipt.status !== "success") return { status: "FAILED", error: `transaction ${txHash} reverted on chain after a clean simulation — the grant or the world moved between the two; re-evaluated on the next attempt` };

    const head = await this.d.reader.head(signal);
    const due = receipt.blockNumber + BigInt(this.d.actionDelayBlocks);
    if (head.number < due) {
      return { status: "SENT", txHash: txHash, note: `receipt at block ${receipt.blockNumber}; waiting ${due - head.number} more block(s) for the CoreWriter action to land before judging it` };
    }
    if (!perp) return { status: "CONFIRMED", txHash: txHash, note: "no intent on the record (written before D4): confirmed on the receipt alone, not on what landed" };

    const snap = await this.d.reader.snapshot(record.account, head, signal);
    if (!snap.position || !snap.spot) return { status: "FAILED", error: `cannot judge what landed: ${snap.readFailures.map((f) => `${f.what} (${f.reason})`).join("; ") || "the position or spot balance did not read"}` };
    const sizeBefore = -BigInt(perp.sziBefore);
    const sizeNow = snap.position.szi < 0n ? -snap.position.szi : 0n;
    const closed = sizeBefore - sizeNow;
    const reduceWanted = BigInt(perp.reduceSz);
    const topUpWanted = BigInt(perp.topUpE6);
    const spotNow = spotToE6(snap.spot.total, snap.params.usdcWeiDecimals, snap.params.usdcEvmDecimals);
    const spotFell = BigInt(perp.spotE6Before) - spotNow;

    const missed: string[] = [];
    const landed: string[] = [];
    if (reduceWanted > 0n) {
      if (closed >= reduceWanted) landed.push(`reduce of ${reduceWanted} filled (size ${sizeBefore} → ${sizeNow})`);
      else if (closed > 0n) missed.push(`the reduce-only IOC filled ${closed} of ${reduceWanted} (size ${sizeBefore} → ${sizeNow})`);
      else missed.push(`the reduce-only IOC of ${reduceWanted} did not fill (size still ${sizeNow})`);
    }
    if (topUpWanted > 0n) {
      if (spotFell >= topUpWanted) landed.push(`top-up of ${topUpWanted} moved (spot ${perp.spotE6Before} → ${spotNow})`);
      else missed.push(`the top-up of ${topUpWanted} did not move (spot ${perp.spotE6Before} → ${spotNow})`);
    }
    if (missed.length === 0) return { status: "CONFIRMED", txHash: txHash, note: landed.length ? landed.join("; ") : undefined };
    // CONFIRMED and said, not FAILED: the EVM transaction succeeded and the grant's budget was charged; the
    // rung re-arms on the next tick and re-plans against what is there (design §5). The owner is told.
    return {
      status: "CONFIRMED",
      txHash: txHash,
      note: `did not land on HyperCore within ${this.d.actionDelayBlocks} block(s): ${missed.join("; ")}${landed.length ? `; landed: ${landed.join("; ")}` : ""} — the rung re-arms and re-plans; the grant's budget was charged for what was asked`,
    };
  }

  private async notify(record: PerpsDispatchRecord, log: Logger): Promise<PerpsDispatchResult> {
    let delivery: { personReached: boolean } = { personReached: false };
    const distancePct = record.hf > 0 ? ((1 - 1 / record.hf) * 100).toFixed(2) : null;
    try {
      delivery = (await this.d.notifier?.deliver(eventNow({ kind: "notify", severity: "warn", account: record.account, rung: record.rung, action: record.action, hf: record.hf, key: record.key, detail: { chain: "hyperevm", distancePct, copy: distancePct ? `your short is ${distancePct} % from liquidation` : undefined } }, this.now))) ?? { personReached: false };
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

export const OBSERVE_ONLY_SENT_NOTE = "observe-only process: left SENT for a keeper-mode process to confirm";
const LEFT_FOR_KEEPER: PerpsDispatchResult = { status: "FAILED", waiting: true, error: "observe-only process: a keeper-mode process already tried or sent this record — left for a keeper-mode process to confirm, replay or retry" };

/** Observe-only: the ladder runs and every firing is recorded; `notify` is delivered; every action is REFUSED by name. */
export class PerpsObserveOnlyDispatcher implements PerpsDispatcher {
  readonly mode = "observe-only" as const;
  constructor(
    private readonly log: Logger,
    private readonly notifier?: Notifier,
    private readonly now: () => Date = () => new Date()
  ) {}
  /**
   * Observe-only has no keeper nonce to read, so it cannot say a keeper's send settled: a record the keeper left
   * held at the attempt cap, its send possibly out, waits for the keeper to come back rather than being ABANDONED
   * here and dropped from the in-flight view (review of RT-20261127-10).
   */
  async sendSettled(record: PerpsDispatchRecord): Promise<boolean> {
    return record.sentNonce === undefined;
  }
  async dispatch({ record }: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    if (record.action === "notify") {
      let delivery: { personReached: boolean } = { personReached: false };
      const distancePct = record.hf > 0 ? ((1 - 1 / record.hf) * 100).toFixed(2) : null;
      try {
        delivery = (await this.notifier?.deliver(eventNow({ kind: "notify", severity: "warn", account: record.account, rung: record.rung, action: record.action, hf: record.hf, key: record.key, detail: { mode: "observe-only", chain: "hyperevm", distancePct } }, this.now))) ?? { personReached: false };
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
    // A record a keeper-mode process already sent (or may have): it is not this process's to judge or refuse.
    // Refused permanently, it was ABANDONED and its rung stayed fired after the keeper came back (K-8). Left
    // waiting, the keeper-mode process's replay guard picks it up where it stopped.
    // Nor one a keeper already TRIED (Next up 146, the founder's Solana rule of 2026-11-30): a failure before any send
    // (attempts > 0) or a wait — and on perps a wait is never counted (PK-1), so a rung that only ever waited has
    // attempts 0 and is told apart by its status: this process's own answers end its records (a permanent refusal is
    // ABANDONED before it is dispatched again; notifies end above), so a record reaching here that is no longer
    // PENDING was, in practice, answered by a keeper. A PENDING record is this process's own fresh fire: refused below.
    // One edge (review of Next up 146): a fire this process held as a wait behind another record's possibly-out send
    // (`otherInFlight`) is left too, should that send ever clear here — it stays live and is acted on once a keeper is
    // back, never latched silently.
    if (record.sentNonce !== undefined || record.txHash !== undefined || record.attempts > 0 || record.status !== "PENDING") return LEFT_FOR_KEEPER;
    return { status: "REFUSED", permanent: true, reason: "observe-only mode: no KEEPER_PERPS_PRIVATE_KEY configured" };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    // Still SENT: every in-flight guard keys on it. Turned FAILED, a later fire superseded it and the keeper,
    // back, sent a second protect beside the first (RK-wait-1). A re-confirm is not an attempt.
    return { status: "SENT", txHash: record.txHash!, note: OBSERVE_ONLY_SENT_NOTE };
  }
}
