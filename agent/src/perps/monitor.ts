/**
 * The perps keeper's per-tick work — the third chain's twin of `monitors/healthMonitor.ts` and
 * `solana/monitor.ts`, same order, same rules (design §5, "monitor"):
 *   1. resume — dispatches a previous process left PENDING / SENT / FAILED / REFUSED / LOGGED_ONLY are
 *      finished FIRST, bounded per tick, each inside its own deadline;
 *   2. discover — new `AccountCreated` logs from the factory since the persisted cursor (the Base pattern);
 *   3. evaluate — every registered account, bounded concurrency, rotating by the store's persisted tick;
 *   4. per account: valuation (the precompiles at one block, the venue's entry, the independent mark —
 *      fail-closed) → the ladder THIS account runs on, derived from its recorded entry (D9) →
 *      ladder step with hysteresis → ONE atomic store write (episode, dispatch record, ladder state) →
 *      dispatch → bookkeeping; every rung and escalation goes through the notifier;
 *   5. prune terminal dispatch records.
 * Time comes from the chain (the head's timestamp), never the host clock.
 *
 * What is new on this chain: the number the ladder runs on is the short's EQUIVALENT health factor
 * (`1 / (1 − d)`, design §4), and a CONFIRMED action may not have landed on HyperCore (an IOC that did not
 * fill) — the dispatcher says so on the record, and the confirmed-but-ineffective re-arm below is what turns
 * that into a re-plan on the next tick, bounded per rung.
 */
import { HF_LADDER, MAX_SHORT_DISTANCE_BPS, MIN_LADDER_ENTRY_HF, perpLadderFor, perpPxDecimals, type HfRungId } from "@zyo/shared";
import { stepLadder, validateLadder, type LadderRung, type LadderState } from "../engine/ladder.js";
import type { Logger } from "../log.js";
import { eventNow, type KeeperEvent, type Notifier } from "../notify/notifier.js";
import { AbortedError, DeadlineError, withDeadline } from "../services/deadline.js";
import { discoveryFailurePage, type AccountDiscovery, type DiscoverResult } from "../services/discovery.js";
import { DuplicateIdError, isFatalStoreError, KeeperStore, type AccountRecord, type DispatchRecord } from "../store/keeperStore.js";
import type { Address, Hex } from "../types/evm.js";
import type { TickHandle } from "../watchdog.js";
import { changes, DEFAULT_COLD_PER_TICK, HotColdState, scheduleAccounts } from "../monitors/hotCold.js";
import { resumeSlice } from "../monitors/resumeOrder.js";
import { OBSERVE_ONLY_SENT_NOTE, type PerpsDispatchIntent, type PerpsDispatchResult, type PerpsDispatcher } from "./dispatcher.js";
import { OBSERVE_ONLY_LEFT_FOR_KEEPER, observeOnlyRefusal, observeOnlyRefusalPage } from "../dispatch/observeOnly.js";
import type { PerpsEntry, PerpsReader } from "./reader.js";
import { evaluatePerps, type PerpsValuation, type PerpsValuationParams } from "./valuation.js";

type Rec = AccountRecord<Address>;
type Disp = DispatchRecord<Address, Hex>;

export interface PerpsMonitorConfig {
  concurrency: number;
  unknownEscalationStreak: number;
  maxDispatchAttempts: number;
  maxResumePerTick: number;
  dispatchDeadlineMs: number;
  maxRungRefires: number;
  discoveryFromBlock: bigint;
  /**
   * Accounts with no short (last NO_DEBT) that the venue has not named are valued at most this many per tick
   * (Next up 110, RT-20261124-18's perps half). Default `DEFAULT_COLD_PER_TICK` (16).
   */
  coldPerTick?: number;
  /**
   * Blocks after a `ShortOpened` before a "no position" valuation may spend the venue's name: the IOC lands on HyperCore
   * seconds after the EVM block (Next up 110). The keeper passes max(`PERPS_OPEN_SETTLE_BLOCKS`, `PERPS_ACTION_DELAY_BLOCKS`).
   * Default 120.
   */
  settleBlocks?: number;
  /**
   * A record that has only waited (a send of its own still settling, another protect for the account in flight,
   * a transaction with no receipt) is not capped, so it must not be silent: past this many seconds a person is
   * told. Default 600 — a design choice, not a chain fact.
   */
  waitingEscalateS?: number;
  /**
   * Keeper mode: how often each account holding a short has its grants re-read and judged as `protect` would
   * (K-7). A key no user granted, a revoked or expired grant, used to surface only when a protect rung fired.
   * Default 3600 s — a design choice, not a chain fact.
   */
  grantCheckEveryS?: number;
  /** A live grant this close to its expiry is told to a person, once per expiry. Default 72 h — a design choice. */
  grantExpiryWarnS?: number;
  /**
   * RT-20261127-6 (Next up 67): stalls on a deadline before a record is quarantined and its rung re-armed — the Base
   * keeper's `maxRecordStalls` (audit C-HIGH-3), same default 3.
   */
  maxRecordStalls?: number;
}

export interface PerpsMonitorDeps {
  reader: PerpsReader;
  discovery: AccountDiscovery;
  store: KeeperStore<Address, Hex>;
  /** The floor's ladder — what an account with no usable entry record runs on (warn only reaches it: `protect` needs the record). */
  floorLadder: readonly LadderRung[];
  dispatcher: PerpsDispatcher;
  log: Logger;
  config: PerpsMonitorConfig;
  valuationParams: PerpsValuationParams;
  now?: () => Date;
  notifier?: Notifier;
  onEscalate?: (e: { account: string; reasons: string[]; streak: number }) => void;
  onFatal?: (e: Error) => void;
}

export interface PerpsAccountOutcome {
  account: Address;
  valuation: PerpsValuation["kind"] | "READ_FAILED";
  hf: number | null;
  distanceBps: number | null;
  fired: string | null;
  dispatch: PerpsDispatchResult | null;
  error?: string;
}

export interface PerpsTickReport {
  head: bigint | null;
  discovered: number;
  resumed: number;
  evaluated: number;
  outcomes: PerpsAccountOutcome[];
  aborted: boolean;
}

const RESUMABLE = new Set<Disp["status"]>(["PENDING", "SENT", "FAILED", "REFUSED", "LOGGED_ONLY"]);

/**
 * A record whose send is, or may be, out: SENT, or any unfinished record carrying the nonce it was sent under (a
 * replay waiting on its own send, a dropped send the replay guard has not resolved). It is never superseded, and
 * nothing else for the account is planned beside it — a second protect queued behind it would land as well
 * (RK-wait-1, PK-8).
 */
function sendMayBeOut(d: Disp): boolean {
  return d.status === "SENT" || (RESUMABLE.has(d.status) && d.sentNonce !== undefined);
}

/** The nonce a send of `rec` went out under, read from the STORE (persistBeforeSend writes it after `rec` was copied). */
function sendNonceOf(store: { listDispatches(f?: { account?: Address }): Disp[] }, rec: Disp): number | undefined {
  return store.listDispatches({ account: rec.account }).find((d) => d.key === rec.key)?.sentNonce ?? rec.sentNonce;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (t: T) => Promise<R>, signal: AbortSignal): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length && !signal.aborted) {
      const idx = i++;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  if (signal.aborted && i < items.length) throw new AbortedError(`tick (${items.length - i} of ${items.length} accounts not evaluated)`, signal.reason);
  return out;
}

/** The shared rung's action name for a rung id (the same words the Base and Solana keepers record). */
const ACTION_BY_ID: Readonly<Record<HfRungId, string>> = Object.fromEntries(HF_LADDER.map((r) => [r.id, r.action])) as Record<HfRungId, string>;

/**
 * The short's ladder for a recorded entry distance, in the shape the ladder engine consumes: each rung's
 * equivalent HF from `perpLadderFor` (the venue's `PerpHealthLib.ladderFor`, value for value).
 */
export function perpLadderRungs(entryDistanceBps: number): LadderRung[] {
  return perpLadderFor(entryDistanceBps).map((r) => ({ id: r.id, hf: r.hfBps / 10_000, disarmHf: r.disarmHfBps / 10_000, severity: r.severity, action: ACTION_BY_ID[r.id] }));
}

