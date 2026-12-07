import { ladderFor, MIN_LADDER_ENTRY_HF } from "@zyo/shared";
import { OBSERVE_ONLY_LEFT_FOR_KEEPER, OBSERVE_ONLY_SENT_NOTE, observeOnlyRefusal, observeOnlyRefusalPage, refusedByObserveOnly } from "../dispatch/observeOnly.js";
import { KEEPER_TWAP_WINDOW_S, type Dispatcher, type DispatchResult, type PersistSentVersions } from "../dispatch/types.js";
import { stepLadder, validateLadder, type LadderRung, type LadderState } from "../engine/ladder.js";
import { type Valuation } from "../engine/valuation.js";
import type { Logger } from "../log.js";
import { eventNow, type KeeperEvent, type Notifier } from "../notify/notifier.js";
import type { AccountValuation } from "../engine/venueValuation.js";
import { readTickContexts, valueAccount, type TickContexts } from "../services/accountValuer.js";
import type { AaveReader } from "../services/chain.js";
import { discoveryFailurePage, type AccountDiscovery, type DiscoverResult } from "../services/discovery.js";
import type { LpMintScanner } from "../services/lpMints.js";
import type { EntryHfReader } from "../services/entryHf.js";
import { isKnownRefusal, type GuardCheck } from "../services/entryGuard.js";
import { AbortedError, DeadlineError, mapBounded, withDeadline } from "../services/deadline.js";
import type { VenueReader } from "../services/venues.js";
import { DuplicateIdError, isFatalStoreError, KeeperStore, type AccountRecord, type DispatchRecord } from "../store/keeperStore.js";
import type { SentVersionRecord, VenueBook } from "../store/keeperStore.js";
import type { Address } from "../types/evm.js";
import type { TickHandle } from "../watchdog.js";
import { changes, DEFAULT_COLD_PER_TICK, HotColdState, scheduleAccounts } from "./hotCold.js";
import { lastResortEscalationDue, resumeSlice } from "./resumeOrder.js";
import { ladderOf } from "../dispatch/ladderNow.js";

export { DEFAULT_COLD_PER_TICK, rotate, scheduleAccounts } from "./hotCold.js";

/**
 * A FAILED record's error that means its own send is unmined: dropped or replaced (Next up 40), or still in the pool by
 * the replay guard (RT-20261126-33). The unmined-send clock runs on across them.
 */
const UNMINED_WAIT = /^(dropped|replaced):|is still unmined/;

/** Seconds between last-resort re-arms past the refire cap (Next up 114). A keeper policy number, not a chain fact. */
export const DEFAULT_LAST_RESORT_RETRY_S = 120;
/**
 * RT-20261203-4: how many past-cap last-resort refires one account may have in one episode, in total. With the first
 * send and `maxRungRefires` counted refires this bounds the episode's keeper sends at `1 + maxRungRefires + this`.
 * A keeper policy number, not a chain fact.
 */
export const DEFAULT_MAX_LAST_RESORT_REFIRES = 5;
import { cappedRearm, foldEpisode, type CappedHistory } from "./cappedClose.js";

/**
 * The keeper's per-tick work, in order:
 *   1. resume — dispatches left PENDING/SENT/FAILED/REFUSED by a previous
 *      process are finished FIRST, with their persisted key, but BOUNDED: each
 *      record gets its own deadline, only `maxResumePerTick` are touched, and
 *      the list rotates. One record that never returns used to be picked up
 *      first on every subsequent tick and wedge the WHOLE FLEET for ever
 *      (audit C-HIGH-3); a record that stalls `maxRecordStalls` times is
 *      quarantined and escalated instead of retried at the head of every tick;
 *   2. discover — new `AccountCreated` logs since the persisted cursor.
 *      Isolated: a failed head read or a discovery error no longer skips the
 *      evaluation of every account (audit C-LOW-4);
 *   3. context — per-asset LT / prices, and the registry's venues per asset
 *      (current and previous), read once for the tick;
 *   4. evaluate — every registered account, bounded concurrency, rotating by a
 *      PERSISTED tick counter (rotating by block number was a fixed
 *      permutation at the default poll — audit C-LOW-3), each account isolated;
 *   5. per account: valuation → ladder step → (episode + dispatch record +
 *      ladder state persisted in ONE atomic write) → dispatch → bookkeeping;
 *   6. prune terminal dispatch records so the store cannot grow for ever.
 *
 * Every rung and every escalation is delivered through the notifier: a
 * protection nobody can see is not a protection (audit C-MED-7).
 *
 * Time comes from the CHAIN HEAD, not the host clock (audit C-LOW-1).
 */

/**
 * Clear (or unguarded) guard answers in a row that end a cbZEC-guard warning episode (D22). A debounce on
 * the owner's messages, not a price parameter: one clear answer between two refusals of a guard hovering
 * at its threshold must not send the owner a second warning.
 */
export const GUARD_CLEAR_ANSWERS_TO_END = 10;

export interface MonitorConfig {
  concurrency: number;
  priceMaxAgeS: number;
  /** Per-feed staleness bounds, from each feed's own measured cadence. */
  priceMaxAgeBySymbol?: ReadonlyMap<string, number>;
  oracleDeviationBps: number;
  hfToleranceBps: number;
  discoveryFromBlock: bigint;
  /** Consecutive UNKNOWN valuations before the escalation hook fires. */
  unknownEscalationStreak: number;
  /** Attempts (same key) before a FAILED/REFUSED dispatch is ABANDONED and escalated. */
  maxDispatchAttempts: number;
  /** Records resumed per tick. The rest wait for the next one. */
  maxResumePerTick: number;
  /**
   * Wall clock for ONE dispatch — fresh or resumed. Beyond it the tick moves
   * on to the rest of the fleet and the record is counted as stalled.
   */
  dispatchDeadlineMs: number;
  /** Stalls (deadline hits) before a record is quarantined. */
  maxRecordStalls: number;
  /** Times a rung may be re-armed because its action did not clear it. */
  maxRungRefires: number;
  /** Host-vs-chain clock difference (seconds) worth an escalation. */
  clockDriftMaxS: number;
  /**
   * Accounts whose last valuation was NO_DEBT and that the router has not named since are valued at most this many
   * per tick, in rotation (RT-20261124-18: anyone can mint accounts, and valuing every one every tick let a flood
   * throttle the provider). Default `DEFAULT_COLD_PER_TICK`.
   */
  coldPerTick?: number;
  /**
   * Past `maxRungRefires`, the last-resort rung re-arms at most once per this many seconds (Next up 114): never
   * abandoned while the account is below it, but a stranger's 1-wei USDC donation, which makes each repay-only unwind
   * "confirm", buys at most one keeper transaction and one critical alert per window, not one a tick. Default 120.
   */
  lastResortRetryS?: number;
  /**
   * RT-20261203-4: the TOTAL number of past-cap last-resort re-arms allowed in one episode. `maxRungRefires` bounds the
   * counted refires; this bounds the ones past it, so a repeating 1-wei donation (or any long fall) cannot buy keeper
   * sends for ever. When the bound is reached the keeper stops re-arming that rung and tells a person. Default 5;
   * 0 = no past-cap re-arm.
   */
  maxLastResortRefires?: number;
  /**
   * RT-20261124-11 (Next up 40): a send with no receipt is told to a person each time it outlasts another this many
   * seconds. Default 600 — the perps monitor's, a design choice.
   */
  waitingEscalateS?: number;
  /**
   * RT-20261126-9 (Next up 39, K-7): how often each account with debt has its grant re-read while healthy. Default
   * 3600 s — a design choice, not a chain fact.
   */
  grantCheckEveryS?: number;
  /** A live grant this close to its expiry is told to a person, once per expiry. Default 7 days (the web's warning). */
  grantExpiryWarnS?: number;
}

export interface MonitorDeps {
  reader: AaveReader;
  /**
   * Venue-aware reader over the registry (audit wave 2, M-HIGH-2). With it every account is
   * valued through the Aave pool AND every venue the registry names for its collateral, and the
   * ladder runs on the worst of them (`services/accountValuer.ts`). Without it — no router
   * configured — only the Aave pool is read, as before.
   */
  venues?: VenueReader | null;
  discovery: AccountDiscovery;
  /**
   * RT-20261129-11 (Next up 119): the direct LP venue's `LpMinted` log, read each tick after discovery into the store's
   * mint record (the dispatcher's "own" positions). Absent when no direct venue is configured.
   */
  lpMints?: LpMintScanner | null;
  store: KeeperStore;
  /**
   * The floor's ladder (`HF_LADDER`): what an account with no recorded entry HF runs on, and the
   * shape every derived ladder shares (rung ids and order). Since A4 (BUILD-PLAN-2026-09-12 D7)
   * each account's ladder is `ladderFor(entryHf)` for the entry HF the router recorded at its open
   * — see `entryHf` and `resolveLadder`.
   */
  ladder: readonly LadderRung[];
  /**
   * Reads `StrategyRouter.entryHfWad(account)`. Null when no router is configured: every account
   * then runs the floor's ladder, and its record says `entryHf: null`.
   */
  entryHf?: EntryHfReader | null;
  dispatcher: Dispatcher;
  log: Logger;
  config: MonitorConfig;
  now?: () => Date;
  notifier?: Notifier;
  /** Human escalation hook (webhook/pager). Never gates any action. */
  onEscalate?: (e: { account: Address; reasons: string[]; streak: number }) => void;
  /** Called when the store can no longer be trusted: the process must stop. */
  onFatal?: (e: Error) => void;
  /**
   * The cbZEC entry guard, read as a second price check that ONLY alerts (MASTER-PLAN D22, Next up 2).
   * Asked once per tick, after every account has been evaluated and dispatched, and only when some
   * account holds `symbol` on the venue the registry currently names for it. Absent: no guard alerts.
   */
  entryGuard?: { asset: Address; symbol: string; read: (venue: Address, asset: Address, signal?: AbortSignal) => Promise<GuardCheck> };
}

export interface AccountOutcome {
  account: Address;
  valuation: Valuation["kind"] | "READ_FAILED";
  hf: number | null;
  fired: string | null;
  dispatch: DispatchResult | null;
  error?: string;
}

export interface TickReport {
  blockNumber: bigint | null;
  discovered: number;
  resumed: number;
  evaluated: number;
  outcomes: AccountOutcome[];
  aborted: boolean;
}

