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
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, type Account, type Chain, type PublicClient, type Transport, type WalletClient } from "viem";
import { PERP_RUNG_INDEX, perpLadderFor, type HfRungId } from "@zyo/shared";
import { hyperliquidPerpVenueAbi, oilskinAccountAbi } from "../abi/oilskin.js";
import type { Logger } from "../log.js";
import { eventNow, type Notifier } from "../notify/notifier.js";
import { AbortedError, withDeadline } from "../services/deadline.js";
import type { DispatchRecord } from "../store/keeperStore.js";
import type { Address, Hex } from "../types/evm.js";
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
   * RT-20261128-1 (fourth design): how many of this keeper's sends, across every account it protects, may be on their
   * way unjudged (the monitor's `sendMayBeOut` records). A fresh nonce more than this ahead of the node's latest is
   * refused: one wrong pending read must not create a gap.
   */
  unjudgedSends?: number;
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
  /**
   * Whether this record's replay is pinned ABOVE the node's pending nonce (RT-20261128-1): only its own fill can settle
   * it, so the monitor keeps dispatching it past the cap, and never holds the last-resort rung behind it. Unreadable =
   * false (the existing holds stay).
   */
  gapPinned?(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<boolean>;
  /** The gap below a pinned replay (pin − the node's pending nonce), or null when the record is not gap-pinned. */
  pinGap?(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<number | null>;
}

/** ABI for the `execAsKeeper` simulation and send: the account's functions plus every error the venue can bubble. */
export const perpKeeperExecAbi = [...oilskinAccountAbi, ...hyperliquidPerpVenueAbi] as const;

/** Refusals only the OWNER can clear (a re-grant, a re-record, a new period): retrying them is noise. */
const PERMANENT_REFUSALS = new Set(["NotGranted", "NotActivePeripheral", "CallbackNotPermitted", "UnbudgetableSelector", "NotGrantedKeeper", "GrantExpired", "GrantEpochStale", "RungNotAllowed", "NoEntry", "NotKeeperPath", "ReduceNotAllowedAtRung"]);
/** The world moved between valuation and send: re-evaluate rather than retry the same plan. */
const SUPERSEDING = new Set(["RungNotCrossed", "NoPosition"]);
/**
 * The most nonces below a pinned replay this keeper fills with zero-value self-transfers before sending it
 * (RT-20261128-1). The founder's number (2026-11-28): more than the protects one tick can have in flight across
 * accounts; a larger gap is a counted failure for a person to look at.
 */
export const MAX_NONCE_GAP_FILL = 8;
/**
 * RT-20261128-1, fourth design (the founder, 2026-11-29): a larger gap is filled in chunks of MAX_NONCE_GAP_FILL, one
 * chunk per attempt, up to this many nonces in all; past it the pin is given up and the record re-planned under the
 * node's own nonce (the residual: an original queued that far ahead lands only once 64 sends have filled the gap).
 */
export const MAX_NONCE_GAP_TOTAL = 64;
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
  constructor(private readonly d: KeeperPerpsDispatcherDeps) {
    this.now = d.now ?? (() => new Date());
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
    const inFlight = await this.replayGuard(record, head.number, signal, log);
    if (inFlight && "error" in inFlight) return { status: "FAILED", error: inFlight.error, waiting: inFlight.waiting };
    // A replay of a send that never reached the node goes out under THAT nonce or not at all (review of the races fix).
    let pinTo = inFlight?.pinTo;
    // RT-20261128-1 (third design, approved 2026-11-29): a pin ABOVE the node's pending nonce is resolved here, before
    // the account is valued — the gap and the pin itself are filled with zero-value self-transfers, so the pinned nonce
    // is consumed (by the canceller, or by a queued original the fill makes minable), and the next attempt's guard sees
    // it consumed and re-plans from a fresh read under a new nonce. No replay is ever sent under a gap.
    let replanUnpinned = false;
    if (inFlight && "gap" in inFlight && inFlight.gap === true && pinTo !== undefined) {
      const gap = pinTo - (inFlight.pending ?? pinTo);
      // Fourth design: a gap within the bound is cancelled now; a larger one is filled one chunk per attempt (a wait);
      // past MAX_NONCE_GAP_TOTAL the pin is given up and the record re-planned under the node's own nonce.
      const pin = pinTo;
      if (gap <= MAX_NONCE_GAP_TOTAL) return this.serialised(() => this.cancelPin(pin, signal, log, intent.sendByMs));
      log.warn("the gap below the pinned nonce is past the bound — re-planning under the node's own nonce (the stated residual)", { pinTo, gap });
      replanUnpinned = true;
    }
    if (replanUnpinned) pinTo = undefined;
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
    if (valuation.kind === "NO_POSITION") return { status: "SUPERSEDED", reason: "no short left to protect" };
    if (valuation.kind === "UNKNOWN") return { status: "FAILED", error: `valuation UNKNOWN before send: ${valuation.reasons.join("; ")}` };
    // The disarm level is the ACCOUNT's (the monitor derived its ladder from the recorded entry and wrote the
    // level on the record); the floor's ladder only for a record from before that.
    const disarmHfBps = record.disarmHf !== undefined ? Math.round(record.disarmHf * 10_000) : perpLadderFor(snap.params.minEntryDistanceBps)[rungIx]!.disarmHfBps;
    const rung: PerpRungTarget = { index: rungIx, disarmHfBps };
    if (valuation.hfBps >= disarmHfBps) return { status: "SUPERSEDED", reason: `HF ${(valuation.hfBps / 10_000).toFixed(4)} already at or above the disarm level ${(disarmHfBps / 10_000).toFixed(4)}` };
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
      try {
        nonce = await this.call("getTransactionCount", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { status: "FAILED", error: `refusing to send: the keeper's pending nonce could not be read (${errMsg(e)})` };
      }
      // The guard found nothing under the persisted nonce, so this replay is safe only pinned to it (the two sends can
      // then only collide). If the pending nonce moved while it was planned — the first send arrived late, or anything
      // else took that nonce — a send under the new one could land BESIDE the first: send nothing, judge it again.
      if (pinTo !== undefined && nonce !== pinTo) {
        return { status: "FAILED", waiting: true, error: `the persisted nonce ${pinTo} was taken while this replay was planned (pending is now ${nonce}) — not sent; the next attempt judges what landed` };
      }
      // RT-20261128-1, fourth design: a FRESH nonce is used only when it is no further ahead of the node's latest than
      // this keeper's own sends that may be on their way — one wrong pending read must not create a gap.
      if (pinTo === undefined) {
        let latest: number;
        try {
          latest = await this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
        } catch (e) {
          if (e instanceof AbortedError) throw e;
          return { status: "FAILED", error: `refusing to send: the keeper's latest nonce could not be read to check the pending one (${errMsg(e)})` };
        }
        const own = this.broadcasting.size + (intent.unjudgedSends ?? 0);
        if (nonce > latest + own) {
          return { status: "FAILED", error: `refusing to send: the node's pending nonce ${nonce} is ${nonce - latest} ahead of its latest ${latest}, more than this keeper's own ${own} send(s) on their way — one of the reads is wrong; nothing sent` };
        }
      }
      // A request from this process still on its way under this nonce (a filler whose deadline passed) is waited on,
      // never sent beside (RT-20261128-1 review).
      if (this.broadcasting.has(nonce)) {
        return { status: "FAILED", waiting: true, error: `a request from this keeper under nonce ${nonce} is still on its way — waiting rather than sending beside it` };
      }
      if (intent.persistBeforeSend) {
        try {
          await intent.persistBeforeSend({ nonce, perp, plan });
        } catch (e) {
          return { status: "FAILED", error: `refusing to send: the pre-send store write failed (${errMsg(e)})` };
        }
      }
      log.warn("sending execAsKeeper(protect)", { rung: plan.rung, topUpE6: plan.topUpE6.toString(), reduceSz: plan.reduceSz.toString(), nonce });
      let txHash: Hex;
      try {
        txHash = await this.call("writeContract execAsKeeper", signal, () =>
          this.tracked(nonce, () => this.d.wallet.writeContract({ address: account, abi: perpKeeperExecAbi, functionName: "execAsKeeper", args: [[...calls]], nonce, account: this.d.wallet.account, chain: this.d.wallet.chain }))
        );
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { status: "FAILED", error: `send failed: ${errMsg(e)}` };
      }
      return { status: "SENT", txHash };
    });
  }

  /**
   * A replay of a record whose send may already be out (AUDIT-2026-11-16 K-M2, the perps half). The nonce was
   * persisted before the broadcast; a deadline error or an aborted tick can leave the record PENDING with the
   * transaction on its way. Re-planning then reads a world that send has not changed and sends a second
   * full-size `protect` beside it. Three cases, by the keeper's own nonce:
   *
   *   pending > sent ≥ latest   something under that nonce is unmined: wait for it, send nothing.
   *   latest > sent             the nonce is consumed. On HyperEVM that is not yet "the world has moved": the
   *                             CoreWriter action lands blocks after the receipt. Proceed only once the nonce
   *                             was already consumed `actionDelayBlocks` ago — the same delay `confirm` waits —
   *                             so the snapshot that sizes the replay includes what the first send did.
   *   pending == sent           it never reached the node: the replay is pinned to the same nonce, so the two
   *                             can only collide, never both land.
   *   pending < sent            a gap below the pin (RT-20261128-1): `dispatch` cancels the pin at once — the gap
   *                             and the pin itself filled with zero-value self-transfers (at most
   *                             MAX_NONCE_GAP_FILL) — so the nonce is consumed and the next attempt re-plans from a
   *                             fresh read under a new nonce; never a replay under a gap, never under a lower nonce.
   *
   * A read that fails is a fate that cannot be told: fail closed. Returns an error string, or null to proceed.
   */
  async sendSettled(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<boolean> {
    if (record.sentNonce === undefined) return true;
    // A request under this nonce still on its way from this process is not settled, whatever the node shows yet.
    if (this.broadcasting.has(record.sentNonce)) return false;
    try {
      const head = await this.d.reader.head(signal);
      const g = await this.replayGuard(record, head.number, signal, this.d.log.child({ key: record.key, account: record.account }));
      // a pin above the node's pending nonce is not settled: an original under it may still mine (RT-20261128-1 review)
      return g === null || (!("error" in g) && !g.gap);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return false;
    }
  }

  /**
   * RT-20261128-1: consume a pinned nonce that sits above the node's pending nonce. Every nonce from pending up to and
   * including the pin gets a zero-value transfer from the keeper to itself. Below the pin, a refusal means the read was
   * stale (counted: nothing was sent under the pin). AT the pin, "underpriced", "already known" or "nonce too low" means
   * an original is queued there or the nonce is consumed — information, not a failure: the fill makes a queued original
   * minable, so the nonce resolves either way. The result always waits: the next attempt judges what landed.
   */
  private async cancelPin(pinTo: number, signal: AbortSignal | undefined, log: Logger, sendByMs?: number): Promise<PerpsDispatchResult> {
    let pending: number;
    try {
      pending = await this.call("getTransactionCount", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { status: "FAILED", error: `the keeper's pending nonce could not be read to fill the gap below ${pinTo} (${errMsg(e)})` };
    }
    if (pending > pinTo) return { status: "FAILED", waiting: true, error: `the pinned nonce ${pinTo} is consumed (pending is ${pending}) — the next attempt judges what landed` };
    // Within the bound the gap AND the pin are filled (the pin cancelled); above it, one chunk of the gap per attempt.
    const cancels = pinTo - pending <= MAX_NONCE_GAP_FILL;
    const last = cancels ? pinTo : pending + MAX_NONCE_GAP_FILL - 1;
    log.warn(cancels ? "cancelling a pinned nonce above the node's pending nonce: the gap and the pin filled with zero-value self-transfers" : "filling one chunk of a large gap below a pinned nonce", { pinTo, pending, last });
    const taken = /underpriced|already known|nonce too low/i;
    for (let k = pending; k <= last; k++) {
      if (this.broadcasting.has(k)) return { status: "FAILED", waiting: true, error: `a request from this keeper under nonce ${k} is still on its way — waiting rather than sending beside it` };
      // one live attempt: a fill the caller has given up on stops between transfers (the review's #4)
      if (sendByMs !== undefined && this.now().getTime() > sendByMs) return { status: "FAILED", waiting: true, error: `the dispatch deadline passed while filling the gap below ${pinTo} (at nonce ${k}) — the next attempt continues` };
      // The canceller is sent with fees above the network's current estimate, so it can replace an original stuck in a
      // pool under an old fee (the review's #3); an estimate that cannot be read leaves the wallet's own fees.
      let fees: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint } = {};
      if (k === pinTo) {
        try {
          const est = await this.d.client.estimateFeesPerGas();
          if (est.maxFeePerGas !== undefined && est.maxPriorityFeePerGas !== undefined) fees = { maxFeePerGas: (est.maxFeePerGas * 5n) / 4n, maxPriorityFeePerGas: (est.maxPriorityFeePerGas * 5n) / 4n };
        } catch {
          fees = {};
        }
      }
      try {
        await this.call(k === pinTo ? "sendTransaction (pin canceller)" : "sendTransaction (nonce gap filler)", signal, () =>
          this.tracked(k, () => this.d.wallet.sendTransaction({ to: this.d.keeper, value: 0n, nonce: k, account: this.d.wallet.account, chain: this.d.wallet.chain, ...fees } as Parameters<typeof this.d.wallet.sendTransaction>[0]))
        );
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        if (k === pinTo && taken.test(errMsg(e))) {
          return { status: "FAILED", waiting: true, error: `the gap below nonce ${pinTo} is filled; the node already holds a transaction under ${pinTo} (${errMsg(e)}) — it resolves the nonce; the next attempt re-plans once it settles` };
        }
        return { status: "FAILED", error: `filling the keeper's nonce gap failed at nonce ${k} (${errMsg(e)}) — nothing was sent under the pinned nonce ${pinTo}; the next attempt judges again` };
      }
    }
    return cancels
      ? { status: "FAILED", waiting: true, error: `the gap below the pinned nonce ${pinTo} is filled and the pin cancelled — the next attempt re-plans from a fresh read once it settles` }
      : { status: "FAILED", waiting: true, error: `filled nonces ${pending}-${last} of the gap below the pinned nonce ${pinTo} — the next attempt continues` };
  }

  async pinGap(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<number | null> {
    if (record.sentNonce === undefined || this.broadcasting.has(record.sentNonce)) return null;
    try {
      const head = await this.d.reader.head(signal);
      const g = await this.replayGuard(record, head.number, signal, this.d.log.child({ key: record.key, account: record.account }));
      return g !== null && !("error" in g) && g.gap === true ? record.sentNonce - (g.pending ?? record.sentNonce) : null;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return null;
    }
  }

  async gapPinned(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<boolean> {
    if (record.sentNonce === undefined || this.broadcasting.has(record.sentNonce)) return false;
    try {
      const head = await this.d.reader.head(signal);
      const g = await this.replayGuard(record, head.number, signal, this.d.log.child({ key: record.key, account: record.account }));
      return g !== null && !("error" in g) && g.gap === true;
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return false;
    }
  }

  private async replayGuard(record: PerpsDispatchRecord, headNumber: bigint, signal: AbortSignal | undefined, log: Logger): Promise<{ error: string; waiting: boolean } | { pinTo: number; gap?: true; pending?: number } | null> {
    const sent = record.sentNonce;
    if (sent === undefined) return null;
    // This process's own request under that nonce is still on its way: the node may not show it yet, and a replay
    // planned now could be sized before it and sent beside it (review of the races fix).
    if (this.broadcasting.has(sent)) {
      return { error: `the broadcast under the persisted nonce ${sent} is still on its way from this keeper — waiting for it rather than sending a second`, waiting: true };
    }
    let latest: number;
    let pending: number;
    try {
      latest = await this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
      pending = await this.call("getTransactionCount(pending)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { error: `a send may already be out under nonce ${sent} and its fate cannot be read (fail closed): ${errMsg(e)}`, waiting: false };
    }
    if (latest > sent) {
      const settledAt = headNumber - BigInt(this.d.actionDelayBlocks);
      let then: number;
      try {
        then = settledAt < 0n ? 0 : await this.call("getTransactionCount(at block)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockNumber: settledAt }));
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { error: `the persisted nonce ${sent} is consumed, but whether that was at least ${this.d.actionDelayBlocks} block(s) ago cannot be read (fail closed): ${errMsg(e)}`, waiting: false };
      }
      if (then <= sent) {
        return { error: `a transaction under the persisted nonce ${sent} was mined within the last ${this.d.actionDelayBlocks} block(s) — its CoreWriter action may not have landed yet; waiting rather than sending a second`, waiting: true };
      }
      log.warn("the persisted pre-send nonce is consumed and settled — the replay is sized by the world it re-reads", { sentNonce: sent, latest });
      return null;
    }
    if (pending > sent) {
      return { error: `a transaction under the persisted nonce ${sent} is still unmined (latest ${latest}, pending ${pending}) — waiting for it rather than sending a second`, waiting: true };
    }
    if (pending < sent) {
      // RT-20261128-1: a pin above the node's pending nonce. An original under it may sit queued behind the gap and
      // mine once the gap fills, so this record is NOT settled (review of the gap fill): it is never abandoned or
      // superseded while so, and the send fills the gap before the replay.
      log.warn("the persisted pre-send nonce is above the node's pending nonce — the replay is pinned to it, the gap below to be filled", { sentNonce: sent, latest, pending });
      return { pinTo: sent, gap: true, pending };
    }
    log.warn("the persisted pre-send nonce never reached the node — the replay is pinned to it", { sentNonce: sent, pending });
    return { pinTo: sent };
  }

  /**
   * The receipt, then the CoreWriter delay, then the judgement: the position moved by `reduceSz` and the spot
   * reserve by `topUpE6`, or it did not, and the record says which (design §5). A record without an intent
   * (written before this build) is confirmed on the receipt alone, and says so.
   */
  async confirm(record: PerpsDispatchRecord, signal?: AbortSignal): Promise<PerpsDispatchResult> {
    if (!record.txHash) return { status: "FAILED", error: "confirm called without txHash" };
    const readReceipt = () =>
      this.call("getTransactionReceipt", signal, () =>
        this.d.client.getTransactionReceipt({ hash: record.txHash! }).catch((e: unknown) => {
          if (e instanceof BaseError && /not be found|not found/i.test(e.shortMessage)) return null;
          throw e;
        })
      );
    let receipt;
    try {
      receipt = await readReceipt();
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return { status: "FAILED", error: `receipt read failed: ${errMsg(e)}` };
    }
    if (!receipt && record.sentNonce !== undefined) {
      // No receipt. Two ways this hash can be dead (PK-2): another transaction was mined under its nonce
      // (latest > sent: replaced, or evicted and re-used), or the node holds nothing under it any more
      // (pending ≤ sent: dropped, nothing re-used it). Left SENT, either blocked the account's re-arms — and with
      // PK-8 every later protect — for good. The receipt is read once more after the nonces, so a block that
      // mined it between the two reads is not mistaken for a drop (RV-send-3). The verdict is a WAIT, not an
      // attempt: `dispatch`'s replay guard decides what is sent next — after the CoreWriter delay, re-planned
      // against the world, or pinned to the same nonce (RV-state-3).
      let latest: number | null = null;
      let pending: number | null = null;
      try {
        latest = await this.call("getTransactionCount(latest)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "latest" }));
        pending = await this.call("getTransactionCount(pending)", signal, () => this.d.client.getTransactionCount({ address: this.d.keeper, blockTag: "pending" }));
      } catch (e) {
        if (e instanceof AbortedError) throw e;
      }
      const sent = record.sentNonce;
      const dead = latest !== null && pending !== null && (latest > sent || pending <= sent);
      if (dead) {
        try {
          receipt = await readReceipt();
        } catch (e) {
          if (e instanceof AbortedError) throw e;
          return { status: "FAILED", waiting: true, error: `receipt re-read failed after the nonce moved: ${errMsg(e)}` };
        }
        if (!receipt) {
          const why = latest! > sent ? `the keeper's nonce ${sent} is consumed by another transaction (latest ${latest})` : `the node holds nothing under nonce ${sent} (pending ${pending})`;
          return { status: "FAILED", waiting: true, error: `transaction ${record.txHash} has no receipt and ${why} — it was dropped or replaced and will never mine; the replay guard decides what is sent next` };
        }
      }
    }
    if (!receipt) return { status: "SENT", txHash: record.txHash, note: "no receipt yet" };
    if (receipt.status !== "success") return { status: "FAILED", error: `transaction ${record.txHash} reverted on chain after a clean simulation — the grant or the world moved between the two; re-evaluated on the next attempt` };

    const head = await this.d.reader.head(signal);
    const due = receipt.blockNumber + BigInt(this.d.actionDelayBlocks);
    if (head.number < due) {
      return { status: "SENT", txHash: record.txHash, note: `receipt at block ${receipt.blockNumber}; waiting ${due - head.number} more block(s) for the CoreWriter action to land before judging it` };
    }
    if (!record.perp) return { status: "CONFIRMED", txHash: record.txHash, note: "no intent on the record (written before D4): confirmed on the receipt alone, not on what landed" };

    const snap = await this.d.reader.snapshot(record.account, head, signal);
    if (!snap.position || !snap.spot) return { status: "FAILED", error: `cannot judge what landed: ${snap.readFailures.map((f) => `${f.what} (${f.reason})`).join("; ") || "the position or spot balance did not read"}` };
    const sizeBefore = -BigInt(record.perp.sziBefore);
    const sizeNow = snap.position.szi < 0n ? -snap.position.szi : 0n;
    const closed = sizeBefore - sizeNow;
    const reduceWanted = BigInt(record.perp.reduceSz);
    const topUpWanted = BigInt(record.perp.topUpE6);
    const spotNow = spotToE6(snap.spot.total, snap.params.usdcWeiDecimals, snap.params.usdcEvmDecimals);
    const spotFell = BigInt(record.perp.spotE6Before) - spotNow;

    const missed: string[] = [];
    const landed: string[] = [];
    if (reduceWanted > 0n) {
      if (closed >= reduceWanted) landed.push(`reduce of ${reduceWanted} filled (size ${sizeBefore} → ${sizeNow})`);
      else if (closed > 0n) missed.push(`the reduce-only IOC filled ${closed} of ${reduceWanted} (size ${sizeBefore} → ${sizeNow})`);
      else missed.push(`the reduce-only IOC of ${reduceWanted} did not fill (size still ${sizeNow})`);
    }
    if (topUpWanted > 0n) {
      if (spotFell >= topUpWanted) landed.push(`top-up of ${topUpWanted} moved (spot ${record.perp.spotE6Before} → ${spotNow})`);
      else missed.push(`the top-up of ${topUpWanted} did not move (spot ${record.perp.spotE6Before} → ${spotNow})`);
    }
    if (missed.length === 0) return { status: "CONFIRMED", txHash: record.txHash, note: landed.length ? landed.join("; ") : undefined };
    // CONFIRMED and said, not FAILED: the EVM transaction succeeded and the grant's budget was charged; the
    // rung re-arms on the next tick and re-plans against what is there (design §5). The owner is told.
    return {
      status: "CONFIRMED",
      txHash: record.txHash,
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
const LEFT_FOR_KEEPER: PerpsDispatchResult = { status: "FAILED", waiting: true, error: "observe-only process: a keeper-mode send of this record may already be out — left for a keeper-mode process to confirm or replay" };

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
    if (record.sentNonce !== undefined || record.txHash !== undefined) return LEFT_FOR_KEEPER;
    return { status: "REFUSED", permanent: true, reason: "observe-only mode: no KEEPER_PERPS_PRIVATE_KEY configured" };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    // Still SENT: every in-flight guard keys on it. Turned FAILED, a later fire superseded it and the keeper,
    // back, sent a second protect beside the first (RK-wait-1). A re-confirm is not an attempt.
    return { status: "SENT", txHash: record.txHash!, note: OBSERVE_ONLY_SENT_NOTE };
  }
}