export class PerpsMonitor {
  private readonly now: () => Date;
  /** The hot/cold schedule's in-memory state (Next up 110, the perps half of RT-20261124-18). */
  private readonly hotCold = new HotColdState();
  /** Account bookkeeping queued for the tick's one store write (Next up 110). */
  private pendingBook = new Map<Address, Partial<Omit<Rec, "account" | "owner">>>();
  /** True while a tick runs: only then is bookkeeping queued; a callback after its tick (a dispatch that outlived its deadline) writes at once. */
  private inTick = false;
  /** RT-20261127-8 (Next up 68): consecutive ticks whose discovery did not reach the head; paged every 3rd. */
  private discoveryFailures = 0;
  /**
   * Per account, the cautions a person was last told about (a re-tiered margin table, valuation P1). Told once per
   * change, logged every tick while they last, forgotten when they clear so a later move is told again. In memory: a
   * restart tells it once more.
   */
  private readonly toldCautions = new Map<Address, string>();

  constructor(private readonly d: PerpsMonitorDeps) {
    validateLadder(d.floorLadder);
    if (!(d.config.concurrency >= 1)) throw new RangeError("concurrency must be ≥ 1");
    this.now = d.now ?? (() => new Date());
  }

  private get lastResortRung(): LadderRung {
    return [...this.d.floorLadder].sort((a, b) => a.severity - b.severity)[this.d.floorLadder.length - 1]!;
  }

  /**
   * The ladder THIS account runs on: derived from the entry the venue recorded at the owner's last action
   * (`entryOf(account).distanceBps`, D9) with the same integer rule the venue applies (`PerpHealthLib.ladderFor`
   * = shared `ladderBpsFor` on the equivalent HF), so the rung the keeper names is the rung `protect` expects;
   * the floor's ladder when there is no usable record, and the record says so (`entryHf: null`).
   */
  private resolveLadder(entry: PerpsEntry | null): { ladder: readonly LadderRung[]; entryHf: number | null } {
    if (!entry || entry.distanceBps <= 0 || entry.distanceBps > MAX_SHORT_DISTANCE_BPS || entry.hfBps < MIN_LADDER_ENTRY_HF * 10_000) return { ladder: this.d.floorLadder, entryHf: null };
    try {
      const ladder = perpLadderRungs(entry.distanceBps);
      validateLadder(ladder);
      return { ladder, entryHf: entry.hfBps / 10_000 };
    } catch {
      return { ladder: this.d.floorLadder, entryHf: null };
    }
  }

  private async emit(e: Omit<KeeperEvent, "at">): Promise<void> {
    if (!this.d.notifier) return;
    try {
      await this.d.notifier.deliver(eventNow({ ...e, detail: { chain: "hyperevm", ...(e.detail ?? {}) } }, this.now));
    } catch {
      /* MultiNotifier logged it; delivery never breaks a tick */
    }
  }

  private async escalate(account: string, reasons: string[], streak: number, kind: KeeperEvent["kind"] = "escalation"): Promise<void> {
    try {
      this.d.onEscalate?.({ account, reasons, streak });
    } catch (e) {
      this.d.log.error("escalation hook threw", { error: errMsg(e) });
    }
    await this.emit({ kind, severity: "critical", account, reasons, detail: { streak } });
  }

  /** Valuation cautions: the ladder acts on, and a person is told (critical, once per change) that its numbers may be optimistic. */
  private async tellCautions(account: Address, cautions: string[], l: Logger): Promise<void> {
    if (!cautions.length) {
      this.toldCautions.delete(account);
      return;
    }
    l.warn("valuation caution — the ladder still acts on the venue's own numbers", { cautions });
    const key = cautions.join("\n");
    if (this.toldCautions.get(account) === key) return;
    this.toldCautions.set(account, key);
    await this.escalate(account, cautions, 0);
  }

  private fatal(e: unknown): boolean {
    if (!isFatalStoreError(e)) return false;
    this.d.log.error("STORE UNUSABLE — stopping (a keeper that cannot record what it did must not act)", { error: errMsg(e) });
    this.d.onFatal?.(e as Error);
    return true;
  }

  async tick(handle: TickHandle): Promise<PerpsTickReport> {
    const log = this.d.log;
    const report: PerpsTickReport = { head: null, discovered: 0, resumed: 0, evaluated: 0, outcomes: [], aborted: false };
    this.inTick = true;
    try {
      report.resumed = await this.resumePending(handle, log);
      handle.bump();

      let head: { number: bigint; timestamp: bigint; hostAtReadS: number };
      try {
        // The host time the head was READ at: the head-age rule judges RPC lag, not how long this tick has run
        // (discovery after downtime, a crash with many accounts dispatching) — RV-tests-1.
        head = { ...(await this.d.reader.head(handle.signal)), hostAtReadS: Math.floor(this.now().getTime() / 1000) };
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        log.error("head read failed — no evaluation this tick", { error: errMsg(e) });
        return report;
      }
      report.head = head.number;
      const drift = Math.abs(Number(head.timestamp) - head.hostAtReadS);
      // At or under the head-age bound, so a fast host clock is named before the bound turns every account UNKNOWN.
      const driftWarnS = Math.min(300, this.d.valuationParams.maxHeadAgeS ?? 300);
      if (drift > driftWarnS) log.warn("host clock drifts from the chain — the RPC lags or this host's clock is off", { driftS: drift, warnAboveS: driftWarnS });
      handle.bump();

      try {
        const d = await this.discover(head.number, handle, log);
        report.discovered = d.registered;
        this.afterDiscovery(d, log);
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        if (this.fatal(e)) throw e;
        this.discoveryFailures += 1;
        log.error("discovery failed — evaluating the accounts already registered", {
          error: errMsg(e),
          cursor: this.d.store.cursor?.toString() ?? null,
          consecutive: this.discoveryFailures,
        });
        const page = discoveryFailurePage(this.discoveryFailures, e, this.d.store.cursor);
        if (page) await this.emit({ kind: "escalation", severity: "critical", reasons: [page] });
      }

      const tick = await this.d.store.nextTick();
      const all = this.d.store.listAccounts();
      // Next up 110: hot accounts every tick, cold ones (no short, not named by the venue's ShortOpened) on a bounded
      // rotation; a restart, a failed or over-long event scan values every account that tick (monitors/hotCold.ts).
      this.hotCold.beginTick();
      const everyone = await this.hotCold.readNames(
        head.number,
        new Set(all.map((a) => a.account.toLowerCase())),
        (from, to) => this.d.reader.openedIn(from, to, handle.signal),
        (e) => e instanceof AbortedError || handle.signal.aborted,
        (e) => log.warn("venue ShortOpened events unreadable — valuing every account this tick", { error: errMsg(e) })
      );
      const { accounts: rotated, cold, coldSkipped } = scheduleAccounts(all, {
        named: this.hotCold.named,
        everyone,
        seq: tick,
        coldPerTick: this.d.config.coldPerTick ?? DEFAULT_COLD_PER_TICK,
        lastValued: this.hotCold.lastValued,
      });
      if (coldSkipped > 0) log.debug("cold accounts left for a later tick", { cold, coldSkipped, valued: rotated.length });
      const outcomes = await mapBounded(
        rotated,
        this.d.config.concurrency,
        async (rec) => {
          try {
            return await this.evaluateOne(rec, head, handle, log);
          } catch (e) {
            if (e instanceof AbortedError || handle.signal.aborted) throw e;
            if (this.fatal(e)) throw e;
            log.error("account evaluation failed", { account: rec.account, error: errMsg(e) });
            return { account: rec.account, valuation: "READ_FAILED" as const, hf: null, distanceBps: null, fired: null, dispatch: null, error: errMsg(e) };
          }
        },
        handle.signal
      );
      report.outcomes = outcomes;
      report.evaluated = outcomes.length;
      // a READ_FAILED or an errored outcome did not land a valuation; a name is spent only once one did, and only past
      // the CoreWriter delay after its ShortOpened (the IOC lands on HyperCore seconds after the EVM block)
      const valued = outcomes.flatMap((o, i) => (o.valuation !== "READ_FAILED" && o.error === undefined ? [rotated[i]!.account.toLowerCase()] : []));
      const written = await this.flushBookkeeping(log);
      const done = new Set(valued);
      const failed = rotated.map((r) => r.account.toLowerCase()).filter((a) => !done.has(a));
      this.hotCold.afterTick({ valued, failed, written, aborted: handle.signal.aborted, head: head.number, seq: tick, settleBlocks: this.d.config.settleBlocks ?? 120 });
      try {
        const pruned = await this.d.store.prune();
        if (pruned) log.info("pruned terminal dispatch records", { pruned });
      } catch (e) {
        if (this.fatal(e)) throw e;
        log.warn("prune failed", { error: errMsg(e) });
      }
      return report;
    } catch (e) {
      if (e instanceof AbortedError || handle.signal.aborted) {
        report.aborted = true;
        return report;
      }
      throw e;
    } finally {
      // a tick that stopped early (a failed head read after the resume pass) still writes what it queued
      // inTick goes false first: a callback that lands during this flush writes at once instead of into the next tick
      this.inTick = false;
      if (this.pendingBook.size > 0) await this.flushBookkeeping(log).catch(() => false);
      handle.end();
    }
  }