/** RT-20261126-9 (Next up 39, review): after a failed standing grant read, wait this long before reading it again. */
const GRANT_CHECK_RETRY_MS = 5 * 60_000;

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

export class HealthMonitor {
  private readonly now: () => Date;
  private tickCount = 0;
  /**
   * RT-20261126-11: the attempts count at which each last-resort record past the cap was last escalated "still
   * retrying" — once per `maxDispatchAttempts` counted attempts. In memory: a restart escalates each once more.
   */
  private readonly lastResortEscalatedAt = new Map<string, number>();
  /**
   * RT-20261203-4: the episode in which each account was last told its last-resort refire bound was reached. In memory:
   * a restart tells once more. Cleared when the episode ends.
   */
  private readonly lastResortRefireBoundTold = new Map<string, number | null>();
  /** RT-20261126-11: the tick each resumable record was last picked in — the resume pass's least-recently-tried order. */
  private readonly resumedAtTick = new Map<string, number>();
  /** Next up 145: records whose LAST result was a wait — ranked below every failing record by the resume pass. */
  private readonly waitedLast = new Set<string>();
  /** RT-20261126-9: accounts and expiries told this process, set before the first await so two readers cannot both tell. */
  private readonly expiryTold = new Set<string>();
  /** Accounts told this process that their grant is not live (cleared when it is live again). */
  private readonly grantNotLiveTold = new Set<string>();
  /** When the standing grant read last failed, per account (back-off). */
  private readonly grantCheckFailedAt = new Map<string, number>();
  /** The hot/cold schedule's in-memory state (RT-20261124-18; `monitors/hotCold.ts`). */
  private readonly hotCold = new HotColdState();
  /** The tick's account bookkeeping, written in one store write after evaluation (RT-20261124-18). */
  private pendingBook = new Map<Address, Partial<AccountRecord>>();
  /** True while a tick runs: only then is bookkeeping queued; a callback after its tick (a dispatch that outlived its deadline) writes at once. */
  private inTick = false;
  private lastHead: bigint | null = null;
  private headFailures = 0;
  /** RT-20261127-8 (Next up 68): consecutive ticks whose discovery did not reach the head; paged every 3rd. */
  private discoveryFailures = 0;
  /** Dispatch keys this tick already acted on — never re-armed in the same pass. */
  private handledThisTick = new Set<string>();
  /** Dispatch keys whose hold by the router's health gate (a venue-optimistic oracle, Next up 10) a person was told of. */
  private heldByGateTold = new Set<string>();
  /** Records an observe-only process left for a keeper, already told (review of Next up 49: once, not every tick). */
  private leftForKeeperTold = new Set<string>();
  /** Accounts already told about a live venue/feed price disagreement; cleared on a tick that reads none. */
  private readonly disagreementTold = new Set<string>();
  /** RT-20261124-9: the untracked collateral last told per account (told again only when it has doubled). */
  private readonly untrackedTold = new Map<string, bigint>();
  /** Accounts holding the guarded asset this tick, with the venues they hold it on (D22). */
  private guardHolders = new Map<string, { account: Address; venues: Set<string> }>();
  /**
   * Accounts a CLEAN read showed holding none of the guarded asset this tick. Only these leave
   * `guardTold`: a failed or partial read (an unreadable venue or registry entry) is never taken for "no
   * longer holds", which would re-send the warning after every flaky read.
   */
  private guardNotHolding = new Set<string>();
  /** Accounts already told the entry guard refuses, this episode. */
  private readonly guardTold = new Set<string>();
  /** Consecutive clear (or unguarded) answers; the episode ends at GUARD_CLEAR_ANSWERS_TO_END. */
  private guardClearStreak = 0;
  /** The detached guard check, if one is running; at most one at a time. */
  private guardInFlight: Promise<void> | null = null;

  constructor(private readonly d: MonitorDeps) {
    validateLadder(d.ladder);
    if (!(d.config.concurrency >= 1)) throw new RangeError("concurrency must be ≥ 1");
    this.now = d.now ?? (() => new Date());
  }

  /**
   * Most severe rung in the ladder — the one that must never be given up on. Only its ID is ever
   * compared, and `ladderFor` keeps the ids and their order for every entry HF, so the floor's
   * ladder answers for all of them.
   */
  private get lastResortRung(): LadderRung {
    return [...this.d.ladder].sort((a, b) => a.severity - b.severity)[this.d.ladder.length - 1];
  }

  private async emit(e: Omit<KeeperEvent, "at">): Promise<void> {
    if (!this.d.notifier) return;
    try {
      await this.d.notifier.deliver(eventNow(e, this.now));
    } catch {
      // MultiNotifier already logged it at error. Delivery must never break a tick.
    }
  }

  /**
   * RISKS.md §8 residual (b), policy set 2026-09-10. A venue whose oracle disagrees with the keeper's
   * feed is valued at the PESSIMISTIC health (so the ladder below still runs) and the owner is told
   * once per episode, at warn level; every tick it persists is logged. Nothing here gates an action.
   */
  private async noteDisagreements(account: Address, av: AccountValuation, l: Logger): Promise<void> {
    const key = account.toLowerCase();
    if (av.oracleDisagreements.length === 0) {
      this.disagreementTold.delete(key);
      return;
    }
    const reasons = av.oracleDisagreements.flatMap((d) => d.disagreement.reasons);
    l.warn("venue/feed price disagreement — protecting at the pessimistic health; a withdrawal would be refused", { reasons });
    if (this.disagreementTold.has(key)) return;
    this.disagreementTold.add(key);
    await this.emit({ kind: "oracle-disagreement", severity: "warn", account, reasons, detail: { venues: av.oracleDisagreements.map((d) => d.venue) } });
  }

  private noteGuardHolding(account: Address, av: AccountValuation, contexts: TickContexts): void {
    const g = this.d.entryGuard;
    if (!g || !av.venues) return;
    const venues = av.venues.filter((v) => v.held?.includes(g.symbol)).map((v) => v.venue.toLowerCase());
    if (venues.length) {
      this.guardHolders.set(account.toLowerCase(), { account, venues: new Set(venues) });
      return;
    }
    // "Holds none" only from a clean read: every registry entry readable, every non-Aave venue read.
    const clean =
      contexts.venueError === null &&
      contexts.venues !== null &&
      contexts.venues.unreadableAssets.length === 0 &&
      av.venues.every((v) => v.kind === "aave" || v.held !== undefined);
    if (clean) this.guardNotHolding.add(account.toLowerCase());
  }

  /** Resolves when the detached guard check, if any, has finished. For tests and an orderly stop. */
  async guardSettled(): Promise<void> {
    await this.guardInFlight;
  }

  /**
   * MASTER-PLAN D22. Start the guard check DETACHED from the tick: the tick never awaits it, so neither a
   * slow guard read nor a slow notification can delay the next tick's protective steps. At most one runs
   * at a time; a tick that finds one still running skips its own. It reads its own snapshot of this tick.
   */
  private startGuardCheck(contexts: TickContexts, log: Logger): void {
    const g = this.d.entryGuard;
    if (!g) return;
    if (this.guardInFlight) {
      log.debug(`${g.symbol} entry guard check still running from an earlier tick — skipped this tick`);
      return;
    }
    const holders = [...this.guardHolders.values()];
    const notHolding = new Set(this.guardNotHolding);
    const current = contexts.venues?.venues.find((v) => v.assets.some((a) => a.symbol === g.symbol && a.role === "current"))?.venue ?? null;
    this.guardInFlight = this.noteGuard(holders, notHolding, current, log)
      .catch((e: unknown) => log.warn(`${g.symbol} entry guard check failed — no warning sent`, { error: errMsg(e) }))
      .finally(() => {
        this.guardInFlight = null;
      });
  }

  /**
   * Ask the guard on the asset's CURRENT venue whether it would refuse a new entry; when it would, tell
   * each owner holding the asset there once per episode. GUARD_CLEAR_ANSWERS_TO_END clear (or unguarded)
   * answers in a row end the episode, so a guard hovering at its threshold does not warn every other
   * tick. An unreadable answer, or a read that throws, is logged and changes nothing.
   */
  private async noteGuard(holders: { account: Address; venues: Set<string> }[], notHolding: Set<string>, current: Address | null, log: Logger): Promise<void> {
    const g = this.d.entryGuard!;
    for (const k of notHolding) this.guardTold.delete(k);
    if (holders.length === 0 || !current) return;
    let check: GuardCheck;
    try {
      check = await g.read(current, g.asset);
    } catch (e) {
      log.warn(`${g.symbol} entry guard read failed — no warning sent this tick`, { error: errMsg(e) });
      return;
    }
    if (check.kind === "unreadable") {
      log.warn(`${g.symbol} entry guard unreadable — no warning sent this tick`, { reason: check.reason });
      return;
    }
    if (check.kind !== "refused") {
      this.guardClearStreak += 1;
      if (this.guardClearStreak >= GUARD_CLEAR_ANSWERS_TO_END) this.guardTold.clear();
      return;
    }
    this.guardClearStreak = 0;
    log.warn(`${g.symbol} entry guard would refuse a new entry — owners holding it are told once`, { refusal: check.name, venue: check.venue });
    const refusal = isKnownRefusal(check.name) ? check.name : "unrecognised";
    for (const h of holders) {
      if (!h.venues.has(current.toLowerCase())) continue;
      const key = h.account.toLowerCase();
      if (this.guardTold.has(key)) continue;
      this.guardTold.add(key);
      await this.emit({ kind: "cbzec-guard-refuses", severity: "warn", account: h.account, reasons: [check.reason], detail: { refusal, venue: check.venue, guard: check.guard } });
    }
  }

  private async escalate(account: Address, reasons: string[], streak: number, kind: KeeperEvent["kind"] = "escalation"): Promise<void> {
    try {
      this.d.onEscalate?.({ account, reasons, streak });
    } catch (e) {
      this.d.log.error("escalation hook threw", { error: errMsg(e) });
    }
    await this.emit({ kind, severity: "critical", account, reasons, detail: { streak } });
  }