  // ---- 1. resume ------------------------------------------------------------

  private async resumePending(handle: TickHandle, log: Logger): Promise<number> {
    const candidates = this.d.store.listDispatches().filter((d) => RESUMABLE.has(d.status));
    // RT-20261126-10 (Next up 41), as the Base and Solana monitors (Next up 34): half the budget by priority (SENT /
    // PENDING confirms, then what the keeper can still act on, then last resorts at the attempts cap), the rest
    // least-recently-tried of any tier (`resumeSlice`). The first `maxResumePerTick` in store order let ten refused last
    // resorts created first — an outsider's Sybil shorts, or honest top-up-only users in a pump — hold every slot on
    // every tick, so a later account's retry and every later SENT confirm never ran.
    this.resumeTick += 1;
    // Unseen records start as tried just before this pass (the fire path just tried them) — after every record taken
    // in an earlier pass, before any taken in this one, so a stream of new records cannot keep jumping a waiting one.
    for (const c of candidates) if (!this.resumedAtTick.has(c.key)) this.resumedAtTick.set(c.key, this.resumeTick - 0.5);
    // A record whose send may still be out ranks with the confirms, as an open crossing does on Solana: a record held at the
    // attempt cap keeps its priced-out send alive from here (`maintain`), and that nonce holds every later one, other
    // accounts' included — it must not wait behind a fleet of refused last resorts (review of Next up 41, M1).
    const slice = resumeSlice(candidates, { maxAttempts: this.d.config.maxDispatchAttempts, budget: this.d.config.maxResumePerTick, isOpen: sendMayBeOut, waiting: (r) => this.waitedLast.has(r.key), isLastResort: (r) => r.rung === this.lastResortRung.id, turn: this.resumeTick, lastTried: (r) => this.resumedAtTick.get(r.key) ?? -1 });
    const live = new Set(candidates.map((c) => c.key));
    for (const k of this.resumedAtTick.keys()) if (!live.has(k)) this.resumedAtTick.delete(k);
    for (const k of this.waitedLast) if (!live.has(k)) this.waitedLast.delete(k);
    if (slice.length < candidates.length) log.info("resume budget reached — the rest wait for the next tick", { pending: candidates.length, resuming: slice.length });
    let n = 0;
    for (const rec of slice) {
      if (handle.signal.aborted) break;
      // Stamped when it is actually taken up, so a tick that stops early leaves the rest as untried.
      this.resumedAtTick.set(rec.key, this.resumeTick);
      const l = log.child({ key: rec.key, account: rec.account });
      const acct = this.d.store.getAccount(rec.account);
      // RT-20261129-12: a record whose send may still be out is never superseded by an episode end — it would leave the
      // in-flight view and the rung could fire again beside its pooled send. It runs on: `confirm` / the replay guard
      // judge (and, if need be, cancel) what is under its nonce, and a world that recovered supersedes it there.
      if (acct && acct.episode !== rec.episode && !sendMayBeOut(rec)) {
        await this.setStatus(rec, "SUPERSEDED", "episode ended before this record was resumed", l);
        continue;
      }
      if (rec.status !== "SENT") {
        if (rec.error?.includes("permanent:")) {
          // Next up 148: an observe-only refusal is the keeper process's own configuration (no key) — the operator
          // restarts with the key and the owner has nothing to re-grant, so it is paged as such, never as a grant.
          await this.setStatus(rec, "ABANDONED", rec.error, l);
          if (observeOnlyRefusal(rec.error)) {
            await this.escalate(rec.account, [observeOnlyRefusalPage(rec.key, rec.error, "KEEPER_PERPS_PRIVATE_KEY")], rec.attempts);
          } else {
            await this.escalate(rec.account, [`dispatch ${rec.key} needs the owner: ${rec.error}`], rec.attempts, "grant-misconfigured");
          }
          continue;
        }
        if (rec.attempts >= this.d.config.maxDispatchAttempts && rec.rung !== this.lastResortRung.id) {
          // (the last resort is never abandoned here: recordResult keeps it retrying and tells a person)
          // A record whose last send may still be out is not abandoned until the replay guard says that nonce has
          // settled: abandoned, it would drop out of the in-flight view (`sendMayBeOut`) with its protect unconfirmed,
          // and a more severe rung could plan beside it (review of RT-20261127-10).
          if (sendMayBeOut(rec) && this.d.dispatcher.sendSettled) {
            let settled = false;
            try {
              settled = await withDeadline(`settled ${rec.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () => this.d.dispatcher.sendSettled!(rec, handle.signal));
            } catch (e) {
              if (e instanceof AbortedError || handle.signal.aborted) throw e;
              settled = false;
            }
            if (!settled) {
              l.warn("at the attempt cap, but its last send may still be out — waiting for its nonce to settle before abandoning", { sentNonce: rec.sentNonce, attempts: rec.attempts });
              // RT-20261128-1 v5.1 (#6): held is not frozen — its send is kept alive (re-broadcast, cancelled at its nonce
              // on price evidence), so a priced-out send never holds every later nonce, another account's included.
              if (this.d.dispatcher.maintain) {
                try {
                  await withDeadline(`maintain ${rec.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () => this.d.dispatcher.maintain!(rec, handle.signal));
                } catch (e) {
                  if (e instanceof AbortedError || handle.signal.aborted) throw e;
                  l.warn("keeping a held record's send alive failed — the next tick tries again", { error: errMsg(e) });
                }
              }
              // Told when the hold starts and again each time it outlasts another `waitingEscalateS`, the cadence any
              // other long wait gets: a nonce stuck pending, or reads failing closed, must not hold in silence.
              const nowMs = this.now().getTime();
              const last = this.capWaitToldAt.get(rec.key);
              if (last === undefined || nowMs - last >= (this.d.config.waitingEscalateS ?? 600) * 1000) {
                this.capWaitToldAt.set(rec.key, nowMs);
                await this.escalate(rec.account, [`dispatch ${rec.key} reached its attempt cap with a send still out under nonce ${rec.sentNonce} — it is abandoned once that send settles: ${rec.error ?? "?"}`], rec.attempts);
              }
              continue;
            }
          }
          await this.setStatus(rec, "ABANDONED", `gave up after ${rec.attempts} attempts: ${rec.error ?? "?"}`, l);
          l.error("dispatch ABANDONED — human intervention required", { attempts: rec.attempts, lastError: rec.error });
          await this.escalate(rec.account, [`dispatch ${rec.key} abandoned: ${rec.error ?? "?"}`], rec.attempts);
          continue;
        }
      }
      let result: PerpsDispatchResult;
      try {
        result = await withDeadline(`resume ${rec.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () =>
          rec.status === "SENT" ? this.d.dispatcher.confirm(rec, handle.signal) : Promise.resolve(this.otherInFlight(rec)).then((other) => other ?? this.d.dispatcher.dispatch(this.dispatchIntent(rec, l), handle.signal))
        );
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        if (e instanceof DeadlineError) {
          this.liveAttempt.delete(rec.key);
          // Whether THIS attempt reached persistBeforeSend — consumed here as recordResult would (`rec` is the copy
          // from before it, so `sendMayBeOut(rec)` cannot see a nonce this attempt just wrote).
          const sentThisAttempt = this.persistedThisAttempt.delete(rec.key);
          this.waitedLast.delete(rec.key); // its last result was not a wait
          l.error("resumed dispatch exceeded its deadline — moving on", { error: errMsg(e) });
          // Next up 145 (L1): a dispatch that always times out is an attempt — uncounted, a PENDING record sat at the
          // top of the resume order for ever. Not for a confirm, nor while a send of this record may be out — an earlier
          // one (`sendMayBeOut`) or this attempt's own (review of 6fc3586: counted, a protect that landed was pushed to
          // the cap and ABANDONED once its nonce settled). Either way the pass moves on (`bump`: the loop progressed — a
          // record whose send is out is held in flight and judged by `confirm` / the replay guard on a later tick).
          if (rec.status !== "SENT" && !sendMayBeOut(rec) && !sentThisAttempt) {
            const attempts = rec.attempts + 1;
            const error = `resume exceeded its ${this.d.config.dispatchDeadlineMs} ms deadline`;
            try {
              await this.d.store.updateDispatch(rec.key, { attempts, error }, this.now());
            } catch (we) {
              if (we instanceof AbortedError || handle.signal.aborted) throw we;
              if (this.fatal(we)) throw we;
              l.error("bookkeeping write failed", { error: errMsg(we) });
            }
            // recordResult tells a person on the last resort's first failure and at every multiple of the cap; a count
            // made here is held to the same marks, so a timeout never steps over one (review of 6fc3586).
            if (rec.rung === this.lastResortRung.id && (attempts === 1 || attempts % this.d.config.maxDispatchAttempts === 0)) {
              await this.escalate(rec.account, [`emergency dispatch ${rec.key} failed ${attempts === 1 ? "" : `${attempts} times `}— still retrying: ${error}`], attempts);
            }
          }
          await this.stallOrQuarantine(rec, e, sentThisAttempt, l);
          handle.bump();
          continue;
        }
        result = { status: "FAILED", error: errMsg(e) };
      }
      try {
        await this.recordResult(rec, result, l, handle.signal);
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        // A FATAL store error (tampered, lock lost, the write itself failed) still stops the keeper: one that cannot
        // record what it did must not act. Only a refused RESULT is contained to its record.
        if (this.fatal(e)) throw e;
        await this.containUnrecorded(rec, result, e, l);
      }
      n++;
      handle.bump();
    }
    return n;
  }

  // ---- 2. discover -----------------------------------------------------------

  /**
   * Next up 68: the failure count resets only on a scan that reached the head (one cut short by an abort does not), and
   * a window the provider refused — read again in halves — is told once per tick: a flood, or an RPC whose limits are
   * below `chunkBlocks`.
   */
  private afterDiscovery(d: DiscoverResult, log: Logger): void {
    if (d.refused > 0) log.warn("the provider refused a factory log window — read again in halves", { refused: d.refused, first: d.firstRefused });
    if (!d.complete) return;
    if (this.discoveryFailures > 0) log.info("discovery resumed", { afterFailingTicks: this.discoveryFailures });
    this.discoveryFailures = 0;
  }

  private async discover(head: bigint, handle: TickHandle, log: Logger): Promise<DiscoverResult> {
    const cursor = this.d.store.cursor;
    const from = cursor === null ? this.d.config.discoveryFromBlock : cursor + 1n;
    if (from > head) return { registered: 0, complete: true, refused: 0, firstRefused: null };
    let registered = 0;
    const r = await this.d.discovery.scan(
      from,
      head,
      async (found, lastBlock) => {
        // Next up 110: the window's accounts and the cursor past it in ONE store write — anyone can mint accounts
        // with the factory; a re-scanned window (after a crash) skips the accounts already registered.
        const added = new Set<string>(
          await this.d.store.registerAccounts(
            found.map((f) => ({ account: f.account, owner: f.owner, discoveredAtBlock: f.blockNumber })),
            lastBlock,
            this.now()
          )
        );
        for (const f of found) {
          if (!added.has(f.account.toLowerCase())) continue;
          registered += 1;
          log.info("account discovered", { account: f.account, owner: f.owner, block: f.blockNumber.toString() });
        }
        handle.bump();
      },
      handle.signal
    );
    return { registered, complete: r.through >= head, refused: r.refused, firstRefused: r.firstRefused };
  }

  // ---- 4/5. evaluate one account -------------------------------------------

  /**
   * RT-20261127-6 (Next up 67), the Base keeper's `quarantineOrCount` (audit C-HIGH-3) ported, as on Solana: a stall on a
   * deadline is counted on the record (`stalls`) and said at warn, naming it; at `maxRecordStalls` the record is
   * quarantined (ABANDONED) and its rung re-armed for a fresh record, and a person is told (critical). A record whose send
   * may be out — SENT, a persisted nonce, or this very attempt's persist — is kept (its nonce and replay guard decide) and
   * a person is told at the cap and every `maxRecordStalls` after; a last resort that always persists then hangs is no
   * longer silent (Next up 145's note).
   */
  private async stallOrQuarantine(rec: Disp, e: DeadlineError, sentThisAttempt: boolean, l: Logger): Promise<void> {
    this.waitedLast.delete(rec.key);
    const cap = this.d.config.maxRecordStalls ?? 3; // the Base keeper's default (`agent/src/config.ts`)
    const stored = this.d.store.listDispatches({ account: rec.account }).find((d) => d.key === rec.key) ?? rec;
    const stalls = (stored.stalls ?? 0) + 1;
    const what = `dispatch ${rec.key} (rung ${rec.rung}) stalled — ${e.message}`;
    const write = async (patch: Partial<Disp>) => {
      try {
        await this.d.store.updateDispatch(rec.key, patch, this.now());
      } catch (we) {
        if (this.fatal(we)) throw we;
        l.error("bookkeeping write failed", { error: errMsg(we) });
      }
    };
    if (stalls < cap) {
      await write({ stalls });
      await this.emit({ kind: "escalation", severity: "warn", account: rec.account, key: rec.key, rung: rec.rung, reasons: [`${what} (${stalls}/${cap})`] });
      return;
    }
    if (sendMayBeOut(stored) || sentThisAttempt || stored.sentNonce !== undefined) {
      await write({ stalls });
      if (stalls % cap === 0) await this.escalate(rec.account, [`${what} — ${stalls} times, with a send that may be out (nonce ${stored.sentNonce ?? "this attempt's"}); kept until it settles`], stalls);
      return;
    }
    try {
      await this.d.store.mutate((s) => {
        const d = s.dispatches.find((x) => x.key === rec.key);
        if (d) {
          d.status = "ABANDONED";
          d.stalls = stalls;
          d.error = `quarantined after ${stalls} stalls: ${e.message}`;
          d.updatedAt = this.now().toISOString();
        }
        const a = s.accounts.find((x) => x.account === rec.account);
        if (a) a.ladder = { fired: a.ladder.fired.filter((id) => id !== rec.rung) };
      });
    } catch (we) {
      if (this.fatal(we)) throw we;
      l.error("quarantine write failed", { error: errMsg(we) });
    }
    await this.escalate(rec.account, [`${what} — quarantined after ${stalls} stalls; rung ${rec.rung} re-armed for a fresh record`], stalls);
  }

  private async evaluateOne(rec: Rec, head: { number: bigint; timestamp: bigint; hostAtReadS: number }, handle: TickHandle, log: Logger): Promise<PerpsAccountOutcome> {
    const l = log.child({ account: rec.account });
    const nowIso = this.now().toISOString();
    let valuation: PerpsValuation;
    let entry: PerpsEntry | null = null;
    try {
      const snap = await this.d.reader.snapshot(rec.account, head, handle.signal);
      entry = snap.entry;
      valuation = evaluatePerps(snap, this.d.valuationParams, head.hostAtReadS);
    } catch (e) {
      if (e instanceof AbortedError || handle.signal.aborted) throw e;
      valuation = { kind: "UNKNOWN", reasons: [`read failed: ${errMsg(e)}`] };
    }
    handle.bump();

    if (valuation.kind === "UNKNOWN") {
      const streak = rec.unknownStreak + 1;
      l.warn("valuation UNKNOWN — fail closed, no action", { reasons: valuation.reasons, streak });
      await this.bookkeep(rec.account, { lastValuation: "UNKNOWN", unknownStreak: streak, lastEvaluatedAt: nowIso, lastReasons: valuation.reasons }, l, rec);
      if (streak >= this.d.config.unknownEscalationStreak) await this.escalate(rec.account, valuation.reasons, streak);
      return { account: rec.account, valuation: "UNKNOWN", hf: null, distanceBps: null, fired: null, dispatch: null };
    }

    if (valuation.kind === "OK") await this.checkGrant(rec, head, handle, l);
    if (valuation.kind === "OK") await this.tellCautions(rec.account, valuation.cautions, l);

    // A short with no position is "no debt": everything re-arms. The store's kind for that is NO_DEBT, which the hot/cold
    // schedule also uses for the cold class (NO_ZEC_POSITION: no ZEC position, other notional — RT-20261203-3).
    const storeKind = valuation.kind === "OK" ? "OK" : "NO_DEBT";
    const hf = valuation.kind === "OK" ? valuation.hf : Number.POSITIVE_INFINITY;
    const distanceBps = valuation.kind === "OK" ? valuation.distanceBps : null;
    const { ladder, entryHf } = this.resolveLadder(valuation.kind === "OK" ? valuation.entry : entry);
    const { ladder: startState, refires, rearmedIds } = await this.reArmIneffective(rec, hf, l, ladder);
    const step = stepLadder(ladder, startState, hf);

    if (!step.fire) {
      const patch: Partial<Rec> = { ladder: step.next, lastHf: Number.isFinite(hf) ? hf : null, lastValuation: storeKind, lastEvaluatedAt: nowIso, unknownStreak: 0, rungRefires: refires, entryHf };
      // The refire bound is per episode (Base audit C-MED-2): carried over, a rung capped once stayed capped
      // in every later episode and an unfilled de-risk stopped re-arming for good (PK-9).
      if (step.episodeEnded) {
        patch.episode = null;
        patch.rungRefires = {};
      }
      if (step.rearmed.length) l.info("rungs re-armed", { rungs: step.rearmed.map((r) => r.id), hf });
      if (step.episodeEnded) l.info("episode ended — the short is clear of every rung", { episode: rec.episode });
      await this.bookkeep(rec.account, patch, l, rec);
      return { account: rec.account, valuation: valuation.kind, hf: Number.isFinite(hf) ? hf : null, distanceBps, fired: null, dispatch: null };
    }

    if (valuation.kind !== "OK") throw new Error("invariant: rung fired without an OK valuation");
    const fire = step.fire;
    if (handle.signal.aborted) throw new AbortedError(`evaluate ${rec.account}`, handle.signal.reason);
    let record: Disp;
    try {
      record = await this.d.store.mutate((s) => {
        const a = s.accounts.find((x) => x.account === rec.account);
        if (!a) throw new Error(`account ${rec.account} vanished from store`);
        if (step.episodeStarted || a.episode === null) {
          s.counters.episode += 1;
          a.episode = s.counters.episode;
        }
        s.counters.dispatchSeq += 1;
        const seq = s.counters.dispatchSeq;
        const key = `${rec.account}:${a.episode}:${seq}:${fire.action}`;
        if (s.dispatches.some((d) => d.key === key)) throw new DuplicateIdError("dispatch", key);
        // A milder fire never supersedes a more severe unfinished record: with the last resort kept alive (PK-1)
        // and milder rungs re-armed by PK-3, a derisk fire used to replace a live emergency record and latch the
        // last resort for the episode with no one told (RV-state-1).
        const sev = new Map(ladder.map((r) => [r.id, r.severity]));
        const firing = sev.get(fire.id) ?? Number.POSITIVE_INFINITY;
        for (const d of s.dispatches) {
          if (d.account === rec.account && RESUMABLE.has(d.status) && !sendMayBeOut(d) && (sev.get(d.rung) ?? Number.NEGATIVE_INFINITY) <= firing) {
            d.status = "SUPERSEDED";
            d.error = `superseded by ${key}`;
            d.updatedAt = nowIso;
          }
        }
        const d: Disp = { key, account: rec.account, episode: a.episode, seq, action: fire.action, rung: fire.id, hf: valuation.hf, status: "PENDING", attempts: 0, createdAt: nowIso, updatedAt: nowIso, disarmHf: fire.disarmHf };
        s.dispatches.push(d);
        a.ladder = step.next;
        a.entryHf = entryHf;
        a.lastHf = valuation.hf;
        a.lastValuation = "OK";
        a.lastEvaluatedAt = nowIso;
        a.unknownStreak = 0;
        a.rungRefires = refires;
        return structuredClone(d);
      });
    } catch (e) {
      l.error("STORE WRITE FAILED BEFORE DISPATCH — refusing to act without an idempotency record", { rung: fire.id, hf: valuation.hf, error: errMsg(e) });
      await this.escalate(rec.account, [`store write failed before dispatch: ${errMsg(e)}`], 0, "store-failure");
      this.fatal(e);
      return { account: rec.account, valuation: "OK", hf: valuation.hf, distanceBps, fired: fire.id, dispatch: null, error: errMsg(e) };
    }

    const markUsd = Number(valuation.markRaw) / 10 ** perpPxDecimals(valuation.szDecimals);
    const distancePct = (valuation.distanceBps / 100).toFixed(2);
    l.warn("rung fired", { rung: fire.id, action: fire.action, hf: valuation.hf, distanceBps: valuation.distanceBps, episode: record.episode, key: record.key, crossed: step.crossed.map((r) => r.id), rearmedFirst: rearmedIds, size: valuation.size.toString(), accountValueE6: valuation.accountValueE6.toString(), spotE6: valuation.spotE6.toString(), markUsd });
    await this.emit({
      kind: "rung-fired",
      severity: fire.id === this.lastResortRung.id ? "critical" : "warn",
      account: rec.account,
      owner: rec.owner,
      rung: fire.id,
      action: fire.action,
      hf: valuation.hf,
      key: record.key,
      detail: { episode: record.episode, distancePct, markUsd, copy: `your short is ${distancePct} % from liquidation; ZEC is at $${markUsd.toFixed(2)}` },
    });

    let result: PerpsDispatchResult;
    try {
      const other = this.otherInFlight(record);
      result = other
        ? other
        : await withDeadline(`dispatch ${record.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () =>
            this.d.dispatcher.dispatch(this.dispatchIntent(record, l), handle.signal)
          );
    } catch (e) {
      if (e instanceof AbortedError || handle.signal.aborted) throw e;
      if (e instanceof DeadlineError) {
        this.liveAttempt.delete(record.key);
        // This attempt is over: its mark (if it persisted) must not be read as the resume attempt's. The stored nonce
        // keeps the record in flight (`sendMayBeOut`) from here.
        const sentThisAttempt = this.persistedThisAttempt.delete(record.key);
        l.error("dispatch exceeded its deadline — left for the resume path", { error: errMsg(e) });
        await this.stallOrQuarantine(record, e, sentThisAttempt, l);
        handle.bump();
        return { account: rec.account, valuation: "OK", hf: valuation.hf, distanceBps, fired: fire.id, dispatch: null, error: errMsg(e) };
      }
      result = { status: "FAILED", error: errMsg(e) };
    }
    handle.bump();
    await this.recordResult(record, result, l, handle.signal);
    return { account: rec.account, valuation: "OK", hf: valuation.hf, distanceBps, fired: fire.id, dispatch: result };
  }

  /**
   * A rung whose action CONFIRMED but did not clear it re-arms, bounded per rung (Base audit C-MED-2). On
   * this chain that is the ordinary case for an IOC the book did not fill (design §5): the dispatcher
   * confirms it and says so, and this is what re-plans it. When the cap is reached on a rung that is not the
   * last resort, the owner is told once; the last-resort rung never gives up.
   */
  private async reArmIneffective(rec: Rec, hf: number, l: Logger, ladder: readonly LadderRung[]): Promise<{ ladder: LadderState; refires: Record<string, number>; rearmedIds: string[] }> {
    const refires: Record<string, number> = { ...(rec.rungRefires ?? {}) };
    const rearmedIds: string[] = [];
    const live = this.d.store.listDispatches({ account: rec.account }).filter((d) => d.status === "PENDING" || sendMayBeOut(d));
    // RT-20261128-1, rule 4: with another protect in flight only the last resort may re-arm (its send replaces that
    // one at its nonce); nothing re-arms beside a last-resort record that is itself in flight.
    if (live.some((d) => d.rung === this.lastResortRung.id)) return { ladder: rec.ladder, refires, rearmedIds };
    const onlyLastResort = live.length > 0;
    const fired = [...rec.ladder.fired];
    // The most severe rung with a live (retrying) record this episode: nothing milder re-arms beside it (RV-state-1).
    const sev = new Map(ladder.map((r) => [r.id, r.severity]));
    const liveSeverity = Math.max(
      Number.NEGATIVE_INFINITY,
      ...this.d.store
        .listDispatches({ account: rec.account })
        .filter((d) => d.episode === rec.episode && RESUMABLE.has(d.status))
        .map((d) => sev.get(d.rung) ?? Number.NEGATIVE_INFINITY)
    );
    for (const rung of ladder) {
      if (!fired.includes(rung.id) || !(hf < rung.hf)) continue;
      if (onlyLastResort && rung.id !== this.lastResortRung.id) continue;
      if (rung.severity < liveSeverity) continue;
      const last = this.d.store
        .listDispatches({ account: rec.account })
        .filter((d) => d.rung === rung.id && d.episode === rec.episode)
        .sort((a, b) => b.seq - a.seq)[0];
      if (!last) continue;
      if (last.status === "SUPERSEDED" && PerpsMonitor.supersededByWorld(last)) {
        // The venue (or the dispatcher's pre-check) said the rung was not crossed at chain time — HF had come
        // back inside the hysteresis band. The ladder kept the rung fired, and only a CONFIRMED record re-armed,
        // so when HF fell under the trigger again nothing was sent: at the emergency rung, no close before
        // liquidation (PK-3). No action was taken, so it is not an ineffective action: not counted as a refire.
        fired.splice(fired.indexOf(rung.id), 1);
        rearmedIds.push(rung.id);
        l.warn("rung re-armed: its last dispatch found it not crossed at chain time, and it is crossed now", { rung: rung.id, hf, lastNote: last.error });
        continue;
      }
      if ((last.status === "REFUSED" || last.status === "ABANDONED") && this.d.dispatcher.mode === "keeper" && (last.error ?? "").includes("observe-only mode")) {
        // Refused by an observe-only process that ran before this keeper (K-8): no action was ever taken, and the
        // keeper can take it now. Not a refire.
        fired.splice(fired.indexOf(rung.id), 1);
        rearmedIds.push(rung.id);
        l.warn("rung re-armed: an observe-only process refused it, and this process is a keeper", { rung: rung.id, hf });
        continue;
      }
      if (last.status !== "CONFIRMED") continue;
      const n = refires[rung.id] ?? 0;
      if (n >= this.d.config.maxRungRefires) {
        if (rung.id === this.lastResortRung.id) {
          l.warn("last-resort rung re-armed beyond the refire cap — the position is still below it", { rung: rung.id, hf });
        } else {
          if (n === this.d.config.maxRungRefires) {
            refires[rung.id] = n + 1; // told once
            await this.escalate(rec.account, [`rung ${rung.id} re-fired ${n} times without clearing (${last.error ?? "no note"}) — it stays fired; only the owner can change the position or the grant`], n);
          }
          continue;
        }
      }
      refires[rung.id] = n + 1;
      fired.splice(fired.indexOf(rung.id), 1);
      rearmedIds.push(rung.id);
      l.warn("rung re-armed: its confirmed action did not clear it", { rung: rung.id, hf, refires: refires[rung.id], lastNote: last.error });
    }
    return { ladder: { fired }, refires, rearmedIds };
  }

  /** Everything a dispatch is handed, built ONE way for the fire path and the resume path alike (AUDIT-2026-09-25 CC-2's rule). */
  private dispatchIntent(record: Disp, l: Logger): PerpsDispatchIntent {
    // One live attempt per record (Next up 0, review of 31d5473): a dispatch the monitor's deadline gave up on keeps
    // running on the tick's signal (ending a tick does not abort it). Its persist is refused once a newer attempt
    // began or its deadline retired it, and when the stored record is no longer one a send may be made for — so it
    // never writes a nonce onto, or broadcasts for, a record a later attempt has recorded or ABANDONED.
    const attempt = Symbol(record.key);
    this.liveAttempt.set(record.key, attempt);
    return {
      record,
      replaceInFlight: record.rung === this.lastResortRung.id,
      sendByMs: this.now().getTime() + this.d.config.dispatchDeadlineMs,
      persistBeforeSend: async ({ nonce, perp }) => {
        await this.d.store.mutate((s) => {
          // checked inside the write, so the check and the write are one step in the store's queue
          if (this.liveAttempt.get(record.key) !== attempt) throw new Error(`attempt retired (its deadline passed or a newer attempt of ${record.key} began) — not sent`);
          const d = s.dispatches.find((x) => x.key === record.key);
          if (!d) throw new Error(`dispatch ${record.key} vanished`);
          if (d.status === "SENT" || !RESUMABLE.has(d.status)) throw new Error(`dispatch ${record.key} is ${d.status} — not sent`);
          d.sentNonce = nonce;
          d.perp = perp;
          d.updatedAt = this.now().toISOString();
          // Marked in the same step as the nonce, while the attempt is checked live — not after the disk write: a
          // deadline that fires mid-write must see this attempt as sending (it does send once the write resolves), and
          // a mark added after its attempt was retired would be read as the NEXT attempt's (second review of 145).
          this.persistedThisAttempt.add(record.key);
        });
      },
      onGrantRead: (g) => {
        void this.warnExpiry(record.account, g, l).catch(() => undefined);
        void this.bookkeep(record.account, { grant: { target: this.d.reader.venue, selector: `protect rungs:${g.allowedRungs.toString(2)}${g.live ? "" : ` (${g.why})`}`, active: g.live, allowCallback: true, expiry: g.expiry, checkedAt: this.now().toISOString() } }, l);
      },
    };
  }

  /**
   * The keeper's standing grant check (K-7), at most every `grantCheckEveryS` per account holding a short: the
   * grants read as `protect` will judge them. A grant that is not live — never given to this key, revoked,
   * expired, a stale epoch — is told to a person when it is first seen not live, and a live one nearing its
   * expiry once per expiry. A failed read is logged and retried on the next tick; it never stops the ladder.
   */
  private async checkGrant(rec: Rec, head: { number: bigint; timestamp: bigint }, handle: TickHandle, l: Logger): Promise<void> {
    const grantFor = this.d.dispatcher.grantFor?.bind(this.d.dispatcher);
    if (!grantFor) return;
    const nowS = Math.floor(this.now().getTime() / 1000);
    const prev = rec.grant;
    const every = this.d.config.grantCheckEveryS ?? 3_600;
    if (prev && nowS - Math.floor(Date.parse(prev.checkedAt) / 1000) < every) return;
    let g: Awaited<ReturnType<NonNullable<PerpsDispatcher["grantFor"]>>>;
    try {
      g = await grantFor(rec.account, head, handle.signal);
    } catch (e) {
      if (e instanceof AbortedError || handle.signal.aborted) throw e;
      l.warn("grant check failed — retried next tick", { error: errMsg(e) });
      return;
    }
    handle.bump();
    await this.bookkeep(rec.account, { grant: { target: this.d.reader.venue, selector: `protect rungs:${g.allowedRungs.toString(2)}${g.live ? "" : ` (${g.why})`}`, active: g.live, allowCallback: true, expiry: g.expiry, checkedAt: this.now().toISOString() } }, l);
    if (!g.live) {
      if (!prev || prev.active) await this.escalate(rec.account, [`the keeper cannot protect this short: ${g.why} — only the owner can re-grant`], 0, "grant-misconfigured");
      return;
    }
    await this.warnExpiry(rec.account, g, l);
  }

  /**
   * RT-20261126-10 (Next up 41): the resume pass each record was last taken up in — the least-recently-tried order. In
   * memory: a restart starts every record afresh, half a pass back.
   */
  private readonly resumedAtTick = new Map<string, number>();
  /** Next up 145: records whose LAST result was a wait — ranked below every failing record by the resume pass. */
  private readonly waitedLast = new Set<string>();
  /** Records an observe-only process left for a keeper, already told (Next up 148: once, not every tick). */
  private readonly leftForKeeperTold = new Set<string>();
  private resumeTick = 0;
  /** Accounts and expiries told this process, set before the first await so two readers cannot both tell. */
  private readonly expiryTold = new Set<string>();
  /** Records whose unrecordable result a person has already been told about (RT-20261127-10). */
  private readonly unrecordedTold = new Set<string>();
  /** When a person was last told that a record is held at the attempt cap while its send settles (RT-20261127-10 review). */
  private readonly capWaitToldAt = new Map<string, number>();
  /** Records whose persistBeforeSend ran during the attempt now being recorded (consumed by recordResult). */
  private readonly persistedThisAttempt = new Set<string>();
  /** The one attempt per record whose persistBeforeSend may still write a nonce and let a send go out. */
  private readonly liveAttempt = new Map<string, symbol>();

  /**
   * A live grant inside `grantExpiryWarnS` of its expiry is told to a person once per expiry (K-7), from either
   * grant read — the standing check or a dispatch's. The dispatch's read also resets the check's clock, so while
   * rungs keep firing only it sees the grant (RK-grant-1). Persisted, so a restart does not tell again.
   */
  private async warnExpiry(account: Address, g: { live: boolean; expiry: number }, l: Logger): Promise<void> {
    if (!g.live) return;
    const left = g.expiry - Math.floor(this.now().getTime() / 1000);
    if (left > (this.d.config.grantExpiryWarnS ?? 72 * 3_600)) return;
    const key = `${account}:${g.expiry}`;
    if (this.expiryTold.has(key) || this.d.store.getAccount(account)?.grantExpiryToldFor === g.expiry) return;
    this.expiryTold.add(key);
    await this.escalate(account, [`the keeper's grant for this short expires in ${Math.max(0, Math.floor(left / 3_600))} h — after that nothing protects it until the owner re-grants`], 0, "grant-misconfigured");
    await this.bookkeep(account, { grantExpiryToldFor: g.expiry }, l);
  }

  /** SUPERSEDED because the world moved (not crossed, already above the disarm, no position) — not by a newer record or an ended episode. */
  static supersededByWorld(d: Disp): boolean {
    const e = d.error ?? "";
    return !e.startsWith("superseded by ") && !e.startsWith("episode ended");
  }

  /**
   * Another protect for this account was broadcast and has not been judged (SENT): planning a second against a
   * snapshot that send has not changed counts the reserve twice and charges budget for a top-up HyperCore then
   * rejects (PK-8). Wait — not an attempt — until `confirm` has judged it.
   */
  private otherInFlight(rec: Disp): PerpsDispatchResult | null {
    if (rec.action === "notify") return null;
    // RT-20261128-1, rule 4: the last resort is never held behind another protect — the dispatcher replaces that send
    // at its own nonce (`replaceInFlight`), so the two can never both mine.
    if (rec.rung === this.lastResortRung.id) return null;
    const other = this.d.store.listDispatches({ account: rec.account }).find((d) => d.key !== rec.key && sendMayBeOut(d));
    return other ? { status: "FAILED", waiting: true, error: `another protect for this account is in flight (${other.key}) — waiting for it to be judged before planning this one` } : null;
  }

  private async setStatus(rec: Disp, status: "SUPERSEDED" | "ABANDONED", error: string, l: Logger): Promise<void> {
    await this.d.store.mutate((s) => {
      const d = s.dispatches.find((x) => x.key === rec.key);
      if (!d) return;
      d.status = status;
      d.error = error;
      d.updatedAt = this.now().toISOString();
    });
    l.info(`dispatch ${status.toLowerCase()}`, { error });
  }

  /**
   * RT-20261127-10: a result the store refuses (a hash its codec rejects, any field that fails validation) is contained
   * to THAT record — it used to throw out of the resume loop, reject the tick and exit the keeper, and every restart
   * resumed the same record first. In-flight state is judged from the RESULT as well as the record (fresh-eyes
   * review):
   *  - a record that was SENT stays SENT: confirmed again, never re-sent;
   *  - any other record becomes FAILED and is charged one attempt, a send the result reports out included, so the
   *    existing cap bounds the re-sends (an uncharged out-send re-sent for ever once its nonce settled). A send that
   *    may be out keeps its `sentNonce`, so `sendMayBeOut` holds it in flight and the replay guard waits for it, and
   *    the cap does not ABANDON it until `sendSettled` says that nonce has settled.
   * A person is told the first time, and then at recordResult's last-resort cadence (attempt 1, then every
   * `maxDispatchAttempts`), so a last-resort rung the cap never abandons is not retried in silence.
   */
  private async containUnrecorded(rec: Disp, result: PerpsDispatchResult, e: unknown, l: Logger): Promise<void> {
    const hash = "txHash" in result ? result.txHash : undefined;
    const msg = `could not record the result${hash ? ` (hash ${String(hash)})` : ""}: ${errMsg(e)}`;
    l.error("the dispatch result could not be recorded — contained to this record", { error: errMsg(e), result: result.status });
    let charged: number | null = null;
    try {
      await this.d.store.mutate((s) => {
        const d = s.dispatches.find((x) => x.key === rec.key);
        if (!d) return;
        d.error = msg;
        d.updatedAt = this.now().toISOString();
        if (rec.status === "SENT") return;
        d.status = "FAILED";
        d.attempts = rec.attempts + 1;
        charged = d.attempts;
      });
    } catch (e2) {
      if (this.fatal(e2)) throw e2;
      l.error("the containment write failed too — the record is left as it was", { error: errMsg(e2) });
    }
    const n = charged as number | null;
    const cadence = n !== null && (n === 1 || n % this.d.config.maxDispatchAttempts === 0);
    if (cadence || !this.unrecordedTold.has(rec.key)) {
      this.unrecordedTold.add(rec.key);
      try {
        await this.escalate(rec.account, [`dispatch ${rec.key}: ${msg}`], n ?? rec.attempts);
      } catch (e3) {
        l.error("escalation of an unrecorded result failed", { error: errMsg(e3) });
      }
    }
  }


  private async recordResult(rec: Disp, result: PerpsDispatchResult, l: Logger, signal?: AbortSignal): Promise<void> {
    // Whether THIS attempt reached persistBeforeSend, i.e. may have broadcast — consumed here, once per attempt.
    const sentThisAttempt = this.persistedThisAttempt.delete(rec.key);
    this.liveAttempt.delete(rec.key); // this attempt is over: nothing it left running may send for it now
    // Next up 148: an observe-only process's answer about a keeper's work changes nothing on the record — its status,
    // error and attempts stay as the keeper left them. A person hears AT ONCE that it is held for a keeper (once per
    // record, as the Solana monitor does), not the generic 600 s wait page later.
    if (
      (result.status === "SENT" && result.note === OBSERVE_ONLY_SENT_NOTE) ||
      (result.status === "FAILED" && result.waiting === true && !result.permanent && result.error === OBSERVE_ONLY_LEFT_FOR_KEEPER)
    ) {
      await this.d.store.updateDispatch(rec.key, {}, this.now());
      l.info("left for a keeper-mode process", { key: rec.key, status: rec.status });
      if (!this.leftForKeeperTold.has(rec.key)) {
        this.leftForKeeperTold.add(rec.key);
        await this.escalate(
          rec.account,
          [`this process holds no KEEPER_PERPS_PRIVATE_KEY, so dispatch ${rec.key} (${rec.rung}) — started or already tried by a keeper-mode process — is held for a keeper; restart the keeper with the key to finish it`],
          rec.attempts
        );
      }
      return;
    }
    const nowIso = this.now().toISOString();
    // A wait that only time clears is retried but is not an attempt (the Base keeper's rule, PK-1): counted, a
    // record whose own send was still settling was ABANDONED with that send in flight and nobody confirming it.
    const waiting = result.status === "FAILED" && result.waiting === true && !result.permanent;
    // Next up 145: a wait ranks below every failing record in the resume pass.
    if (waiting) this.waitedLast.add(rec.key);
    else this.waitedLast.delete(rec.key);
    // A SENT record re-confirmed (no receipt yet, or the CoreWriter delay still running) made no new attempt:
    // counted, a send that sat a few ticks was ABANDONED the moment confirm found it dropped (RV-state-3).
    const reconfirm = rec.status === "SENT" && result.status === "SENT";
    const attempts = waiting || reconfirm ? rec.attempts : rec.attempts + 1;
    const isLastResort = rec.rung === this.lastResortRung.id;
    const hash = "txHash" in result ? result.txHash : undefined;
    const patch: Partial<Disp> = { attempts, updatedAt: nowIso, txHash: hash ?? rec.txHash };
    let escalation: string | null = null;
    // At the cap with a send that may be out (the STORED record's nonce — persistBeforeSend writes it after `rec` was
    // copied): ask the replay guard now. Settled, it is abandoned in this same tick; a nonce left from an earlier
    // attempt no longer holds the record (and every other protect for the account) one more tick. Not settled, or
    // unreadable, it is held FAILED for the resume path's cap (review of RT-20261127-10).
    const capNonce = attempts >= this.d.config.maxDispatchAttempts && !isLastResort && !waiting ? sendNonceOf(this.d.store, rec) : undefined;
    let holdAtCap = capNonce !== undefined;
    // Asked inline only when THIS attempt never reached persistBeforeSend (so it broadcast nothing) and the result is a
    // retryable failure. A send this attempt just made — a new nonce, or a replay pinned to the same one — may have
    // timed out and not be visible at the node yet — "never reached the node" would abandon it moments before it lands, and a deeper rung
    // would then send beside it (review of dc8c5f5). That case is held, and the resume path's cap asks a tick later.
    const retryable = (result.status === "FAILED" || result.status === "REFUSED" || result.status === "LOGGED_ONLY") && !("permanent" in result && result.permanent);
    if (capNonce !== undefined && !sentThisAttempt && retryable && this.d.dispatcher.sendSettled) {
      try {
        holdAtCap = !(await withDeadline(`settled ${rec.key}`, this.d.config.dispatchDeadlineMs, signal, () => this.d.dispatcher.sendSettled!({ ...rec, sentNonce: capNonce }, signal)));
      } catch (e) {
        if (e instanceof AbortedError || signal?.aborted) throw e;
        holdAtCap = true;
      }
    }
    switch (result.status) {
      case "NOTIFIED":
      case "CONFIRMED":
      case "SENT":
      case "SUPERSEDED":
        patch.status = result.status;
        patch.error = "reason" in result ? result.reason : "note" in result ? result.note : undefined;
        break;
      case "LOGGED_ONLY":
      case "FAILED":
      case "REFUSED": {
        const msg = "error" in result ? result.error : result.reason;
        if (result.status === "REFUSED" && result.permanent) {
          patch.status = "REFUSED";
          patch.error = `permanent: ${msg}`;
          // Next up 148: an observe-only refusal is the keeper's own configuration (no key), not the owner's grant.
          escalation = observeOnlyRefusal(msg) ? observeOnlyRefusalPage(rec.key, msg, "KEEPER_PERPS_PRIVATE_KEY") : `keeper refused permanently: ${msg}`;
        } else if (result.status === "FAILED" && result.permanent) {
          patch.status = "ABANDONED";
          patch.error = `permanent: ${msg}`;
          escalation = `dispatch abandoned — retrying cannot fix this: ${msg}`;
        } else if (holdAtCap) {
          // At the cap, but a send of this record may still be out (the STORED record carries the nonce
          // persistBeforeSend wrote — `rec` is the copy from before the send): it stays FAILED, so `sendMayBeOut`
          // keeps it in flight, and the resume path's cap abandons it only once `sendSettled` says that nonce
          // settled. Abandoned here, it dropped out of the in-flight view with its protect unconfirmed and a
          // deeper rung planned beside it (third review of RT-20261127-10).
          patch.status = result.status;
          patch.error = `${msg} (at the attempt cap; abandoned once the send under nonce ${capNonce} settles)`;
        } else if (attempts >= this.d.config.maxDispatchAttempts && !isLastResort && !waiting) {
          patch.status = "ABANDONED";
          patch.error = `after ${attempts} attempts: ${msg}`;
          escalation = `dispatch abandoned after ${attempts} attempts: ${msg}`;
        } else {
          // The last resort is never abandoned while the account is below it (Base C-MED-4, carried here in
          // PK-1): ABANDONED is not resumable and only a CONFIRMED record re-arms, so abandoning it ended
          // protection for the episode — a budget that refilled a period later was never used. It keeps
          // retrying, and a person is told on its first failure and every time it reaches the cap again.
          if (isLastResort && !waiting && (attempts === 1 || attempts % this.d.config.maxDispatchAttempts === 0)) {
            escalation = `emergency dispatch ${rec.key} failed ${attempts === 1 ? "" : `${attempts} times `}— still retrying: ${msg}`;
          }
          patch.status = result.status;
          patch.error = msg;
        }
        break;
      }
    }
    // Neither a wait nor an unmined send is capped, so neither may be silent. Measured from when THIS wait
    // began (not the record's creation: a last resort can live long before it starts to wait), and a person is
    // told each time it outlasts another `waitingEscalateS` (RV-state-4 / RV-send-4).
    const unmined = result.status === "SENT" && (result.note === "no receipt yet" || result.note === OBSERVE_ONLY_SENT_NOTE);
    if (waiting || unmined) {
      const since = rec.waitingSince ?? nowIso;
      patch.waitingSince = since;
      const limit = this.d.config.waitingEscalateS ?? 600;
      const waitedS = Math.floor((Date.parse(nowIso) - Date.parse(since)) / 1000);
      const beforeS = rec.waitingSince ? Math.floor((Date.parse(rec.updatedAt) - Date.parse(since)) / 1000) : -1;
      if (!escalation && Math.floor(waitedS / limit) > Math.max(0, Math.floor(beforeS / limit)) && waitedS >= limit) {
        escalation = unmined ? `transaction ${hash ?? rec.txHash} for ${rec.key} has had no receipt for ${waitedS} s — the protect may never land` : `dispatch ${rec.key} has waited ${waitedS} s: ${(result as { error: string }).error}`;
      }
    } else {
      patch.waitingSince = undefined;
    }
    await this.d.store.mutate((s) => {
      const d = s.dispatches.find((x) => x.key === rec.key);
      if (!d) throw new Error(`dispatch ${rec.key} vanished`);
      Object.assign(d, patch);
    });
    const level = result.status === "CONFIRMED" || result.status === "NOTIFIED" ? "info" : "warn";
    l[level](`dispatch ${result.status}`, { key: rec.key, rung: rec.rung, action: rec.action, attempts, txHash: hash, detail: patch.error });
    await this.emit({ kind: "dispatch", severity: escalation ? "critical" : result.status === "CONFIRMED" ? "info" : "warn", account: rec.account, rung: rec.rung, action: rec.action, hf: rec.hf, status: patch.status, key: rec.key, txHash: hash, reasons: patch.error ? [patch.error] : undefined });
    // An observe-only refusal is the keeper's own configuration, never the owner's grant (Next up 148).
    if (escalation) await this.escalate(rec.account, [escalation], attempts, result.status === "REFUSED" && !observeOnlyRefusal(patch.error) ? "grant-misconfigured" : "escalation");
  }

  /**
   * Queue an account's bookkeeping for the tick's one store write (Next up 110): each used to rewrite the whole store,
   * once per account per tick, so minted accounts cost a write each, every tick. A patch that changes nothing but
   * `lastEvaluatedAt` is not written. Dispatch records are never queued. A crash before the flush loses only this
   * tick's re-arm / streak bookkeeping, which the next tick recomputes from what it reads.
   */
  private async bookkeep(account: Address, patch: Partial<Omit<Rec, "account" | "owner">>, l: Logger, current?: Rec): Promise<void> {
    if (current && !changes(current, patch)) return;
    if (!this.inTick) {
      try {
        await this.d.store.updateAccount(account, patch);
      } catch (e) {
        if (this.fatal(e)) throw e;
        l.error("bookkeeping write failed", { error: errMsg(e) });
      }
      return;
    }
    this.pendingBook.set(account, { ...(this.pendingBook.get(account) ?? {}), ...patch });
  }

  /** The tick's queued bookkeeping in one store write; false when it could not be written. */
  private async flushBookkeeping(log: Logger): Promise<boolean> {
    if (this.pendingBook.size === 0) return true;
    const patches = [...this.pendingBook].map(([account, patch]) => ({ account, patch }));
    this.pendingBook = new Map();
    try {
      await this.d.store.updateAccounts(patches);
      return true;
    } catch (e) {
      if (this.fatal(e)) throw e;
      log.error("bookkeeping write failed", { accounts: patches.length, error: errMsg(e) });
      return false;
    }
  }
}