  /**
   * RT-20261203-4: the last-resort rung's TOTAL past-cap refire bound was reached for this episode, so the keeper will
   * not spend another send on it until the position recovers (the episode ends). Told once per episode: the record's
   * refire count is the only state, and it cannot fall while the account stays below the rung.
   */
  private async noteLastResortRefireBound(rec: AccountRecord, l: Logger): Promise<void> {
    const key = rec.account.toLowerCase();
    if (this.lastResortRefireBoundTold.get(key) === (rec.episode ?? null)) return;
    this.lastResortRefireBoundTold.set(key, rec.episode ?? null);
    const cap = this.d.config.maxRungRefires;
    const extra = this.d.config.maxLastResortRefires ?? DEFAULT_MAX_LAST_RESORT_REFIRES;
    const total = 1 + cap + extra;
    const rung = this.lastResortRung.id;
    l.error("last-resort refire bound reached — the keeper will not spend another send this episode", { rung, account: rec.account, episode: rec.episode, refires: rec.rungRefires?.[rung] ?? cap + extra, sends: total });
    await this.escalate(
      rec.account,
      [
        `the last-resort refire bound for ${rec.account} is reached: ${total} keeper sends this episode (the first, ${cap} counted refires and ${extra} past the cap), and the position is still below ${rung}. The keeper will not spend another send on it until the position recovers or the episode ends — a person must act (repay, add collateral, or close).`,
      ],
      rec.rungRefires?.[rung] ?? cap + extra
    );
  }

  /** RT-20261124-9: tell the owner once about collateral counted as zero, and again only if it doubles (a donated asset's own price moves are not news). */
  private async noteUntracked(account: Address, untracked: bigint | undefined, l: Logger): Promise<void> {
    const key = account.toLowerCase();
    if (untracked === undefined) {
      this.untrackedTold.delete(key);
      return;
    }
    const prev = this.untrackedTold.get(key);
    if (prev !== undefined && untracked <= prev * 2n) return;
    this.untrackedTold.set(key, untracked);
    const usd = Number(untracked) / 1e8;
    const reason = `This account also holds about $${usd.toFixed(2)} of collateral Oilskin does not value. It may not be yours: anyone can send it. The keeper counts it as worth nothing, so protection stays on, and it may act a little earlier than it needs to.`;
    l.warn("untracked collateral counted as zero (RT-20261124-9)", { untrackedCollateralBase: untracked.toString() });
    await this.emit({ kind: "untracked-collateral", severity: "warn", account, reasons: [reason], detail: { untrackedCollateralBase: untracked.toString() } });
  }

  private fatal(e: unknown): boolean {
    if (!isFatalStoreError(e)) return false;
    this.d.log.error("STORE UNUSABLE — stopping (a keeper that cannot record what it did must not act)", { error: errMsg(e) });
    this.d.onFatal?.(e as Error);
    return true;
  }

  async tick(handle: TickHandle): Promise<TickReport> {
    const { signal } = handle;
    const log = this.d.log.child({ tick: ++this.tickCount });
    this.handledThisTick.clear();
    this.guardHolders = new Map();
    this.guardNotHolding = new Set();
    this.pendingBook = new Map();
    this.inTick = true;
    const report: TickReport = { blockNumber: null, discovered: 0, resumed: 0, evaluated: 0, outcomes: [], aborted: false };

    try {
      report.resumed = await this.resumePending(handle, log);

      // ---- head: isolated. A failed eth_blockNumber must not cost the tick.
      let head = this.lastHead ?? 0n;
      let chainNowS = BigInt(Math.floor(this.now().getTime() / 1000));
      try {
        const h = await this.d.reader.head(signal);
        head = h.number;
        chainNowS = h.timestamp;
        this.lastHead = head;
        // RT-20261129-11, triage bypasses 4 and 6: the mint record vouches only while it covers this tick's head.
        this.d.lpMints?.noteHead(head);
        this.headFailures = 0;
        const driftS = Math.abs(Math.floor(this.now().getTime() / 1000) - Number(chainNowS));
        if (driftS > this.d.config.clockDriftMaxS) {
          log.warn("host clock differs from chain time", { driftS, chainNowS: chainNowS.toString() });
        }
      } catch (e) {
        if (signal.aborted || e instanceof AbortedError) throw e;
        this.headFailures += 1;
        log.error("head read failed — evaluating against the last known head", {
          error: errMsg(e),
          lastHead: this.lastHead?.toString() ?? null,
          consecutive: this.headFailures,
        });
        if (this.headFailures >= 3) {
          await this.emit({
            kind: "escalation",
            severity: "critical",
            reasons: [`chain head unreadable ${this.headFailures} ticks running: ${errMsg(e)}`],
          });
        }
      }
      handle.bump();
      report.blockNumber = head === 0n ? null : head;

      // ---- discovery: isolated too.
      if (head > 0n) {
        try {
          const d = await this.discover(head, handle, log);
          report.discovered = d.registered;
          this.afterDiscovery(d, log);
        } catch (e) {
          if (signal.aborted || e instanceof AbortedError) throw e;
          if (this.fatal(e)) throw e;
          this.discoveryFailures += 1;
          log.error("discovery failed — evaluating the accounts already known", {
            error: errMsg(e),
            cursor: this.d.store.cursor?.toString() ?? null,
            consecutive: this.discoveryFailures,
          });
          const page = discoveryFailurePage(this.discoveryFailures, e, this.d.store.cursor);
          if (page) await this.emit({ kind: "escalation", severity: "critical", reasons: [page] });
        }

      }

      const contexts = await readTickContexts({ reader: this.d.reader, venues: this.d.venues ?? null }, signal);
      handle.bump();
      for (const [sym, r] of contexts.reserves) if (!r.ok) log.warn("reserve context unreadable", { reserve: sym, reason: r.reason });
      for (const [sym, r] of contexts.venueFeeds) if (!r.ok) log.warn("feed-only price unreadable — accounts holding it are UNKNOWN this tick", { collateral: sym, reason: r.reason });
      if (contexts.venueError !== null) log.error("venue context unreadable — every account is UNKNOWN this tick", { error: contexts.venueError });
      if (contexts.venues) {
        for (const u of contexts.venues.unreadableAssets) log.warn("registry unreadable for an asset", { asset: u.symbol, reason: u.reason });
        for (const v of contexts.venues.venues) if (v.problems.length) log.warn("venue context problems", { venue: v.venue, kind: v.kind, problems: v.problems });
      }

      const all = this.d.store.listAccounts();

      let seq = this.tickCount;
      try {
        seq = await this.d.store.nextTick();
      } catch (e) {
        if (this.fatal(e)) throw e;
      }
      this.hotCold.beginTick();
      const known = new Set(all.map((a) => a.account.toLowerCase()));
      const reader = this.d.entryHf;
      const everyone =
        head > 0n
          ? await this.hotCold.readNames(
              head,
              known,
              reader?.recordedIn ? (from, to) => reader.recordedIn!(from, to, signal) : null,
              (e) => signal.aborted || e instanceof AbortedError,
              (e) => log.warn("router entry events unreadable — valuing every account this tick", { error: errMsg(e) })
            )
          : true;
      const { accounts: rotated, cold, coldSkipped } = scheduleAccounts(all, {
        named: this.hotCold.named,
        everyone,
        seq,
        coldPerTick: this.d.config.coldPerTick ?? DEFAULT_COLD_PER_TICK,
        lastValued: this.hotCold.lastValued,
      });
      if (coldSkipped > 0) log.debug("cold accounts left for a later tick", { cold, coldSkipped, valued: rotated.length });
      const results = await mapBounded(
        rotated,
        this.d.config.concurrency,
        (rec) => this.evaluateOne(rec, contexts, head, chainNowS, handle, log),
        signal
      );
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r.status === "fulfilled") {
          report.outcomes.push(r.value);
          report.evaluated += 1;
        } else {
          report.outcomes.push({
            account: rotated[i].account,
            valuation: "READ_FAILED",
            hf: null,
            fired: null,
            dispatch: null,
            error: errMsg(r.reason),
          });
          if (r.reason instanceof AbortedError) report.aborted = true;
        }
      }

      // an outcome carrying an error (a store write that failed before a dispatch) did not land a valuation
      const valued = results.flatMap((r, i) => (r.status === "fulfilled" && r.value.error === undefined ? [rotated[i].account.toLowerCase()] : []));
      const written = await this.flushBookkeeping(log);
      // Only now is each valuation on disk: the router's names for these accounts are spent, and a tick that valued
      // everyone (and every one of them was valued) moves the scan cursor past what it covered.
      const done = new Set(valued);
      const failed = rotated.map((r) => r.account.toLowerCase()).filter((a) => !done.has(a));
      this.hotCold.afterTick({ valued, failed, written, aborted: signal.aborted, head, seq, settleBlocks: 0 });

      // D22: the entry guard is read only now — after every account has been evaluated and dispatched —
      // so it can neither delay nor stop a protective step, and it never feeds a verdict.
      if (!signal.aborted) this.startGuardCheck(contexts, log);

      if (!signal.aborted) {
        try {
          const pruned = await this.d.store.prune();
          if (pruned) log.info("pruned terminal dispatch records", { pruned });
        } catch (e) {
          if (this.fatal(e)) throw e;
          log.warn("prune failed", { error: errMsg(e) });
        }
      }

      // RT-20261129-11 (Next up 119): the direct venue's mint record, LAST in the tick — after every account has been
      // evaluated and dispatched — so a long first read (a store from before the record) can never delay protection.
      // Each window is persisted as it is read; a window that fails, or one past the read's per-tick budget, is read next
      // tick, and until it is read the dispatcher's "own" falls back to the venue's staked record.
      if (this.d.lpMints && report.blockNumber !== null && !signal.aborted) {
        try {
          await this.readLpMints(report.blockNumber, handle, log);
        } catch (e) {
          if (this.fatal(e)) throw e;
          if (signal.aborted || e instanceof AbortedError) log.info("mint record read stopped at the tick's end — it resumes next tick", { error: errMsg(e) });
          else log.warn("the direct venue's mint record could not be read this tick — it vouches for no account until it is read, and 'own' LP positions are the staked ones until then", { error: errMsg(e) });
        }
      }
    } catch (e) {
      if (signal.aborted || e instanceof AbortedError) {
        report.aborted = true;
        log.warn("tick aborted", { error: errMsg(e) });
      } else if (isFatalStoreError(e)) {
        report.aborted = true;
      } else {
        log.error("tick failed", { error: errMsg(e) });
      }
    } finally {
      // what a late callback queued after this tick's write (and a tick that stopped early) is written now
      // inTick goes false first: a callback that lands during this flush writes at once instead of into the next tick
      this.inTick = false;
      if (this.pendingBook.size > 0) await this.flushBookkeeping(log).catch(() => false);
      handle.end();
    }
    log.info("tick complete", {
      block: report.blockNumber?.toString() ?? null,
      discovered: report.discovered,
      resumed: report.resumed,
      evaluated: report.evaluated,
      aborted: report.aborted,
    });
    return report;
  }

  // ---- 1. resume ------------------------------------------------------------

  /**
   * Finish what a previous process (or a previous tick) left unfinished.
   *   PENDING / SENT        → always resumed, same key.
   *   FAILED / REFUSED      → retried with the same key while the account is
   *                           still in that episode and attempts < max;
   *                           otherwise ABANDONED (+ escalation) — EXCEPT at
   *                           the most severe rung, which is never abandoned
   *                           for retry exhaustion while the account is still
   *                           below it (audit C-MED-4: the protection of last
   *                           resort used to give up permanently at HF ≈ 1).
   * Every resume is bounded by its own deadline and the whole pass is bounded
   * by `maxResumePerTick`: half by priority, half least-recently-tried of any
   * tier (`resumeSlice`, RT-20261126-11), so no group of records can monopolise
   * every tick.
   */
  private async resumePending(handle: TickHandle, log: Logger): Promise<number> {
    let n = 0;
    const candidates = [
      ...this.d.store.listDispatches({ status: "PENDING" }),
      ...this.d.store.listDispatches({ status: "SENT" }),
      ...this.d.store.listDispatches({ status: "FAILED" }),
      ...this.d.store.listDispatches({ status: "REFUSED" }),
      // A warning only the keeper's own log/store took is not delivered: retry it like a failure
      // until a person-facing channel accepts it or the attempts run out (audit wave 2, N-MED-1).
      ...this.d.store.listDispatches({ status: "LOGGED_ONLY" }),
    ];
    // RT-20261126-11 (Next up 34): half the budget by priority (confirms, then what the keeper can still act on, then
    // last resorts at the attempts cap), the rest least-recently-tried of any tier — a Sybil fleet can neither slide a
    // victim's retry out of the window nor, by filling a tier, starve the others (`resumeSlice`).
    const budget = Math.max(1, this.d.config.maxResumePerTick);
    // A record the pass has not seen yet was just tried by the main path: it starts as tried this tick, not as the
    // oldest, so a stream of new records cannot keep jumping a waiting victim (second review of Next up 34). Half a
    // tick: after every record taken in an earlier pass, before any taken in this one.
    for (const c of candidates) if (!this.resumedAtTick.has(c.key)) this.resumedAtTick.set(c.key, this.tickCount - 0.5);
    const ladderNow = new Map<string, readonly LadderRung[] | null>(); // RT-20261126-36: per account, read once a pass
    const slice = resumeSlice(candidates, { maxAttempts: this.d.config.maxDispatchAttempts, budget, turn: this.tickCount, waiting: (r) => this.waitedLast.has(r.key), isLastResort: (r) => r.rung === this.lastResortRung.id, lastTried: (r) => this.resumedAtTick.get(r.key) ?? -1 });
    const live = new Set(candidates.map((c) => c.key));
    for (const k of this.lastResortEscalatedAt.keys()) if (!live.has(k.replace(/#first$/, ""))) this.lastResortEscalatedAt.delete(k);
    for (const k of this.resumedAtTick.keys()) if (!live.has(k)) this.resumedAtTick.delete(k);
    for (const k of this.waitedLast) if (!live.has(k)) this.waitedLast.delete(k);
    if (candidates.length > slice.length) {
      log.info("resume budget reached — the rest wait for the next tick", { pending: candidates.length, resuming: slice.length });
    }

    for (const rec of slice) {
      if (handle.signal.aborted) break;
      // Stamped when it is actually taken up, so a tick the watchdog ends early leaves the rest as untried.
      this.resumedAtTick.set(rec.key, this.tickCount);
      const l = log.child({ account: rec.account, key: rec.key, action: rec.action, status: rec.status });
      const isLastResort = rec.rung === this.lastResortRung.id;
      if (rec.status === "FAILED" || rec.status === "REFUSED" || rec.status === "LOGGED_ONLY") {
        const acct = this.d.store.getAccount(rec.account);
        if (!acct || acct.episode !== rec.episode) {
          // Episode over: nothing left to protect under this key.
          await this.setStatus(rec, "SUPERSEDED", "episode ended before retry", l);
          continue;
        }
        // RT-20261126-36 (Next up 62): the owner re-recorded the account's ladder (D9: a repay or withdrawal) since this
        // rung fired. The record is retired and its rung re-armed, so this tick's evaluation judges the account on the
        // ladder the router records NOW — never an unwind to the retired level. A record whose send may be out (its
        // nonce was persisted) is left to its replay guard and the dispatcher's own check.
        if (rec.sentNonce === undefined) {
          const moved = await this.ladderMoved(rec, ladderNow, handle.signal, l);
          if (moved) {
            await this.supersedeAndReArm(rec, moved, l);
            continue;
          }
        }
        if (rec.error?.includes("permanent:")) {
          // A refusal only the user can clear: retrying is noise. Exception (Next up 148): an observe-only refusal is
          // the keeper PROCESS's own configuration — the operator restarts with the key, the owner has nothing to
          // re-grant — so it is paged as such, never as a grant problem.
          await this.setStatus(rec, "ABANDONED", rec.error, l);
          if (observeOnlyRefusal(rec.error)) {
            await this.escalate(rec.account, [observeOnlyRefusalPage(rec.key, rec.error, "KEEPER_PRIVATE_KEY")], rec.attempts);
          } else {
            await this.escalate(rec.account, [`dispatch ${rec.key} needs the owner: ${rec.error}`], rec.attempts, "grant-misconfigured");
          }
          continue;
        }
        if (rec.attempts >= this.d.config.maxDispatchAttempts) {
          if (!isLastResort) {
            await this.setStatus(rec, "ABANDONED", `gave up after ${rec.attempts} attempts`, l);
            l.error("dispatch ABANDONED — human intervention required", { attempts: rec.attempts, lastError: rec.error });
            await this.escalate(rec.account, [`dispatch ${rec.key} abandoned: ${rec.error ?? "?"}`], rec.attempts);
            continue;
          }
          // Most severe rung: keep trying (with a wider band each attempt) for as long as the account is below it,
          // and escalate once per `maxDispatchAttempts` resumes — the Solana monitor's cadence. Escalating on EVERY
          // resume let an outsider's fleet of stuck last resorts bury real alerts (RT-20261126-11).
          l.error("LAST-RESORT rung still failing — retrying, not abandoning", { attempts: rec.attempts, lastError: rec.error });
          // Counted per record against the attempts at its last escalation, so a refusal that waits (attempts do not
          // move) is never escalated again — attempts arithmetic alone re-fired on every waiting resume (review, F2).
          if (lastResortEscalationDue(this.lastResortEscalatedAt.get(rec.key), rec.attempts, this.d.config.maxDispatchAttempts)) {
            this.lastResortEscalatedAt.set(rec.key, rec.attempts);
            await this.escalate(
              rec.account,
              [`emergency dispatch ${rec.key} has failed ${rec.attempts} times: ${rec.error ?? "?"} — still retrying`],
              rec.attempts
            );
          }
        }
        if (isLastResort && rec.attempts === 1 && !this.lastResortEscalatedAt.has(`${rec.key}#first`)) {
          // Escalate on the FIRST failure of the last resort, not the fifth — once: a refusal that then waits leaves
          // attempts at 1 for every resume (second review of Next up 34).
          this.lastResortEscalatedAt.set(`${rec.key}#first`, 1);
          await this.escalate(rec.account, [`emergency dispatch ${rec.key} failed: ${rec.error ?? "?"}`], rec.attempts);
        }
      }
      l.warn("resuming dispatch with its persisted key", { attempt: rec.attempts + 1 });
      let result: DispatchResult;
      try {
        result = await withDeadline(`resume ${rec.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () =>
          rec.status === "SENT" && rec.txHash
            ? this.d.dispatcher.confirm(rec, handle.signal, { persistVersions: this.preVersion(rec) })
            : this.d.dispatcher.dispatch({ record: rec, valuation: null, persistBeforeSend: this.preSend(rec), persistVersions: this.preVersion(rec), sendByMs: this.now().getTime() + this.d.config.dispatchDeadlineMs }, handle.signal)
        );
      } catch (e) {
        if (e instanceof DeadlineError) {
          await this.quarantineOrCount(rec, l);
          n += 1;
          handle.bump();
          continue;
        }
        result = { status: "FAILED", error: errMsg(e) };
      }
      handle.bump();
      await this.recordResult(rec, result, l, handle.signal);
      n += 1;
    }
    return n;
  }

  /**
   * A record whose dispatch did not return inside its own deadline. Count it;
   * at the cap, quarantine it and re-arm its rung so the account is protected
   * under a FRESH key instead of being held hostage by a wedged one.
   */
  private async quarantineOrCount(rec: DispatchRecord, l: Logger): Promise<void> {
    this.waitedLast.delete(rec.key); // a stall is not a wait: it ranks with the failing records (Next up 145)
    const stalls = (rec.stalls ?? 0) + 1;
    if (stalls < this.d.config.maxRecordStalls) {
      l.error("resumed dispatch exceeded its deadline — moving on to the rest of the fleet", { stalls });
      try {
        await this.d.store.updateDispatch(rec.key, { stalls }, this.now());
      } catch (e) {
        if (!this.fatal(e)) l.error("bookkeeping write failed", { error: errMsg(e) });
      }
      await this.emit({
        kind: "escalation",
        severity: "warn",
        account: rec.account,
        key: rec.key,
        reasons: [`dispatch ${rec.key} stalled (${stalls}/${this.d.config.maxRecordStalls})`],
      });
      return;
    }
    // Review of Next up 40: a record whose nonce was persisted may have a send out — re-arming its rung under a fresh
    // key (no nonce) could land a second unwind beside it. It is kept, counted and told; its own replay guard decides.
    const stored = this.d.store.listDispatches({ account: rec.account }).find((d) => d.key === rec.key);
    if ((stored?.sentNonce ?? rec.sentNonce) !== undefined) {
      l.error("dispatch stalled repeatedly but a send of it may be out — kept, not quarantined", { stalls, sentNonce: stored?.sentNonce ?? rec.sentNonce });
      try {
        await this.d.store.updateDispatch(rec.key, { stalls }, this.now());
      } catch (e) {
        if (!this.fatal(e)) l.error("bookkeeping write failed", { error: errMsg(e) });
      }
      await this.escalate(rec.account, [`dispatch ${rec.key} has stalled ${stalls} times with a send that may be out (nonce ${stored?.sentNonce ?? rec.sentNonce}) — kept until that nonce settles`], stalls);
      return;
    }
    l.error("QUARANTINING a dispatch that has stalled repeatedly — its rung is re-armed for a fresh attempt", { stalls });
    try {
      await this.d.store.updateDispatch(rec.key, { status: "ABANDONED", stalls, error: `quarantined after ${stalls} stalls` }, this.now());
      await this.d.store.mutate((s) => {
        const a = s.accounts.find((x) => x.account === rec.account);
        if (!a) return;
        a.ladder = { fired: a.ladder.fired.filter((id) => id !== rec.rung) };
      });
    } catch (e) {
      if (!this.fatal(e)) l.error("bookkeeping write failed", { error: errMsg(e) });
    }
    await this.escalate(rec.account, [`dispatch ${rec.key} quarantined after ${stalls} stalls — rung ${rec.rung} re-armed`], stalls);
  }

  /**
   * RT-20261126-36: why `rec`'s ladder is not the account's ladder now, or null when it is (or the router cannot be read
   * — the record then resumes as before, and the dispatcher re-checks the level itself). Compared by the rung's disarm
   * level: the entry HF the record was fired under, when it carries one, is named in the reason.
   */
  private async ladderMoved(rec: DispatchRecord, cache: Map<string, readonly LadderRung[] | null>, signal: AbortSignal, l: Logger): Promise<string | null> {
    if (!this.d.entryHf) return null;
    const k = rec.account.toLowerCase();
    let ladder = cache.get(k);
    if (ladder === undefined) {
      try {
        const read = await this.d.entryHf.read(rec.account, signal);
        ladder = ladderOf(read > 0 ? read : null, this.d.ladder);
      } catch (e) {
        if (e instanceof AbortedError || signal.aborted) throw e;
        l.warn("entry HF unreadable on resume — the record resumes; the dispatcher re-checks its level", { error: errMsg(e) });
        ladder = null;
      }
      cache.set(k, ladder);
    }
    if (!ladder) return null;
    const now = ladder.find((r) => r.id === rec.rung)?.disarmHf;
    const then = rec.disarmHf ?? this.d.ladder.find((r) => r.id === rec.rung)?.disarmHf;
    if (now === undefined || then === undefined || now === then) return null;
    const firedUnder = rec.entryHf === undefined ? "" : ` (fired under entry HF ${rec.entryHf ?? "none: the floor's ladder"})`;
    return `the owner re-recorded this account's ladder since the rung fired${firedUnder}: ${rec.rung} now disarms at ${now}, not ${then} — retired; the rung is re-armed and judged on the new ladder`;
  }

  /** RT-20261126-36: retire `rec` and re-arm its rung in one write, so this tick's evaluation may fire it afresh. */
  private async supersedeAndReArm(rec: DispatchRecord, why: string, l: Logger): Promise<void> {
    try {
      await this.d.store.mutate((s) => {
        const d = s.dispatches.find((x) => x.key === rec.key);
        if (d) {
          d.status = "SUPERSEDED";
          d.error = why;
          d.updatedAt = this.now().toISOString();
        }
        const a = s.accounts.find((x) => x.account === rec.account);
        if (a) a.ladder = { fired: a.ladder.fired.filter((id) => id !== rec.rung) };
      });
      l.warn("dispatch SUPERSEDED: the owner's ladder moved", { reason: why });
    } catch (e) {
      if (!this.fatal(e)) l.error("bookkeeping write failed", { error: errMsg(e) });
    }
  }

  /** Review of 129002f (RT-20261126-34): a re-priced version of the record's send, on disk before its broadcast. */
  private preVersion(rec: DispatchRecord): PersistSentVersions {
    return async (info) => {
      await this.d.store.updateDispatch(rec.key, { sentNonce: info.nonce, sentTxHash: info.txHash, sentVersions: info.versions }, this.now());
    };
  }

  private preSend(rec: DispatchRecord): (info: { nonce?: number; txHash?: `0x${string}`; versions?: SentVersionRecord[]; closeIds: bigint[]; venueBooks?: VenueBook[]; leftOver?: number }) => Promise<void> {
    return async (info) => {
      await this.d.store.updateDispatch(
        rec.key,
        { sentNonce: info.nonce, sentTxHash: info.txHash, ...(info.versions ? { sentVersions: info.versions } : {}), closeIds: info.closeIds.map(String), closeLeftOver: info.leftOver ?? 0, ...(info.venueBooks ? { venueBooks: info.venueBooks } : {}) },
        this.now()
      );
    };
  }

  private async setStatus(rec: DispatchRecord, status: "SUPERSEDED" | "ABANDONED", error: string, l: Logger): Promise<void> {
    try {
      await this.d.store.updateDispatch(rec.key, { status, error }, this.now());
      l.info(`dispatch ${status}`, { reason: error });
    } catch (e) {
      if (!this.fatal(e)) l.error("bookkeeping write failed", { error: errMsg(e) });
    }
  }

  // ---- 2. discover ----------------------------------------------------------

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
        // RT-20261124-18: the window's accounts and the cursor past it in ONE store write — anyone can mint accounts,
        // and one write each cost a whole-store rewrite per minted account. A re-scanned window (after a crash) skips
        // the accounts already registered.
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

  private async readLpMints(head: bigint, handle: TickHandle, log: Logger): Promise<void> {
    const scanner = this.d.lpMints!;
    const cursor = this.d.store.lpMintsCursorFor(scanner.venue);
    const from = cursor === null ? this.d.config.discoveryFromBlock : cursor + 1n;
    // Never past discovery's cursor (review F1): only registered accounts' mints are kept, so an account must be
    // registered before its mints are read — discovery's windows come first.
    const disc = this.d.store.cursor;
    const to = disc === null ? -1n : disc < head ? disc : head;
    // A per-tick budget (review F3): one dispatch's wall clock. A long first read (a store from before the record)
    // goes on next tick from the persisted cursor; it never holds the next tick back.
    const stopAtMs = Date.now() + this.d.config.dispatchDeadlineMs;
    if (from <= to) {
      const { found, through } = await scanner.scan(
        from,
        to,
        async (mints, lastBlock, leftOut) => {
          await this.d.store.recordLpMints(scanner.venue, mints, lastBlock, leftOut);
          handle.bump();
        },
        handle.signal,
        stopAtMs,
        () => handle.bump()
      );
      if (found > 0 || through < to) log.info("direct venue mints recorded", { found, through: through.toString(), behind: through < to });
      // RT-20261129-11 review: an account whose own mints in one block are more than the provider returns even filtered
      // to it alone. Only it can emit under its own topic, so only its own record misses those ids.
      for (const f of scanner.selfFlooded())
        log.warn("an account's own LpMinted logs in one block were refused even read alone (or it was set aside for flooding and its reads ran out) — its mints there are not in the record, which marks it incomplete", {
          account: f.account,
          block: f.block.toString(),
        });
    }
    // RT-20261129-11, triage bypass 4: discovery's cursor can be held (a block over the provider's cap, passed over and
    // read again every tick), and the record must not be held with it. Past discovery's cursor it reads the accounts
    // ALREADY registered, filtered to their own topics: F1's concern is only for accounts not registered yet.
    let covered = this.d.store.lpMintsCursorFor(scanner.venue);
    if (covered !== null && disc !== null && disc < head) {
      const ahead = await scanner.scanRegistered(
        disc + 1n,
        head,
        this.d.store.listAccounts().map((a) => a.account),
        async (mints, leftOut) => {
          // The record's own cursor does not move: an account registered later has not been read past discovery's.
          await this.d.store.recordLpMints(scanner.venue, mints, this.d.store.lpMintsCursorFor(scanner.venue) ?? covered!, leftOut);
          handle.bump();
          for (const f of leftOut)
            log.warn("an account's own LpMinted logs in one block were refused even read alone — its mints there are not in the record, which marks it incomplete", {
              account: f.account,
              block: f.block.toString(),
            });
        },
        handle.signal,
        stopAtMs,
        () => handle.bump()
      );
      covered = this.d.store.lpMintsCursorFor(scanner.venue);
      if (covered !== null && covered >= disc && ahead.through > covered) covered = ahead.through;
    }
    // RT-20261129-11, triage bypass 4: a record that lags the head does not vouch (`LpMintScanner.vouching`).
    scanner.noteCoverage(covered);
    if (scanner.lagging(head))
      log.warn("the direct venue's mint record lags the head — it vouches for no account until it catches up, so an LP id it cannot place is never taken for a stranger's", {
        covered: covered?.toString() ?? null,
        head: head.toString(),
        discoveryCursor: disc?.toString() ?? null,
      });
  }

  // ---- 4/5. evaluate one account ---------------------------------------------

  private async evaluateOne(
    rec: AccountRecord,
    contexts: TickContexts,
    head: bigint,
    chainNowS: bigint,
    handle: TickHandle,
    log: Logger
  ): Promise<AccountOutcome> {
    const l = log.child({ account: rec.account });
    const nowIso = this.now().toISOString();

    // The account's ladder, from the entry HF the router recorded for it (A4). Read before the
    // valuation so a failed read is judged on its own and the floor's ladder is the stated fallback.
    const { ladder, entryHf } = await this.resolveLadder(rec, handle.signal, l);

    let valuation: Valuation;
    try {
      const av = await valueAccount(
        { reader: this.d.reader, venues: this.d.venues ?? null },
        rec.account,
        contexts,
        head,
        {
          nowS: chainNowS,
          priceMaxAgeS: this.d.config.priceMaxAgeS,
          priceMaxAgeBySymbol: this.d.config.priceMaxAgeBySymbol,
          oracleDeviationBps: this.d.config.oracleDeviationBps,
          hfToleranceBps: this.d.config.hfToleranceBps,
        },
        handle.signal
      );
      valuation = av.valuation;
      if (av.venues) {
        l.debug("venue verdicts", {
          aave: av.aave.kind,
          venues: av.venues.map((v) => ({ venue: v.venue, kind: v.kind, assets: v.assets, hf: v.healthFactorWad?.toString() ?? null, verdict: v.valuation.kind })),
          combined: valuation.kind,
        });
      }
      await this.noteDisagreements(rec.account, av, l);
      this.noteGuardHolding(rec.account, av, contexts);
    } catch (e) {
      if (e instanceof AbortedError || handle.signal.aborted) throw e;
      valuation = { kind: "UNKNOWN", reasons: [`read failed: ${errMsg(e)}`] };
    }
    handle.bump();

    // ---- UNKNOWN: no ladder, no dispatch, escalate on a streak ----------
    if (valuation.kind === "UNKNOWN") {
      const streak = rec.unknownStreak + 1;
      l.warn("valuation UNKNOWN — fail closed, no action", { reasons: valuation.reasons, streak });
      await this.bookkeep(
        rec.account,
        { lastValuation: "UNKNOWN", unknownStreak: streak, lastEvaluatedAt: nowIso, lastReasons: valuation.reasons, entryHf },
        l,
        handle.signal,
        rec
      );
      if (streak >= this.d.config.unknownEscalationStreak) {
        await this.escalate(rec.account, valuation.reasons, streak);
      }
      return { account: rec.account, valuation: "UNKNOWN", hf: null, fired: null, dispatch: null };
    }

    // RT-20261124-9: collateral the pool counts and the keeper does not value no longer switches protection off — it
    // is counted as worth zero. The owner is told once (and again if it grows), not blamed for it: anyone can send it.
    await this.noteUntracked(rec.account, valuation.untrackedCollateralBase, l);

    // ---- NO_DEBT: everything re-arms (HF = +∞) -------------------------
    const hf = valuation.kind === "OK" ? valuation.hf : Number.POSITIVE_INFINITY;
    const { ladder: startState, refires, rearmedIds, cappedHistory, lastResortRefireBoundReached } = this.reArmIneffective(rec, hf, ladder, l);
    // RT-20261203-4: past the total bound the keeper stops re-arming the last resort; a person is asked to act, once
    // per episode (the bound is per account per episode, like the refires it counts).
    if (lastResortRefireBoundReached) await this.noteLastResortRefireBound(rec, l);
    const step = stepLadder(ladder, startState, hf);

    if (!step.fire) {
      // Nothing to dispatch: persist ladder state / re-arms / episode end.
      const patch: Partial<AccountRecord> = {
        ladder: step.next,
        lastHf: Number.isFinite(hf) ? hf : null,
        lastValuation: valuation.kind,
        lastEvaluatedAt: nowIso,
        unknownStreak: 0,
        rungRefires: refires,
        cappedHistory,
        entryHf,
      };
      if (step.episodeEnded) {
        patch.episode = null;
        // the refire bound is per episode (review of 114): carried over, a rung capped once stayed capped in every later
        // episode — the perps monitor already clears it here (PK-9)
        patch.rungRefires = {};
        this.lastResortRefireBoundTold.delete(rec.account.toLowerCase());
      }
      if (step.rearmed.length) l.info("rungs re-armed", { rungs: step.rearmed.map((r) => r.id), hf });
      if (step.episodeEnded) l.info("episode ended — account healthy again", { episode: rec.episode });
      await this.bookkeep(rec.account, patch, l, handle.signal, rec);
      if (valuation.kind === "OK") await this.checkGrant(rec.account, l, handle.signal);
      return { account: rec.account, valuation: valuation.kind, hf: Number.isFinite(hf) ? hf : null, fired: null, dispatch: null };
    }

    // ---- a rung fired: ONE atomic write, then dispatch --------------------
    if (valuation.kind !== "OK") throw new Error("invariant: rung fired without an OK valuation");
    const okValuation = valuation;
    const fire = step.fire;
    if (handle.signal.aborted) throw new AbortedError(`evaluate ${rec.account}`, handle.signal.reason);
    let record: DispatchRecord;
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
        // A more severe rung subsumes any unfinished milder action for this
        // account: mark it so resume does not replay it after this one.
        for (const d of s.dispatches) {
          // A record an observe-only process left for a keeper (its send may be out) is not superseded (Next up 49).
          if (d.account === rec.account && (d.status === "PENDING" || d.status === "FAILED" || d.status === "REFUSED" || d.status === "LOGGED_ONLY") && d.error !== OBSERVE_ONLY_LEFT_FOR_KEEPER) {
            d.status = "SUPERSEDED";
            d.error = `superseded by ${key}`;
            d.updatedAt = nowIso;
          }
        }
        const d: DispatchRecord = {
          key,
          account: rec.account,
          episode: a.episode,
          seq,
          action: fire.action,
          rung: fire.id,
          hf: okValuation.hf,
          // The threshold this rung re-arms at, from THIS account's ladder: the dispatcher sizes a
          // repay to it (A4); a resumed record is judged against the router's ladder then (RT-20261126-36).
          disarmHf: fire.disarmHf,
          // RT-20261126-36: the entry HF this ladder came from — a resume compares it with the router's record then.
          entryHf,
          status: "PENDING",
          attempts: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        s.dispatches.push(d);
        a.ladder = step.next;
        a.lastHf = okValuation.hf;
        a.lastValuation = "OK";
        a.lastEvaluatedAt = nowIso;
        a.unknownStreak = 0;
        a.rungRefires = refires;
        a.cappedHistory = cappedHistory;
        a.entryHf = entryHf;
        return structuredClone(d);
      });
    } catch (e) {
      // The idempotency record could not be persisted. Acting without it
      // would risk a double unwind after a crash; NOT acting leaves the
      // position exposed. Fail closed and shout: this is an operator page.
      l.error("STORE WRITE FAILED BEFORE DISPATCH — refusing to act without an idempotency record", {
        rung: fire.id,
        hf: okValuation.hf,
        error: errMsg(e),
      });
      await this.escalate(rec.account, [`store write failed before dispatch: ${errMsg(e)}`], 0, "store-failure");
      this.fatal(e);
      return { account: rec.account, valuation: "OK", hf: okValuation.hf, fired: fire.id, dispatch: null, error: errMsg(e) };
    }

    l.warn("rung fired", {
      rung: fire.id,
      action: fire.action,
      hf: okValuation.hf,
      rungHf: fire.hf,
      disarmHf: fire.disarmHf,
      entryHf,
      episode: record.episode,
      key: record.key,
      crossed: step.crossed.map((r) => r.id),
      rearmedFirst: rearmedIds,
      collateral: okValuation.dominantCollateral.symbol,
    });
    await this.emit({
      kind: "rung-fired",
      severity: fire.id === this.lastResortRung.id ? "critical" : "warn",
      account: rec.account,
      owner: rec.owner,
      rung: fire.id,
      action: fire.action,
      hf: okValuation.hf,
      key: record.key,
      detail: { episode: record.episode, collateral: okValuation.dominantCollateral.symbol },
    });

    let result: DispatchResult;
    try {
      result = await withDeadline(`dispatch ${record.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () =>
        this.d.dispatcher.dispatch(
        {
          record,
          valuation: okValuation,
          persistBeforeSend: this.preSend(record),
          persistVersions: this.preVersion(record),
          // RT-20261124-12 (Next up 40): a send still queued behind others past this tick's deadline is not broadcast.
          sendByMs: this.now().getTime() + this.d.config.dispatchDeadlineMs,
          // The grant (expiry included) is SURFACED, not discarded: a dashboard
          // can now say "protection expires in N days" instead of the user
          // finding out on day 31 that nothing fires any more (audit C-MED-3).
          onGrantRead: (g) => {
            void this.bookkeep(
              rec.account,
              {
                grant: {
                  target: g.target,
                  selector: g.selector,
                  active: g.active,
                  allowCallback: g.allowCallback,
                  expiry: g.expiry,
                  checkedAt: this.now().toISOString(),
                },
              },
              l,
              handle.signal
            );
          },
        },
        handle.signal
        )
      );
    } catch (e) {
      if (e instanceof DeadlineError) {
        // One account's wedged dispatch must not consume the tick: leave the
        // record for the (bounded, quarantining) resume path and move on.
        await this.quarantineOrCount(record, l);
        handle.bump();
        return { account: rec.account, valuation: "OK", hf: okValuation.hf, fired: fire.id, dispatch: null, error: errMsg(e) };
      }
      result = { status: "FAILED", error: errMsg(e) };
    }
    handle.bump();
    await this.recordResult(record, result, l, handle.signal);
    return { account: rec.account, valuation: "OK", hf: okValuation.hf, fired: fire.id, dispatch: result };
  }

  /**
   * The ladder this account runs on (BUILD-PLAN-2026-09-12 D7 / A4): `ladderFor(entryHf)` for the
   * entry HF the router recorded at its open, read fresh each tick. Every fallback is the FLOOR's
   * ladder, said out loud:
   *   • no reader (no router configured) or the router reads 0 → `entryHf: null`, the floor's;
   *   • the read fails → the last value the store holds, if any, else the floor's, at warn;
   *   • a record under `MIN_LADDER_ENTRY_HF` (a floor set inside the "rungs collapse" band the
   *     plan flags) → the floor's, at error: that floor is the operator's to raise.
   * The derived ladder still passes the keeper's own shape check; it cannot fail it by
   * construction, and if it ever did the floor's ladder runs and the reason is logged.
   */
  private async resolveLadder(
    rec: AccountRecord,
    signal: AbortSignal,
    l: Logger
  ): Promise<{ ladder: readonly LadderRung[]; entryHf: number | null }> {
    const floor = { ladder: this.d.ladder, entryHf: null };
    let entryHf: number | null = rec.entryHf ?? null;
    if (this.d.entryHf) {
      try {
        const read = await this.d.entryHf.read(rec.account, signal);
        entryHf = read > 0 ? read : null;
      } catch (e) {
        if (e instanceof AbortedError || signal.aborted) throw e;
        l.warn("entry HF read failed — keeping the last recorded value", { error: errMsg(e), entryHf });
      }
    }
    if (entryHf === null) {
      if (rec.entryHf) l.info("entry HF record gone (router reads 0) — the floor's ladder runs", { was: rec.entryHf });
      return floor;
    }
    if (entryHf < MIN_LADDER_ENTRY_HF) {
      l.error("recorded entry HF is under the least the ladder can be derived from — the floor's ladder runs; raise the registry floor", {
        entryHf,
        min: MIN_LADDER_ENTRY_HF,
      });
      return { ladder: this.d.ladder, entryHf };
    }
    try {
      const ladder = ladderFor(entryHf);
      validateLadder(ladder);
      if (rec.entryHf !== entryHf) {
        l.info("ladder derived from the recorded entry HF", { entryHf, rungs: ladder.map((r) => `${r.id}<${r.hf}/≥${r.disarmHf}`) });
      }
      return { ladder, entryHf };
    } catch (e) {
      l.error("ladder could not be derived from the recorded entry HF — the floor's ladder runs", { entryHf, error: errMsg(e) });
      return { ladder: this.d.ladder, entryHf };
    }
  }

  /**
   * Re-arm a rung whose action CONFIRMED but did not clear it.
   *
   * A rung that fires, sends a transaction that succeeds, and leaves the health
   * factor exactly where it was (the classic case: the close was sized on dust)
   * used to latch until HF climbed all the way to its disarm — a whole 0.15-wide
   * band during which the keeper watched the position rot (audit C-MED-2).
   * Bounded by `maxRungRefires` per rung so it can never become a loop, and
   * never applied while a dispatch for the account is still in flight.
   */
  private reArmIneffective(
    rec: AccountRecord,
    hf: number,
    ladder: readonly LadderRung[],
    l: Logger
  ): { ladder: LadderState; refires: Record<string, number>; rearmedIds: string[]; cappedHistory: Record<string, CappedHistory>; lastResortRefireBoundReached: boolean } {
    const refires: Record<string, number> = { ...(rec.rungRefires ?? {}) };
    let lastResortRefireBoundReached = false;
    // Next up 115: fold every rung's capped records into its summary on every evaluation, before any early return, so
    // a prune can never take one that was not folded yet.
    const cappedHistory = foldEpisode(rec.cappedHistory, rec.episode, this.d.store.listDispatches({ account: rec.account }));
    if (!Number.isFinite(hf) || rec.ladder.fired.length === 0) return { ladder: rec.ladder, refires, rearmedIds: [], cappedHistory, lastResortRefireBoundReached };
    const live = this.d.store
      .listDispatches({ account: rec.account })
      .filter((d) => d.status === "PENDING" || d.status === "SENT");
    if (live.length) return { ladder: rec.ladder, refires, rearmedIds: [], cappedHistory, lastResortRefireBoundReached };

    const byRung = new Map<string, DispatchRecord>();
    const thisEpisode = this.d.store.listDispatches({ account: rec.account }).filter((d) => rec.episode === null || d.episode === rec.episode);
    for (const d of thisEpisode) {
      const prev = byRung.get(d.rung);
      if (!prev || d.seq > prev.seq) byRung.set(d.rung, d);
    }
    const rearmedIds: string[] = [];
    const fired = new Set(rec.ladder.fired);
    for (const id of [...fired]) {
      const rung = ladder.find((r) => r.id === id);
      if (!rung || hf >= rung.hf) continue; // already cleared, or the normal disarm applies
      const last = byRung.get(id);
      // K-8 (Next up 49): a rung an observe-only process refused sent nothing — a keeper re-arms it, uncounted.
      if (last && refusedByObserveOnly(last, this.d.dispatcher.mode)) {
        fired.delete(id);
        rearmedIds.push(id);
        l.warn("rung re-armed: an observe-only process refused it, and this process holds a key", { rung: id, hf });
        continue;
      }
      if (!last || last.status !== "CONFIRMED") continue;
      // Never re-arm on a confirmation this very tick produced: the chain state
      // the valuation was read from may predate that transaction.
      if (this.handledThisTick.has(last.key)) continue;
      // Next up 107: a send the per-transaction cap cut short is not an ineffective action — it left ids for the next
      // one. While the leftover keeps falling it re-arms uncounted; otherwise it is counted like any other.
      const cap = cappedRearm(last, thisEpisode.filter((d) => d.rung === id), this.d.config.maxRungRefires > 0, cappedHistory[id]);
      if (cap.free) {
        fired.delete(id);
        rearmedIds.push(id);
        l.warn("capped close re-armed (ids left over), not counted", { rung: id, hf, leftOver: cap.leftOver, lowestBefore: cap.lowestBefore, cappedSends: cap.cappedSends, allowed: cap.allowed });
        continue;
      }
      const used = refires[id] ?? 0;
      if (used >= this.d.config.maxRungRefires) {
        // Next up 114: never give up on the most severe rung while the account is still below it — the rule the Solana
        // and perps monitors already keep. Still counted, so the record shows how far past the cap it went. Bounded
        // by the guards above (a CONFIRMED last record, none live, not this tick's) and, past the cap, by time: anyone
        // can send the account 1 wei of USDC, and a repay-only unwind of it "confirms", so a re-arm comes at most once
        // per `lastResortRetryS` (review of 114). `maxRungRefires` 0 still switches re-arming off, as for `cappedRearm`.
        if (id !== this.lastResortRung.id || this.d.config.maxRungRefires <= 0) continue;
        // RT-20261203-4: and by a TOTAL per episode. Time alone still let a self-owned fleet buy one keeper send per
        // account per window for ever; past this many past-cap re-arms the keeper stops and asks a person instead.
        // `maxLastResortRefires` 0 allows no past-cap re-arm at all.
        const extra = this.d.config.maxLastResortRefires ?? DEFAULT_MAX_LAST_RESORT_REFIRES;
        if (used >= this.d.config.maxRungRefires + extra) {
          lastResortRefireBoundReached = true;
          continue;
        }
        const sinceS = (this.now().getTime() - Date.parse(last.updatedAt)) / 1000;
        const waitS = this.d.config.lastResortRetryS ?? DEFAULT_LAST_RESORT_RETRY_S;
        if (!(sinceS >= waitS)) continue;
        l.warn("last-resort rung re-armed beyond the refire cap — the position is still below it", { rung: id, hf, refires: used + 1, sinceLastS: Math.floor(sinceS) });
      }
      fired.delete(id);
      refires[id] = used + 1;
      rearmedIds.push(id);
    }
    if (rearmedIds.length) {
      l.warn("re-arming rungs whose action did not clear them", { rungs: rearmedIds, hf, refires });
    }
    return { ladder: { fired: [...fired].sort() }, refires, rearmedIds, cappedHistory, lastResortRefireBoundReached };
  }

  /** Post-action bookkeeping. Never throws: a failed write is logged, not fatal. */
  private async recordResult(record: DispatchRecord, result: DispatchResult, l: Logger, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      // A tick the watchdog abandoned must not write stale state over a newer tick's.
      l.warn("bookkeeping skipped: tick was abandoned by the watchdog", { key: record.key, result: result.status });
      return;
    }
    // A refusal that only time clears is retried but is not an attempt (types.ts, `waiting`) — unless it carries a
    // cap (`waitCapS`, Next up 12) and this wait has outlasted it: then it is counted, and escalated below.
    const waitRefusal = result.status === "REFUSED" && result.waiting === true && !result.permanent;
    const waitCapS = waitRefusal ? result.waitCapS : undefined;
    const nowIso = this.now().toISOString();
    // When this run of CAPPED waiting began. Only consecutive capped refusals extend it: any other result — a
    // counted failure, a success, or an uncapped wait such as the venue's SpotFarFromTwap — ends it, so time held
    // by the venue's 300 s guard never counts against the router's 120 s cap (fresh-eyes review of item 12).
    const waitingSince = waitCapS !== undefined ? (record.waitingSince ?? nowIso) : undefined;
    const waitedThisRunS = waitingSince ? Math.floor((Date.parse(nowIso) - Date.parse(waitingSince)) / 1000) : 0;
    const overCap = waitCapS !== undefined && waitedThisRunS >= waitCapS;
    const waiting = waitRefusal && !overCap;
    // Next up 145: a refusal that waits ranks below every failing record in the resume pass (a dropped send does not).
    if (waiting) this.waitedLast.add(record.key);
    else this.waitedLast.delete(record.key);
    // K-8 (Next up 49): an observe-only process re-confirming a keeper's SENT record is not an attempt — keyless hours
    // must not use up the cap a real failure would then hit. RT-20261126-33 (perps' RV-state-3 `reconfirm`): nor is a
    // keeper's own re-confirm of a SENT that has not mined yet — slow ticks used to fill the cap a real failure then hit.
    const reconfirm = result.status === "SENT" && (result.note === OBSERVE_ONLY_SENT_NOTE || record.status === "SENT");
    // RT-20261124-11 (Next up 40, PK-2): a send the node dropped, or whose nonce another transaction took, is re-planned
    // on the next tick — not an attempt, as a wait is not; nor the replay guard's wait on a send still unmined
    // (RT-20261126-33).
    const droppedSend = result.status === "FAILED" && result.waiting === true;
    // When this run of an UNMINED send began — SENT with no receipt, or dropped/replaced and re-sent — so a send that
    // never mines is told (below). The clock carries across drop-and-resend cycles (review of Next up 40: restarting it
    // on every re-send left a send the sequencer always refuses silent for ever).
    const prevUnmined = record.status === "SENT" || (record.status === "FAILED" && UNMINED_WAIT.test(record.error ?? ""));
    const sentWaitingSince = result.status === "SENT" || droppedSend ? (prevUnmined ? (record.waitingSince ?? nowIso) : nowIso) : undefined;
    const patch: Parameters<KeeperStore["updateDispatch"]>[1] = { attempts: waiting || reconfirm || droppedSend ? record.attempts : record.attempts + 1, waitingSince: waitingSince ?? sentWaitingSince };
    switch (result.status) {
      case "NOTIFIED":
        patch.status = "NOTIFIED";
        break;
      case "LOGGED_ONLY":
        patch.status = "LOGGED_ONLY";
        patch.error = result.reason;
        break;
      case "SENT":
        patch.status = "SENT";
        patch.txHash = result.txHash;
        break;
      case "CONFIRMED":
        patch.status = "CONFIRMED";
        patch.txHash = result.txHash;
        if (result.note) {
          // The CONFIRMED-with-shortfall path, end to end (slice F, 2026-09-11): the owner is told
          // ONCE here, at warn; the rung stays fired, `reArmIneffective` re-arms it on the next
          // tick if the health factor is still under it (bounded by `maxRungRefires`), and that
          // retry's world check SUPERSEDES the new record when the paid book has cleared the
          // disarm — or acts again if it has not. Nothing about the note is repeated after this.
          l.warn("dispatch confirmed with a shortfall — the re-armed rung's world check follows up", { key: record.key, note: result.note });
          await this.emit({
            kind: "shortfall",
            severity: "warn",
            account: record.account,
            owner: this.d.store.getAccount(record.account)?.owner,
            rung: record.rung,
            action: record.action,
            hf: record.hf,
            key: record.key,
            txHash: result.txHash,
            reasons: [result.note],
          });
        }
        break;
      case "REFUSED":
        patch.status = "REFUSED";
        patch.error = result.permanent ? `permanent: ${result.reason}` : result.reason;
        break;
      case "SUPERSEDED":
        patch.status = "SUPERSEDED";
        patch.error = result.reason;
        break;
      case "FAILED":
        patch.status = "FAILED";
        patch.error = result.error;
        break;
    }
    this.handledThisTick.add(record.key);
    const level = result.status === "FAILED" || result.status === "REFUSED" || result.status === "LOGGED_ONLY" ? "warn" : "info";
    l[level]("dispatch result", { key: record.key, ...result });
    if (record.action !== "notify") {
      await this.emit({
        kind: "dispatch",
        severity: result.status === "FAILED" || result.status === "REFUSED" ? "warn" : "info",
        account: record.account,
        rung: record.rung,
        action: record.action,
        hf: record.hf,
        key: record.key,
        status: result.status,
        txHash: "txHash" in result ? result.txHash : undefined,
        // A shortfall note was delivered above as its own event; this record-level event carries
        // only reasons and errors, so the owner hears about the shortfall exactly once.
        reasons: "reason" in result ? [result.reason] : "error" in result ? [result.error] : undefined,
      });
    }
    if (result.status === "REFUSED" && result.permanent) {
      // Next up 148: an observe-only refusal is the keeper's own configuration (no key), not the owner's grant.
      if (observeOnlyRefusal(result.reason)) {
        await this.escalate(record.account, [observeOnlyRefusalPage(record.key, result.reason, "KEEPER_PRIVATE_KEY")], record.attempts + 1);
      } else {
        await this.escalate(record.account, [`dispatch ${record.key} refused permanently: ${result.reason}`], record.attempts + 1, "grant-misconfigured");
      }
    }
    if (sentWaitingSince !== undefined) {
      // RT-20261124-11 (Next up 40, the perps rule): an unmined send is not capped, so it must not be silent — a person is
      // told each time it outlasts another `waitingEscalateS`, measured from when it started waiting.
      const limit = this.d.config.waitingEscalateS ?? 600;
      const waitedS = Math.floor((Date.parse(nowIso) - Date.parse(sentWaitingSince)) / 1000);
      const beforeS = prevUnmined && record.waitingSince ? Math.floor((Date.parse(record.updatedAt) - Date.parse(sentWaitingSince)) / 1000) : -1;
      if (waitedS >= limit && Math.floor(waitedS / limit) > Math.max(0, Math.floor(beforeS / limit))) {
        await this.escalate(record.account, [`transaction ${"txHash" in result ? result.txHash : record.txHash} for ${record.key} has not mined for ${waitedS} s (no receipt, or dropped and re-sent) — the protection may never land`], record.attempts);
      }
    }
    if (overCap && result.status === "REFUSED") {
      // A capped wait that outlasted its cap (Next up 12): counted above, so the attempt cap now governs it (the
      // last-resort rung is never abandoned), and a person is told on every refusal past the cap, by its reason.
      await this.escalate(
        record.account,
        [`dispatch ${record.key} has been refused for ${waitedThisRunS} s, longer than this wait can explain (${waitCapS} s) — counted as attempt ${record.attempts + 1}: ${result.reason}`],
        record.attempts + 1
      );
    }
    if (waiting && waitCapS === undefined) {
      // Not counted, so not capped — which is why it must not be silent. A move that holds clears the venue's
      // guard within its window; a wait that outlasts twice that is a market still running, and a person is told
      // on every tick it goes on (the owner can close without the guard). A capped wait is governed by its cap.
      const waitedS = Math.floor((this.now().getTime() - Date.parse(record.createdAt)) / 1000);
      // Next up 106: collateral the keeper counts as zero still counts at the pool, which is usually why the gate
      // reads the account as healthy — say so, rather than leave the hold unexplained.
      const untrackedNote = this.untrackedTold.has(record.account.toLowerCase())
        ? " (this account also holds collateral Oilskin does not value: the keeper counts it as zero, the pool counts it — likely why the gate reads the account as healthy)"
        : "";
      if (result.status === "REFUSED" && result.reason === OBSERVE_ONLY_LEFT_FOR_KEEPER) {
        // Not the LP guard: this process holds no key, and a keeper-mode send of this record may already be out. Told
        // once per record (review of Next up 49), in words that name the fix.
        if (!this.leftForKeeperTold.has(record.key)) {
          this.leftForKeeperTold.add(record.key);
          await this.escalate(record.account, [`dispatch ${record.key}: a keeper-mode send of this record may already be out, and this process holds no KEEPER_PRIVATE_KEY — it is left for a keeper-mode process to confirm or replay; set KEEPER_PRIVATE_KEY`], record.attempts);
        }
      } else if (result.status === "REFUSED" && result.escalateNow) {
        // once per dispatch record: the hold is told at once, not on every tick it lasts
        if (!this.heldByGateTold.has(record.key)) {
          this.heldByGateTold.add(record.key);
          await this.escalate(record.account, [`dispatch ${record.key} is held ${result.heldBy ?? "by the router's health gate"}: ${result.reason}${result.heldBy ? "" : untrackedNote}`], record.attempts);
        }
      } else if (waitedS >= 2 * KEEPER_TWAP_WINDOW_S) {
        await this.escalate(record.account, [`dispatch ${record.key} has waited ${waitedS} s on a guard that holds the keeper's LP close: ${result.reason}${untrackedNote}`], record.attempts);
      }
    }
    try {
      await this.d.store.updateDispatch(record.key, patch, this.now());
    } catch (e) {
      if (!this.fatal(e)) l.error("bookkeeping write failed after dispatch (action already taken)", { key: record.key, error: errMsg(e) });
    }
  }

  /**
   * Queue an account's bookkeeping for the tick's one write (`flushBookkeeping`). RT-20261124-18: each of these used
   * to rewrite the whole store, once per account per tick, so a flood of minted accounts cost a write each, every
   * tick. A patch that changes nothing but `lastEvaluatedAt` is not written at all — so for a quiet account
   * `lastEvaluatedAt` is the last time its state changed. Dispatch records are never queued: they are written before
   * the dispatch, as always. A crash before the flush loses only this tick's re-arm / streak bookkeeping, which the
   * next tick recomputes from the HF it reads.
   */
  /**
   * RT-20261126-9 (Next up 39, K-7, the perps monitor's check ported): while an account with debt is healthy, its grant
   * is re-read at most every `grantCheckEveryS` — a lapsed, revoked or wrong-key grant used to surface only at the repay
   * rung. Not live: told when first seen so. Live and inside `grantExpiryWarnS`: a `grant-expiring` notice once per
   * expiry. A failed read is logged and retried next tick; it never stops the ladder.
   */
  private async checkGrant(account: Address, l: Logger, signal: AbortSignal): Promise<void> {
    const grantFor = this.d.dispatcher.grantFor?.bind(this.d.dispatcher);
    if (!grantFor) return;
    const prev = this.d.store.getAccount(account)?.grant;
    const every = this.d.config.grantCheckEveryS ?? 3_600;
    const nowMs = this.now().getTime();
    if (prev && (nowMs - Date.parse(prev.checkedAt)) / 1000 < every) return;
    // A failed read backs off (review of Next up 39): without it every healthy account re-read on every tick while
    // reads fail, holding an evaluation slot each time.
    const failedAt = this.grantCheckFailedAt.get(account);
    if (failedAt !== undefined && nowMs - failedAt < GRANT_CHECK_RETRY_MS) return;
    let g: Awaited<ReturnType<typeof grantFor>>;
    try {
      g = await grantFor(account, signal);
    } catch (e) {
      if (e instanceof AbortedError || signal.aborted) throw e;
      this.grantCheckFailedAt.set(account, nowMs);
      l.warn("grant check failed — retried after a back-off", { error: errMsg(e) });
      return;
    }
    this.grantCheckFailedAt.delete(account);
    await this.bookkeep(account, { grant: { target: g.target, selector: g.selector, active: g.active, allowCallback: g.allowCallback, expiry: g.expiry, checkedAt: this.now().toISOString() } }, l, signal);
    if (!g.live) {
      // Was the last snapshot live WHEN IT WAS TAKEN? Judged at today's time, a grant that has since simply expired read
      // as never live and was never told (review of Next up 39).
      const prevAtS = prev ? Math.floor(Date.parse(prev.checkedAt) / 1000) : 0;
      const wasLive = !!prev && prev.active && prev.allowCallback && !(prev.expiry > 0 && prev.expiry <= prevAtS);
      // Told once per lapse in this process too, so a store write that did not land cannot repeat it every tick.
      if ((!prev || wasLive) && !this.grantNotLiveTold.has(account)) {
        this.grantNotLiveTold.add(account);
        await this.escalate(account, [`the keeper cannot protect this account: ${g.why} — only the owner can re-grant`], 0, "grant-misconfigured");
      }
      return;
    }
    this.grantNotLiveTold.delete(account);
    const left = g.expiry - g.nowS;
    if (!(g.expiry > 0) || left > (this.d.config.grantExpiryWarnS ?? 7 * 86_400)) return;
    const key = `${account}:${g.expiry}`;
    if (this.expiryTold.has(key) || this.d.store.getAccount(account)?.grantExpiryToldFor === g.expiry) return;
    this.expiryTold.add(key);
    await this.emit({ kind: "grant-expiring", severity: "warn", account, detail: { expiry: g.expiry, secondsLeft: left, target: g.target, selector: g.selector } });
    await this.bookkeep(account, { grantExpiryToldFor: g.expiry }, l, signal);
  }

  private async bookkeep(account: Address, patch: Partial<AccountRecord>, l: Logger, signal?: AbortSignal, current?: AccountRecord): Promise<void> {
    if (signal?.aborted) {
      l.warn("bookkeeping skipped: tick was abandoned by the watchdog");
      return;
    }
    if (current && !changes(current, patch)) return;
    if (!this.inTick) {
      try {
        await this.d.store.updateAccount(account, patch);
      } catch (e) {
        if (!this.fatal(e)) l.error("bookkeeping write failed", { error: errMsg(e) });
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
      if (!this.fatal(e)) log.error("bookkeeping write failed", { accounts: patches.length, error: errMsg(e) });
      return false;
    }
  }

}
