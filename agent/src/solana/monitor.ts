/**
 * The Solana keeper's per-tick work — the twin of `monitors/healthMonitor.ts`, same order, same rules:
 *   1. resume — dispatches a previous process left PENDING / SENT / FAILED / REFUSED / LOGGED_ONLY are
 *      finished FIRST, bounded per tick, each inside its own deadline;
 *   2. discover — every UserAccount the program owns (getProgramAccounts; no cursor to lose);
 *   3. evaluate — every registered account, bounded concurrency, rotating by the store's persisted tick;
 *   4. per account: valuation (a simulated Kamino refresh + Scope + an independent price, fail-closed) →
 *      ladder step with hysteresis → ONE atomic store write (episode, dispatch record, ladder state) →
 *      dispatch → bookkeeping; every rung and escalation goes through the notifier;
 *   5. prune terminal dispatch records.
 * Time comes from the chain (the slot's block time), never the host clock.
 *
 * What is deliberately absent versus Base: venue books and LP ids (one venue, one obligation), the
 * nonce (a Solana signature is persisted before the send instead), and the untracked-collateral class
 * (the program admits one collateral).
 */
import { PublicKey } from "@solana/web3.js";
import { OBSERVE_ONLY_LEFT_FOR_KEEPER, OBSERVE_ONLY_SENT_NOTE, observeOnlyRefusal, observeOnlyRefusalPage, refusedByObserveOnly } from "../dispatch/observeOnly.js";
import { KAMINO_ZCASH_MARKET, MIN_LADDER_ENTRY_HF, ladderBpsFor } from "@zyo/shared";
import { stepLadder, validateLadder, type LadderRung, type LadderState } from "../engine/ladder.js";
import type { Logger } from "../log.js";
import { NotificationNotDelivered, eventNow, type KeeperEvent, type Notifier } from "../notify/notifier.js";
import { AbortedError, DeadlineError, withDeadline } from "../services/deadline.js";
import { DuplicateIdError, isFatalStoreError, KeeperStore, mergeSentVersions, type AccountRecord, type DispatchRecord, type SentVersionRecord } from "../store/keeperStore.js";
import type { PersistSentVersions } from "../dispatch/types.js";
import type { TickHandle } from "../watchdog.js";
import { lostBurnAgeS, lostBurnOf, type SolanaDispatcher, type SolanaDispatchIntent, type SolanaDispatchResult } from "./dispatcher.js";
import type { PairView } from "./pair.js";
import { NULL_ORACLE, grantRemaining, reserveOracleFields, type ReserveView } from "./layouts.js";
import type { DiscoveredSolanaAccount, SolanaReader } from "./reader.js";
import { RESERVE_STATUS, evaluateSolana, type SolanaValuation, type SolanaValuationParams } from "./valuation.js";
import { cappedRearm, foldEpisode, type CappedHistory } from "../monitors/cappedClose.js";
import { lastResortEscalationDue, resumeSlice } from "../monitors/resumeOrder.js";

type Rec = AccountRecord<string>;
type Disp = DispatchRecord<string, string>;

export interface SolanaMonitorConfig {
  concurrency: number;
  unknownEscalationStreak: number;
  maxDispatchAttempts: number;
  maxResumePerTick: number;
  dispatchDeadlineMs: number;
  maxRungRefires: number;
  /** RT-20261126-9 (Next up 39, K-7): how often a healthy account's grant is re-read. Default 3600 s — a design choice. */
  grantCheckEveryS?: number;
  /** A live grant this close to its expiry is told to a person, once per expiry. Default 7 days (the web's warning). */
  grantExpiryWarnS?: number;
  /**
   * RT-20261127-6 (Next up 67): how many times one record's dispatch may stall on a deadline before it is quarantined
   * and its rung re-armed for a fresh record — the Base keeper's `maxRecordStalls` (audit C-HIGH-3), same default 3.
   */
  maxRecordStalls?: number;
  /**
   * Review of RT-20261126-35: how long a record whose Base burn answer was lost (`sentNonce`, no `bridge`) is kept from
   * being abandoned or ended while its search is unresolved — the dispatcher's own hold, the stall window
   * (`bridgeStallS`, default 1800 s). Past it, the record is an ordinary one again.
   */
  lostBurnHoldS?: number;
  /**
   * RT-20261203-10: a crossing whose Base burn has had no finality past the stall window is told to a person, and
   * again each time it outlasts another this many seconds. Default 600 — the Base monitor's `waitingEscalateS`, a
   * design choice.
   */
  waitingEscalateS?: number;
}

/** The Base keeper's `maxRecordStalls` default (`agent/src/config.ts`), used when the Solana config names none. */
const DEFAULT_MAX_RECORD_STALLS = 3;

export interface SolanaMonitorDeps {
  reader: SolanaReader;
  store: KeeperStore<string, string>;
  ladder: readonly LadderRung[];
  dispatcher: SolanaDispatcher;
  log: Logger;
  config: SolanaMonitorConfig;
  valuationParams: SolanaValuationParams;
  /** Fee payer named by the read-only refresh simulation. */
  simPayer: PublicKey;
  /** RT-20261126-9 (Next up 39): the keeper's key, whose grant the standing check reads; default `simPayer`. */
  keeper?: PublicKey;
  now?: () => Date;
  notifier?: Notifier;
  onEscalate?: (e: { account: string; reasons: string[]; streak: number }) => void;
  onFatal?: (e: Error) => void;
}

export interface SolanaAccountOutcome {
  account: string;
  valuation: SolanaValuation["kind"] | "READ_FAILED";
  hf: number | null;
  fired: string | null;
  dispatch: SolanaDispatchResult | null;
  error?: string;
}

export interface SolanaTickReport {
  slot: bigint | null;
  discovered: number;
  resumed: number;
  evaluated: number;
  outcomes: SolanaAccountOutcome[];
  aborted: boolean;
}

const RESUMABLE = new Set<Disp["status"]>(["PENDING", "SENT", "FAILED", "REFUSED", "LOGGED_ONLY"]);

/**
 * A crossing in flight: a burn is out on Base and its USDC is not yet delivered on Solana. Such a record belongs
 * to the stage machine (`dispatcher.confirm` → `advanceBridge`) whatever its status says — a FAILED or REFUSED
 * there is a stage that did not advance this tick (a receipt read that timed out, Circle down, a delivery whose
 * simulation failed), never a reason to run the rung again from scratch, which would close more LP and burn a
 * second time while the first burn's delivery is forgotten (AUDIT 2026-11-16 H-1).
 */
function openBridge(d: Disp): boolean {
  return !!d.bridge && d.bridge.stage !== "delivered";
}

/** USDC base units (6 dp) as text, e.g. "1500.000000". */
function usdcText(raw: string): string {
  const v = BigInt(raw);
  return `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, "0")}`;
}

/**
 * The one sentence a person needs when the keeper cannot finish a crossing (found beside RT-20261126-32): the USDC is
 * burned on Base and NOT delivered, and only a person can deliver it now. Never filed as an owner grant problem.
 */
function undeliveredCrossing(rec: Disp, reason: string): string {
  const b = rec.bridge!;
  return `crossing ${rec.key}: ${usdcText(b.amountUsdc)} USDC burned on Base (burn ${b.burnTxHash}, stage ${b.stage}) is NOT delivered, and the keeper cannot finish it: ${reason}${reason.includes("CROSSCHAIN-RUNBOOK") ? "" : ". Deliver it by hand from the burn hash (CROSSCHAIN-RUNBOOK §3)"}.`;
}

/**
 * A burn that went out on Base but whose result the store refused: containment ABANDONED it without a bridge
 * (`preSendBurn` had already written its closeIds). It still counts as a burn in flight for `bridgeInFlightAgeS`,
 * so the next rung waits out the stall window instead of burning a second time (review of RT-20261126-32).
 */
function unrecordedBurn(d: Disp): boolean {
  return d.status === "ABANDONED" && d.closeIds !== undefined && /could not record the result/.test(d.error ?? "");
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
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  // Items never started are not "evaluated": an aborted tick says so instead of returning a short list.
  if (signal.aborted && i < items.length) throw new AbortedError(`tick (${items.length - i} of ${items.length} accounts not evaluated)`, signal.reason);
  return out;
}

export class SolanaMonitor {
  private readonly now: () => Date;
  private views = new Map<string, DiscoveredSolanaAccount>();
  /**
   * RT-20261126-11 (Next up 34): the resume pass each record was last picked in — the least-recently-tried order. Set
   * when picked, so a record whose resume never returns still moves to the back (review, F3).
   */
  private readonly resumedAtTick = new Map<string, number>();
  /** Next up 145: records whose LAST result was a wait — ranked below every failing record by the resume pass. */
  private readonly waitedLast = new Set<string>();
  /**
   * RT-20261203-10: when each stuck `burn-sent` crossing was last told to a person (ms). In memory: a restart tells
   * once more. Pruned when the record is no longer resumable.
   */
  private readonly burnWaitingToldAt = new Map<string, number>();
  /** RT-20261126-9: accounts and expiries told this process, set before the first await so two readers cannot both tell. */
  private readonly expiryTold = new Set<string>();
  /** Accounts told this process that their grant is not live (cleared when it is live again). */
  private readonly grantNotLiveTold = new Set<string>();
  /** When the standing grant read last failed, per account (back-off). */
  private readonly grantCheckFailedAt = new Map<string, number>();
  /** Next up 38: the attempts count at which each last-resort record past the cap was last escalated (in memory). */
  private readonly lastResortEscalatedAt = new Map<string, number>();
  private resumeTick = 0;
  /** Records whose unrecordable result a person has already been told about (RT-20261126-32). */
  private readonly unrecordedTold = new Set<string>();
  /**
   * Records whose CONFIRMED result this very tick recorded (the Base monitor's `handledThisTick`, fresh-eyes review of
   * Next up 107, L4): the snapshot the tick valued may predate that action — a delivery the RPC has not shown yet — so
   * a capped close is never re-armed FREE on one. The counted re-arm still is, as before 107 (Next up 113).
   */
  private readonly confirmedThisTick = new Set<string>();
  /** Records an observe-only process left for a keeper, already told (review of Next up 54: once, not every tick). */
  private readonly leftForKeeperTold = new Set<string>();
  /**
   * Review of RT-20261127-6 (perps' rule ported): the one attempt per record whose pre-send writes may still land. A
   * dispatch the monitor's deadline gave up on keeps running; its persist — a Base nonce, a Solana signature — is refused
   * once its deadline retired it or a newer attempt began, and when the stored record is no longer one a send may be made
   * for, so it never writes onto, or broadcasts for, a record that was quarantined (ABANDONED) and re-armed meanwhile.
   */
  private readonly liveAttempt = new Map<string, symbol>();
  /** The reserves' farm pair last announced (RT-20261124-27): a change to a non-default pair is said once, by name. */
  private farmsAnnounced = `${PublicKey.default.toBase58()}|${PublicKey.default.toBase58()}`;
  /** RT-20261127-2: the reserves' oracle configuration last announced; starts at shared's dated snapshot. */
  private oraclesAnnounced = (() => {
    const r = KAMINO_ZCASH_MARKET.reserves;
    const n = NULL_ORACLE.toBase58();
    const one = (chain: readonly number[]) => [n, n, n, KAMINO_ZCASH_MARKET.scopeOraclePrices, chain[0], 65535, 65535, 65535].join(",");
    return `${one(r.ZEC.scopePriceChain)}|${one(r.USDC.scopePriceChain)}`;
  })();

  /** RT-20261126-39: deleveraging states already told, per account and state key (in memory: told again after a restart). */
  private readonly deleveragingTold = new Set<string>();
    /** RT-20261126-38: the reserves' klend status last announced ("zec|usdc"); both Active in the dated facts read. */
  private statusAnnounced = `${RESERVE_STATUS.active}|${RESERVE_STATUS.active}`;

  constructor(private readonly d: SolanaMonitorDeps) {
    validateLadder(d.ladder);
    if (!(d.config.concurrency >= 1)) throw new RangeError("concurrency must be ≥ 1");
    this.now = d.now ?? (() => new Date());
  }

  private get lastResortRung(): LadderRung {
    return [...this.d.ladder].sort((a, b) => a.severity - b.severity)[this.d.ladder.length - 1];
  }

  /**
   * The ladder THIS account runs on (the twin of `HealthMonitor.resolveLadder`): derived from the entry HF
   * the program recorded at the account's last borrow (`UserAccount.entry_hf_bps`, BUILD-PLAN D7 /
   * SOLANA-ARCHITECTURE §14.2) with the same INTEGER rule the program applies (`ladderBpsFor`), so the rung
   * the keeper names is the rung `keeper_protect` expects; the floor's ladder (`deps.ladder`) when there is
   * no usable record, and the record says so (`entryHf: null`).
   */
  private resolveLadder(view: DiscoveredSolanaAccount | undefined): { ladder: readonly LadderRung[]; entryHf: number | null } {
    const e = view ? Number(view.view.entryHfBps) : 0;
    if (!Number.isFinite(e) || e < MIN_LADDER_ENTRY_HF * 10_000) return { ladder: this.d.ladder, entryHf: null };
    try {
      const bps = ladderBpsFor(e);
      const ladder = bps.map((r, i) => ({ id: r.id, hf: r.hfBps / 10_000, disarmHf: r.disarmHfBps / 10_000, severity: r.severity, action: this.d.ladder[i]!.action }));
      validateLadder(ladder);
      return { ladder, entryHf: e / 10_000 };
    } catch {
      return { ladder: this.d.ladder, entryHf: null };
    }
  }

  /**
   * Deliver one event; never throws. Returns whether it was TOLD — RT-20261126-39 (triage): a caller that tells a state
   * once marks it told only when this is true. Told = a person-facing channel took it (review W9-R4: even when another
   * channel, a broken webhook say, refused it — else the critical page went out again every tick), or it was delivered
   * and no channel reaches a person at all (nobody to retry for; true with no notifier, too).
   */
  private async emit(e: Omit<KeeperEvent, "at">): Promise<boolean> {
    const n = this.d.notifier;
    if (!n) return true;
    try {
      const d = await n.deliver(eventNow({ ...e, detail: { chain: "solana", ...(e.detail ?? {}) } }, this.now));
      return d.personReached || !n.hasPersonChannel;
    } catch (err) {
      /* MultiNotifier logged it; delivery never breaks a tick */
      return err instanceof NotificationNotDelivered && err.personReached;
    }
  }

  private async escalate(account: string, reasons: string[], streak: number, kind: KeeperEvent["kind"] = "escalation"): Promise<boolean> {
    try {
      this.d.onEscalate?.({ account, reasons, streak });
    } catch (e) {
      this.d.log.error("escalation hook threw", { error: errMsg(e) });
    }
    // The owner rides on every account event, so whatever receives the webhook can route by owner (2026-11-23).
    return this.emit({ kind, severity: "critical", account, owner: this.d.store.getAccount(account)?.owner, reasons, detail: { streak } });
  }

  /**
   * RT-20261124-27: Kamino's market owner switched a farm on (or changed one). The keeper now passes the farm accounts
   * and creates the obligation's user state itself, so nothing breaks — but it is the event that once locked every
   * exit, so a person hears about it, once per change, by name.
   */
  private async announceFarms(zecCollateral: PublicKey, usdcDebt: PublicKey): Promise<void> {
    const key = `${zecCollateral.toBase58()}|${usdcDebt.toBase58()}`;
    if (key === this.farmsAnnounced) return;
    this.farmsAnnounced = key;
    const on = !zecCollateral.equals(PublicKey.default) || !usdcDebt.equals(PublicKey.default);
    this.d.log.warn(on ? "a Kamino farm is on for the ZCASH reserves (RT-20261124-27)" : "the Kamino farms on the ZCASH reserves are off again", { zecCollateralFarm: zecCollateral.toBase58(), usdcDebtFarm: usdcDebt.toBase58() });
    await this.emit({
      kind: "notify",
      severity: "warn",
      reasons: [
        on
          ? `Kamino switched a farm on for the ZCASH market (ZEC collateral farm ${zecCollateral.toBase58()}, USDC debt farm ${usdcDebt.toBase58()}). The keeper passes the farm accounts and creates each position's farm state before acting (RT-20261124-27).`
          : "Kamino's farms on the ZCASH market are off again.",
      ],
      detail: { zecCollateralFarm: zecCollateral.toBase58(), usdcDebtFarm: usdcDebt.toBase58() },
    });
  }

  /**
   * RT-20261127-2: Kamino's market owner moved a reserve's price feed or chain, or added a Pyth / Switchboard
   * feed. The keeper and the program follow the reserves' own config, so nothing breaks; this is said once per
   * change so a person knows the venue changed under the positions.
   */
  private async announceOracles(zec: ReserveView, usdc: ReserveView): Promise<void> {
    const one = (r: ReserveView) => [...reserveOracleFields(r).map((k) => k.toBase58()), ...r.scopePriceChain].join(",");
    const key = `${one(zec)}|${one(usdc)}`;
    if (key === this.oraclesAnnounced) return;
    this.oraclesAnnounced = key;
    this.d.log.warn("Kamino changed the ZCASH reserves' oracle configuration (RT-20261127-2)", { zec: one(zec), usdc: one(usdc) });
    await this.emit({
      kind: "notify",
      severity: "warn",
      reasons: [
        `Kamino changed the price oracles of the ZCASH market's reserves (ZEC: ${one(zec)}; USDC: ${one(usdc)} — Pyth, Switchboard price, Switchboard TWAP, Scope feed, Scope chain). The keeper and the Oilskin program follow each reserve's own configuration (RT-20261127-2).`,
      ],
      detail: { zec: one(zec), usdc: one(usdc) },
    });
  }

  /**
   * RT-20261126-38: Kamino set a ZCASH reserve Obsolete (its wind-down) or Hidden (off its listings). Neither stops a
   * repay or klend's liquidation, so the keeper keeps protecting; an Obsolete USDC reserve beside an Active ZEC one
   * stops every keeper SALE (klend refuses the withdraw). Said once per change, by name — the owners' cue to act.
   */
  private async announceReserveStatus(zec: ReserveView, usdc: ReserveView): Promise<void> {
    const key = `${zec.status}|${usdc.status}`;
    if (key === this.statusAnnounced) return;
    this.statusAnnounced = key;
    const name = (st: number) => (st === RESERVE_STATUS.active ? "Active" : st === RESERVE_STATUS.obsolete ? "Obsolete" : st === RESERVE_STATUS.hidden ? "Hidden" : `unknown (${st})`);
    const allActive = zec.status === RESERVE_STATUS.active && usdc.status === RESERVE_STATUS.active;
    const noSale = usdc.status === RESERVE_STATUS.obsolete && zec.status === RESERVE_STATUS.active;
    this.d.log.warn("Kamino changed the ZCASH reserves' status (RT-20261126-38)", { zec: name(zec.status), usdc: name(usdc.status) });
    await this.emit({
      kind: "notify",
      severity: allActive ? "info" : "warn",
      reasons: [
        allActive
          ? "Kamino's ZCASH reserves are both Active again."
          : `Kamino set the ZCASH market's reserves to ZEC ${name(zec.status)}, USDC ${name(usdc.status)}. Obsolete is Kamino's wind-down: no new borrows or deposits, while repays and Kamino's own liquidations go on. The keeper keeps protecting with repays${noSale ? "; it cannot sell ZEC while the USDC reserve is Obsolete (Kamino refuses the withdraw), so only the Account's own USDC, or the owner's repay or close, can lift a falling position" : ""}. (RT-20261126-38)`,
      ],
      detail: { zecStatus: zec.status, usdcStatus: usdc.status },
    });
  }

  private fatal(e: unknown): boolean {
    if (!isFatalStoreError(e)) return false;
    this.d.log.error("STORE UNUSABLE — stopping (a keeper that cannot record what it did must not act)", { error: errMsg(e) });
    this.d.onFatal?.(e as Error);
    return true;
  }

  async tick(handle: TickHandle): Promise<SolanaTickReport> {
    const log = this.d.log;
    const report: SolanaTickReport = { slot: null, discovered: 0, resumed: 0, evaluated: 0, outcomes: [], aborted: false };
    this.confirmedThisTick.clear();
    try {
      report.resumed = await this.resumePending(handle, log);
      handle.bump();

      let slot: bigint;
      let nowS: bigint;
      try {
        slot = await this.d.reader.slot(handle.signal);
        nowS = await this.d.reader.blockTime(slot, handle.signal);
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        log.error("head read failed — no evaluation this tick", { error: errMsg(e) });
        return report;
      }
      report.slot = slot;
      const drift = Math.abs(Number(nowS) - Math.floor(this.now().getTime() / 1000));
      if (drift > 300) log.warn("host clock drifts from the chain", { driftS: drift });
      handle.bump();

      try {
        report.discovered = await this.discover(slot, handle, log);
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        log.error("discovery failed — evaluating the accounts already registered", { error: errMsg(e) });
      }

      const tick = await this.d.store.nextTick();
      const all = this.d.store.listAccounts();
      const rotated = all.length ? [...all.slice(tick % all.length), ...all.slice(0, tick % all.length)] : [];
      const outcomes = await mapBounded(
        rotated,
        this.d.config.concurrency,
        async (rec) => {
          try {
            return await this.evaluateOne(rec, slot, nowS, handle, log);
          } catch (e) {
            if (e instanceof AbortedError || handle.signal.aborted) throw e;
            if (this.fatal(e)) throw e;
            log.error("account evaluation failed", { account: rec.account, error: errMsg(e) });
            return { account: rec.account, valuation: "READ_FAILED" as const, hf: null, fired: null, dispatch: null, error: errMsg(e) };
          }
        },
        handle.signal
      );
      report.outcomes = outcomes;
      report.evaluated = outcomes.length;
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
      handle.end();
    }
  }

  // ---- 1. resume ------------------------------------------------------------

  private async resumePending(handle: TickHandle, log: Logger): Promise<number> {
    const candidates = this.d.store.listDispatches().filter((d) => RESUMABLE.has(d.status));
    // RT-20261126-11 (Next up 34), as the Base monitor: half the budget by priority (confirms and open crossings, then
    // what the keeper can still act on, then last resorts at the cap), the rest least-recently-tried of any tier. A
    // window sliding one record per tick (AUDIT 2026-11-16 L-2's rotation) let a Sybil fleet push a victim's retry out
    // for L − budget ticks; strict tiers would let crossings stuck on an outage starve every retry (review, F4).
    this.resumeTick += 1;
    // Unseen records start as tried just before this pass (the main path just tried them) — after every record taken
    // in an earlier pass, before any taken in this one; each picked one is stamped when taken up.
    for (const c of candidates) if (!this.resumedAtTick.has(c.key)) this.resumedAtTick.set(c.key, this.resumeTick - 0.5);
    const slice = resumeSlice(candidates, { maxAttempts: this.d.config.maxDispatchAttempts, budget: this.d.config.maxResumePerTick, isOpen: (r) => !!openBridge(r), waiting: (r) => this.waitedLast.has(r.key), isLastResort: (r) => r.rung === this.lastResortRung.id, turn: this.resumeTick, lastTried: (r) => this.resumedAtTick.get(r.key) ?? -1 });
    const live = new Set(candidates.map((c) => c.key));
    for (const k of this.resumedAtTick.keys()) if (!live.has(k)) this.resumedAtTick.delete(k);
    for (const k of this.waitedLast) if (!live.has(k)) this.waitedLast.delete(k);
    for (const k of this.lastResortEscalatedAt.keys()) if (!live.has(k)) this.lastResortEscalatedAt.delete(k);
    for (const k of this.burnWaitingToldAt.keys()) if (!live.has(k)) this.burnWaitingToldAt.delete(k);
    if (slice.length < candidates.length) log.info("resume budget reached — the rest wait for the next tick", { pending: candidates.length, resuming: slice.length });
    let n = 0;
    for (const rec of slice) {
      if (handle.signal.aborted) break;
      this.resumedAtTick.set(rec.key, this.resumeTick);
      const l = log.child({ key: rec.key, account: rec.account });
      // An episode that ended (account healthy again) makes the record moot — except a crossing in flight: the
      // USDC is already burned on Base and is delivered whether or not the account still needs it (M-3).
      const acct = this.d.store.getAccount(rec.account);
      const crossing = openBridge(rec);
      // Review of RT-20261126-35: a record whose Base burn answer was lost is searched for before it is ended or
      // abandoned — inside the hold window it is kept like a crossing; past it, it is an ordinary record again.
      const lostHeld = this.lostHeld(rec);
      if (acct && acct.episode !== rec.episode && !crossing && !lostHeld) {
        await this.setStatus(rec, "SUPERSEDED", "episode ended before this record was resumed", l);
        continue;
      }
      if (rec.status !== "SENT") {
        // An open crossing is never ended here, even on a "permanent:" refusal: its USDC is burned on Base and not
        // delivered, a refusal from configuration (observe-only, no lookup table) clears once it is fixed, and ending
        // it could let a second burn through. It is confirmed again; recordResult tells a person (found beside
        // RT-20261126-32).
        // Not a record still tracking a lost-answer burn inside its hold (fresh-eyes review, M2): abandoned, it would never be
        // searched again, and a burn landing after would be burned USDC no record names. The owner was told already.
        if (rec.error?.includes("permanent:") && !crossing && !lostHeld) {
          // A refusal only the owner can clear (grant not live, rung excluded): retrying is noise — Base's rule.
          // Exception (Next up 148): an observe-only refusal is the keeper process's own configuration (no key) —
          // the operator restarts with the key, the owner has nothing to re-grant — so it is paged as such.
          await this.setStatus(rec, "ABANDONED", rec.error, l);
          if (observeOnlyRefusal(rec.error)) {
            await this.escalate(rec.account, [observeOnlyRefusalPage(rec.key, rec.error, "KEEPER_SOLANA_KEYPAIR")], rec.attempts);
          } else {
            await this.escalate(rec.account, [`dispatch ${rec.key} needs the owner: ${rec.error}`], rec.attempts, "grant-misconfigured");
          }
          continue;
        }
        // A crossing is never abandoned for its attempt count: what is left is reading a receipt, asking Circle and
        // delivering — idempotent, spending nothing of the user's — and abandoning it loses the burned USDC.
        // `recordResult` escalates it once at the cap instead (H-1).
        if (rec.attempts >= this.d.config.maxDispatchAttempts && rec.rung !== this.lastResortRung.id && !crossing && !lostHeld) {
          await this.setStatus(rec, "ABANDONED", `gave up after ${rec.attempts} attempts: ${rec.error ?? "?"}`, l);
          l.error("dispatch ABANDONED — human intervention required", { attempts: rec.attempts, lastError: rec.error });
          await this.escalate(rec.account, [`dispatch ${rec.key} abandoned: ${rec.error ?? "?"}`], rec.attempts);
          continue;
        }
      }
      let result: SolanaDispatchResult;
      try {
        // Next up 147: a PENDING action record reaching an observe-only process's resume pass was never answered by
        // this process (its own fires are answered, REFUSED by name, on the fire path): a keeper's, interrupted before
        // its first send (a signature is persisted before any broadcast, so it may already be out). It is left for a
        // keeper, as the keeper wrote it — refused here, it was ABANDONED next pass and its history lost.
        result =
          this.d.dispatcher.mode === "observe-only" && rec.status === "PENDING" && rec.action !== "notify" && !crossing
            ? { status: "FAILED", waiting: true, error: OBSERVE_ONLY_LEFT_FOR_KEEPER }
            : await withDeadline(`resume ${rec.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () =>
                rec.status === "SENT" || crossing ? this.d.dispatcher.confirm(rec, handle.signal, { persistBaseVersions: this.preVersionBurn(rec) }) : this.d.dispatcher.dispatch(this.dispatchIntent(rec, l), handle.signal)
              );
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        if (e instanceof DeadlineError) {
          this.liveAttempt.delete(rec.key); // retired: nothing it left running may persist or send for it now
          this.waitedLast.delete(rec.key); // its last result was not a wait
          l.error("resumed dispatch exceeded its deadline — moving on", { error: errMsg(e) });
          // Next up 145 (L1): a dispatch that always times out is an attempt — uncounted, a PENDING record sat at the
          // top of the resume order for ever. Not for a confirm (a send or crossing is out). Either way the pass moves on (`bump`).
          if (!(rec.status === "SENT" || crossing)) {
            try {
              await this.d.store.updateDispatch(rec.key, { attempts: rec.attempts + 1, error: `resume exceeded its ${this.d.config.dispatchDeadlineMs} ms deadline` }, this.now());
            } catch (we) {
              if (isFatalStoreError(we)) throw we;
              l.error("bookkeeping write failed", { error: errMsg(we) });
            }
          }
          await this.stallOrQuarantine(rec, e, l);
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

  private async discover(slot: bigint, handle: TickHandle, log: Logger): Promise<number> {
    const found = await this.d.reader.discover(handle.signal);
    this.views = new Map(found.map((f) => [f.account.toBase58(), f]));
    let registered = 0;
    for (const f of found) {
      const id = f.account.toBase58();
      if (this.d.store.getAccount(id)) continue;
      try {
        await this.d.store.registerAccount({ account: id, owner: f.view.owner.toBase58(), discoveredAtBlock: slot }, this.now());
        registered++;
        log.info("account discovered", { account: id, owner: f.view.owner.toBase58() });
      } catch (e) {
        if (e instanceof DuplicateIdError) continue;
        throw e;
      }
    }
    return registered;
  }

  // ---- 4/5. evaluate one account -------------------------------------------

  private async evaluateOne(rec: Rec, slot: bigint, nowS: bigint, handle: TickHandle, log: Logger): Promise<SolanaAccountOutcome> {
    const l = log.child({ account: rec.account });
    const nowIso = this.now().toISOString();
    let valuation: SolanaValuation;
    let view = this.views.get(rec.account);
    // RT-20261127-9 (Next up 72): the views live in memory and only a scan that succeeds fills them, so after a restart
    // while getProgramAccounts fails every registered account had none. An account with no view is read by its own
    // address; "not found" is kept for one the chain answered as missing, and a read that failed says so.
    let readError: string | null = null;
    if (!view) {
      try {
        const own = await this.d.reader.readAccount(new PublicKey(rec.account), handle.signal);
        if (own) {
          view = { account: new PublicKey(rec.account), view: own };
          this.views.set(rec.account, view);
        }
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        readError = errMsg(e);
      }
    }
    if (!view) {
      valuation = { kind: "UNKNOWN", reasons: [readError ? `the account could not be read by its address (discovery did not list it this tick): ${readError}` : "account not found on chain this tick"] };
    } else {
      try {
        const snap = await this.d.reader.snapshot(view.account, view.view, this.d.simPayer, handle.signal);
        await this.announceFarms(snap.zecReserve.farmCollateral, snap.usdcReserve.farmDebt);
        await this.announceOracles(snap.zecReserve, snap.usdcReserve);
        await this.announceReserveStatus(snap.zecReserve, snap.usdcReserve);
        valuation = evaluateSolana(snap, this.d.valuationParams);
      } catch (e) {
        if (e instanceof AbortedError || handle.signal.aborted) throw e;
        valuation = { kind: "UNKNOWN", reasons: [`read failed: ${errMsg(e)}`] };
      }
    }
    void slot;
    void nowS;
    handle.bump();

    if (valuation.kind === "UNKNOWN") {
      const streak = rec.unknownStreak + 1;
      l.warn("valuation UNKNOWN — fail closed, no action", { reasons: valuation.reasons, streak });
      await this.bookkeep(rec.account, { lastValuation: "UNKNOWN", unknownStreak: streak, lastEvaluatedAt: nowIso, lastReasons: valuation.reasons }, l);
      if (streak >= this.d.config.unknownEscalationStreak) await this.escalate(rec.account, valuation.reasons, streak);
      return { account: rec.account, valuation: "UNKNOWN", hf: null, fired: null, dispatch: null };
    }

    // RT-20261126-39: a state under which Kamino may liquidate at ANY health factor is told to the owner, once per state —
    // marked told only once a delivery of it succeeded (triage: a failed delivery is tried again next tick while the
    // state lasts, never dropped).
    if (valuation.kind === "OK" && valuation.deleveraging?.length) {
      const fresh = valuation.deleveraging.filter((d) => !this.deleveragingTold.has(`${rec.account}|${d.key}`));
      if (fresh.length) {
        l.error("Kamino may liquidate this position whatever its health factor (RT-20261126-39)", { states: fresh.map((d) => d.key) });
        if (await this.escalate(rec.account, fresh.map((d) => d.text), 0)) for (const d of fresh) this.deleveragingTold.add(`${rec.account}|${d.key}`);
        else l.warn("the deleveraging warning was not delivered — told again next tick while the state lasts", { states: fresh.map((d) => d.key) });
      }
    }

    const hf = valuation.kind === "OK" ? valuation.hf : Number.POSITIVE_INFINITY;
    const { ladder, entryHf } = this.resolveLadder(view);
    const { ladder: startState, refires, rearmedIds, cappedHistory } = this.reArmIneffective(rec, hf, l, ladder);
    const step = stepLadder(ladder, startState, hf);

    if (!step.fire) {
      const patch: Partial<Rec> = { ladder: step.next, lastHf: Number.isFinite(hf) ? hf : null, lastValuation: valuation.kind, lastEvaluatedAt: nowIso, unknownStreak: 0, rungRefires: refires, cappedHistory, entryHf };
      // PK-9 (Next up 54, RT-20261126-5): the refire bound is per episode, as on Base and perps — not per store lifetime.
      if (step.episodeEnded) {
        patch.episode = null;
        patch.rungRefires = {};
      }
      if (step.rearmed.length) l.info("rungs re-armed", { rungs: step.rearmed.map((r) => r.id), hf });
      if (step.episodeEnded) l.info("episode ended — account healthy again", { episode: rec.episode });
      await this.bookkeep(rec.account, patch, l);
      if (valuation.kind === "OK") await this.checkGrant(rec.account, view, nowS, l, handle.signal);
      return { account: rec.account, valuation: valuation.kind, hf: Number.isFinite(hf) ? hf : null, fired: null, dispatch: null };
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
        for (const d of s.dispatches) {
          // A crossing in flight is not superseded by a more severe rung: its burn is out and still to deliver (H-1).
          // Nor, in an observe-only process, a keeper's record whose send may be out (review of Next up 54, as Base).
          const keepersSend = this.d.dispatcher.mode === "observe-only" && (d.sentNonce !== undefined || d.txHash !== undefined);
          // RT-20261126-35 (triage bypass): nor a record whose Base burn may be out (nonce persisted, answer lost, no
          // bridge) — superseded, its burn would never be searched for or tracked; it is the in-flight burn this firing waits on.
          const lostBurn = d.sentNonce !== undefined && !d.bridge;
          if (d.account === rec.account && RESUMABLE.has(d.status) && d.status !== "SENT" && !openBridge(d) && !keepersSend && !lostBurn) {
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
        a.cappedHistory = cappedHistory;
        return structuredClone(d);
      });
    } catch (e) {
      l.error("STORE WRITE FAILED BEFORE DISPATCH — refusing to act without an idempotency record", { rung: fire.id, hf: valuation.hf, error: errMsg(e) });
      await this.escalate(rec.account, [`store write failed before dispatch: ${errMsg(e)}`], 0, "store-failure");
      this.fatal(e);
      return { account: rec.account, valuation: "OK", hf: valuation.hf, fired: fire.id, dispatch: null, error: errMsg(e) };
    }

    l.warn("rung fired", { rung: fire.id, action: fire.action, hf: valuation.hf, episode: record.episode, key: record.key, crossed: step.crossed.map((r) => r.id), rearmedFirst: rearmedIds, debtUsdc: valuation.debtUsdc.toString(), collateralZec: valuation.collateralZec.toString(), zecUsd: valuation.zecUsd });
    await this.emit({ kind: "rung-fired", severity: fire.id === this.lastResortRung.id ? "critical" : "warn", account: rec.account, owner: rec.owner, rung: fire.id, action: fire.action, hf: valuation.hf, key: record.key, detail: { episode: record.episode } });

    let result: SolanaDispatchResult;
    try {
      result = await withDeadline(`dispatch ${record.key}`, this.d.config.dispatchDeadlineMs, handle.signal, () =>
        this.d.dispatcher.dispatch(this.dispatchIntent(record, l), handle.signal)
      );
    } catch (e) {
      if (e instanceof AbortedError || handle.signal.aborted) throw e;
      if (e instanceof DeadlineError) {
        this.liveAttempt.delete(record.key); // retired: nothing it left running may persist or send for it now
        l.error("dispatch exceeded its deadline — left for the resume path", { error: errMsg(e) });
        await this.stallOrQuarantine(record, e, l);
        handle.bump();
        return { account: rec.account, valuation: "OK", hf: valuation.hf, fired: fire.id, dispatch: null, error: errMsg(e) };
      }
      result = { status: "FAILED", error: errMsg(e) };
    }
    handle.bump();
    try {
      await this.recordResult(record, result, l, handle.signal);
    } catch (e) {
      // The same containment as the resume path: a burn that went out on this very send must not be left PENDING to
      // be burned again next tick (fresh-eyes review of RT-20261126-32).
      if (e instanceof AbortedError || handle.signal.aborted) throw e;
      if (this.fatal(e)) throw e;
      await this.containUnrecorded(record, result, e, l);
      return { account: rec.account, valuation: "OK", hf: valuation.hf, fired: fire.id, dispatch: result, error: errMsg(e) };
    }
    return { account: rec.account, valuation: "OK", hf: valuation.hf, fired: fire.id, dispatch: result };
  }

  /**
   * RT-20261127-6 (Next up 67), the Base keeper's audit C-HIGH-3 `quarantineOrCount` ported: a dispatch, resume or
   * confirm that did not answer inside a deadline — the monitor's own (`dispatchDeadlineMs`) or one of the dispatcher's
   * reads, whose label the reason carries — is counted on the record (`stalls`) and said at warn, naming the record.
   * At `maxRecordStalls` the record is QUARANTINED (ABANDONED) and its rung re-armed, so the account is protected under
   * a fresh record rather than held by a wedged one, and a person is told (critical). A record whose send may be out —
   * a signature persisted (SENT), a crossing open, Base ids or a Base nonce persisted — is never quarantined: it is
   * kept, still confirmed each tick, and a person is told at the cap and every `maxRecordStalls` after.
   */
  private async stallOrQuarantine(rec: Disp, e: DeadlineError, l: Logger): Promise<void> {
    this.waitedLast.delete(rec.key); // a stall is not a wait (Next up 145)
    const cap = this.d.config.maxRecordStalls ?? DEFAULT_MAX_RECORD_STALLS;
    const stored = this.d.store.listDispatches({ account: rec.account }).find((d) => d.key === rec.key) ?? rec;
    const stalls = (stored.stalls ?? 0) + 1;
    const what = `dispatch ${rec.key} (rung ${rec.rung}) stalled — ${e.message}`;
    const sendMayBeOut = stored.status === "SENT" || stored.txHash !== undefined || openBridge(stored) || stored.closeIds !== undefined || stored.sentNonce !== undefined;
    const write = async (patch: Partial<Disp>) => {
      try {
        await this.d.store.updateDispatch(rec.key, patch, this.now());
      } catch (we) {
        if (isFatalStoreError(we)) throw we;
        l.error("bookkeeping write failed", { error: errMsg(we) });
      }
    };
    if (stalls < cap) {
      l.error("dispatch stalled — counted", { stalls, cap, error: e.message });
      await write({ stalls });
      await this.emit({ kind: "escalation", severity: "warn", account: rec.account, owner: this.d.store.getAccount(rec.account)?.owner, key: rec.key, rung: rec.rung, reasons: [`${what} (${stalls}/${cap})`] });
      return;
    }
    if (sendMayBeOut) {
      l.error("dispatch stalled repeatedly but a send of it may be out — kept, not quarantined", { stalls });
      await write({ stalls });
      if (stalls % cap === 0) await this.escalate(rec.account, [`${what} — ${stalls} times, with a send that may be out; kept and confirmed again each tick`], stalls);
      return;
    }
    l.error("QUARANTINING a dispatch that has stalled repeatedly — its rung is re-armed for a fresh record", { stalls });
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
      if (isFatalStoreError(we)) throw we;
      l.error("quarantine write failed", { error: errMsg(we) });
    }
    await this.escalate(rec.account, [`${what} — quarantined after ${stalls} stalls; rung ${rec.rung} re-armed for a fresh record`], stalls);
  }

  /** A rung whose action CONFIRMED but did not clear it re-arms, bounded per rung (Base audit C-MED-2). */
  private reArmIneffective(rec: Rec, hf: number, l: Logger, ladder: readonly LadderRung[]): { ladder: LadderState; refires: Record<string, number>; rearmedIds: string[]; cappedHistory: Record<string, CappedHistory> } {
    const refires: Record<string, number> = { ...(rec.rungRefires ?? {}) };
    const rearmedIds: string[] = [];
    // Next up 115: every rung's capped records folded into its summary on every evaluation, before any early return.
    // Only a record that went out as a Base burn carries a leftover here (fresh-eyes review of 107, M2).
    const cappedHistory = foldEpisode(
      rec.cappedHistory,
      rec.episode,
      this.d.store.listDispatches({ account: rec.account }).map((d) => ({ rung: d.rung, episode: d.episode, seq: d.seq, status: d.status, closeLeftOver: d.bridge ? d.closeLeftOver : 0 }))
    );
    const inFlight = this.d.store.listDispatches({ account: rec.account }).some((d) => d.status === "PENDING" || d.status === "SENT");
    if (inFlight) return { ladder: rec.ladder, refires, rearmedIds, cappedHistory };
    const fired = [...rec.ladder.fired];
    for (const rung of ladder) {
      if (!fired.includes(rung.id) || !(hf < rung.hf)) continue;
      const sameRung = this.d.store
        .listDispatches({ account: rec.account })
        .filter((d) => d.rung === rung.id && d.episode === rec.episode)
        .sort((a, b) => b.seq - a.seq);
      const last = sameRung[0];
      if (last && last.status === "SUPERSEDED" && SolanaMonitor.supersededByWorld(last) && hf < last.hf * (1 - this.d.valuationParams.hfToleranceBps / 10_000)) {
        // Next up 38 (PK-3, RT-20261126-2): the program found the rung not crossed at chain time (RungNotCrossed) — HF
        // was back inside the hysteresis band — and the ladder kept it fired; only a CONFIRMED record re-armed, so when
        // HF fell under it again nothing was sent. No action was taken: not an ineffective one, not a refire.
        fired.splice(fired.indexOf(rung.id), 1);
        rearmedIds.push(rung.id);
        l.warn("rung re-armed: its last dispatch found it not crossed at chain time, and it is crossed now", { rung: rung.id, hf, lastNote: last.error });
        continue;
      }
      // Next up 147 (K-8, Base's Next up 49 ported): a rung an observe-only process refused sent nothing — a process that
      // holds a key re-arms it, uncounted, while the account is still under it. Never in an observe-only process itself
      // (`refusedByObserveOnly` is false there): it would refuse and re-arm every tick.
      if (last && refusedByObserveOnly(last, this.d.dispatcher.mode)) {
        fired.splice(fired.indexOf(rung.id), 1);
        rearmedIds.push(rung.id);
        l.warn("rung re-armed: an observe-only process refused it, and this process holds a key", { rung: rung.id, hf });
        continue;
      }
      if (!last || last.status !== "CONFIRMED") continue;
      // Next up 107: a Base burn the per-transaction cap cut short left ids for the next one — uncounted while the
      // leftover keeps falling (`cappedRearm`), counted otherwise. Only a record that went out as a Base burn carries
      // a leftover: one written before a burn that was refused, after which the rung was answered on Solana, is not
      // this record's (fresh-eyes review of 107, M2). Never free on a confirmation this very tick recorded (L4); the
      // counted path still re-arms on one, as it always has — that half is Next up 113.
      const view = (d: Disp) => ({ seq: d.seq, status: d.status, closeLeftOver: d.bridge ? d.closeLeftOver : 0 });
      const cap = cappedRearm(view(last), sameRung.map(view), this.d.config.maxRungRefires > 0, cappedHistory[rung.id]);
      if (cap.free && !this.confirmedThisTick.has(last.key)) {
        fired.splice(fired.indexOf(rung.id), 1);
        rearmedIds.push(rung.id);
        l.warn("capped close re-armed (ids left over), not counted", { rung: rung.id, hf, leftOver: cap.leftOver, lowestBefore: cap.lowestBefore, cappedSends: cap.cappedSends, allowed: cap.allowed });
        continue;
      }
      const n = refires[rung.id] ?? 0;
      if (n >= this.d.config.maxRungRefires) {
        if (rung.id === this.lastResortRung.id) {
          // never give up on the most severe rung while the account is below it
          l.warn("last-resort rung re-armed beyond the refire cap — the position is still below it", { rung: rung.id, hf });
        } else continue;
      }
      refires[rung.id] = n + 1;
      fired.splice(fired.indexOf(rung.id), 1);
      rearmedIds.push(rung.id);
      l.warn("rung re-armed: its confirmed action did not clear it", { rung: rung.id, hf, refires: refires[rung.id] });
    }
    return { ladder: { fired }, refires, rearmedIds, cappedHistory };
  }

  /**
   * SUPERSEDED because the WORLD moved, by the chain's own word: the program refused the rung as not crossed
   * (`RungNotCrossed`), or the account's HF was read at or above the disarm level. Not a newer record, not an ended
   * episode, and not the keeper's own arithmetic ("nothing is needed", `RungUnderstated`): re-arming on those looped
   * fire → simulate → superseded every tick (review of Next up 38, F2). The caller also requires HF to have fallen by
   * more than the keeper/Kamino tolerance below the HF the record fired at.
   */
  static supersededByWorld(d: Disp): boolean {
    const e = d.error ?? "";
    return e.includes("RungNotCrossed") || e.includes("already at or above the disarm level");
  }

  /** The account record's view of the pair (A5.2). */
  private pairRecord(p: PairView): NonNullable<Rec["crossChain"]> {
    return { baseAccount: p.baseAccount, recipientOnBase: p.recipientOnBase, status: p.status, checkedAt: this.now().toISOString() };
  }

  /**
   * Age in seconds of the youngest Base burn still in flight for the account — a dispatch with `bridge` whose
   * stage is not "delivered", WHATEVER its status — or null. Until AUDIT 2026-11-16 H-1 only SENT and CONFIRMED
   * counted, so one transient FAILED on a crossing made the account look clear and the next rung burned again;
   * an ABANDONED crossing still counts, so the account falls back to the single-chain path past the stall window
   * rather than burning a second time inside it. The dispatcher waits on it
   * inside the stall window and falls back to the single-chain path past it (`bridgeDecision`).
   *
   * Measured from `createdAt`, the moment the rung fired. It was `updatedAt` until the 2026-09-13 audit
   * (S-1): every tick re-enters a SENT record and rewrites `updatedAt`, so the age never grew, the stall
   * window never expired, and a bridge stuck behind an outage at Circle would have kept the account waiting
   * for ever instead of falling back to the keeper-funded sale — the one thing the window exists to do.
   */
  private bridgeInFlightAgeS(account: string, own?: string): number | null {
    const nowMs = this.now().getTime();
    let youngest: number | null = null;
    for (const d of this.d.store.listDispatches({ account })) {
      // RT-20261126-35 (triage bypass): ANOTHER record whose Base burn may be out (nonce persisted, answer lost, no bridge)
      // is in flight too — its own resume searches for that burn; this record must not route a second one meanwhile.
      // Review: one ABANDONED at the cap stopped counting, and the next rung burned again. Now it counts until its search
      // clears the nonce (proven not sent) or adopts the burn (an open crossing then) — aged from when its nonce was
      // persisted (fresh-eyes review, L2), whatever its status inside the hold, and past it only while it is still resumed
      // and searched (H2): a terminal record nobody searches any more would otherwise switch the bridge off for good.
      const lostAge = d.key !== own && lostBurnOf(d) ? lostBurnAgeS(d, nowMs, this.holdOf()) : null;
      const lostBurn = lostAge !== null && (lostAge < (this.d.config.lostBurnHoldS ?? 1800) || RESUMABLE.has(d.status));
      if (!openBridge(d) && !unrecordedBurn(d) && !lostBurn) continue;
      const age = lostBurn && !openBridge(d) && !unrecordedBurn(d) ? lostAge! : Math.max(0, Math.floor((nowMs - Date.parse(d.createdAt)) / 1000));
      if (youngest === null || age < youngest) youngest = age;
    }
    return youngest;
  }

  /**
   * Everything a dispatch is handed, built ONE way for the fire path and the resume path alike. Until
   * 2026-09-25 the resume path built its own intent with the record and the pre-send write only — no in-flight
   * age, no pair hook, no pre-burn write — so a rung refused with "a Base burn is in flight, waiting" was
   * re-dispatched on the next tick with no in-flight guard at all and could burn a second time
   * (AUDIT-2026-09-25 CC-2). The record is the dispatch record; the account is its `account`.
   */
  private dispatchIntent(record: Disp, l: Logger): SolanaDispatchIntent {
    const attempt = Symbol(record.key);
    this.liveAttempt.set(record.key, attempt);
    return {
      record,
      owner: this.d.store.getAccount(record.account)?.owner,
      persistBeforeSend: this.preSend(record, attempt),
      persistBeforeBurn: this.preSendBurn(record, attempt),
      persistBaseVersions: this.preVersionBurn(record, attempt),
      // Review of RT-20261127-6: a Base burn still queued, or not broadcast, by the attempt's deadline never leaves.
      sendByMs: this.now().getTime() + this.d.config.dispatchDeadlineMs,
      onLostBurnResolved: async (why) => {
        await this.d.store.mutate((s) => {
          // Only the live attempt, and only the nonce it searched for (fresh-eyes review, M1): a timed-out attempt's late
          // answer must never clear the nonce a newer attempt persisted for its own burn.
          if (this.liveAttempt.get(record.key) !== attempt) throw new Error(`attempt retired — the lost-burn state of ${record.key} is left as it is`);
          const d = s.dispatches.find((x) => x.key === record.key);
          if (!d || d.bridge || d.sentNonce !== record.sentNonce) return;
          delete d.sentNonce;
          delete d.sentNonceAt;
          delete d.latestSendAt;
          delete d.sentTxHash;
          delete d.sentVersions;
          delete d.closeIds;
          delete d.closeLeftOver;
          d.updatedAt = this.now().toISOString();
        });
        l.warn("lost-burn state cleared: no burn of this record left Base under its persisted nonce", { key: record.key, why });
      },
      onGrantRead: (g) => {
        void this.bookkeep(record.account, { grant: { target: record.account, selector: `rungs:${g.allowedRungs.toString(2)}`, active: g.live, allowCallback: true, expiry: g.expiry, checkedAt: this.now().toISOString() } }, l);
      },
      onPairRead: (p) => {
        void this.bookkeep(record.account, { crossChain: this.pairRecord(p) }, l);
      },
      inFlightAgeS: this.bridgeInFlightAgeS(record.account, record.key),
    };
  }

  /** Review of RT-20261126-35: a record whose Base burn answer was lost, still inside the hold window. */
  private lostHeld(rec: Disp): boolean {
    return lostBurnOf(rec) && lostBurnAgeS(rec, this.now().getTime(), this.holdOf()) < (this.d.config.lostBurnHoldS ?? 1800);
  }

  /** RT-20261126-35 (fifth triage bypass): the hold's window and a burn's own validity (the dispatcher's, when it knows). */
  private holdOf(): { stallS: number; validityS: number | null } {
    return { stallS: this.d.config.lostBurnHoldS ?? 1800, validityS: this.d.dispatcher.burnValidityS?.() ?? null };
  }

  /** `lostHeld` on the record as stored NOW — an attempt may have persisted a nonce, or its search cleared one. */
  private lostHeldNow(key: string): boolean {
    const d = this.d.store.listDispatches().find((x) => x.key === key);
    return !!d && this.lostHeld(d);
  }

  /**
   * Inside the store's write, so the check and the write are one step in its queue (perps' rule): the attempt must be the
   * live one, and the record one a send may still be made for.
   */
  private assertLive(s: { dispatches: Disp[] }, key: string, attempt: symbol): Disp {
    if (this.liveAttempt.get(key) !== attempt) throw new Error(`attempt retired (its deadline passed or a newer attempt of ${key} began) — not sent`);
    const d = s.dispatches.find((x) => x.key === key);
    if (!d) throw new Error(`dispatch ${key} vanished`);
    if (d.status === "SENT" || !RESUMABLE.has(d.status)) throw new Error(`dispatch ${key} is ${d.status} — not sent`);
    return d;
  }

  /** Review of 129002f (RT-20261126-34): a re-priced version of the record's Base burn, on disk before its broadcast. */
  // On the dispatch path the attempt's token is checked (review of RT-20261127-6); a confirm re-prices a send already out.
  private preVersionBurn(rec: Disp, attempt?: symbol): PersistSentVersions {
    return async (info) => {
      await this.d.store.mutate((s) => {
        const d = attempt ? this.assertLive(s, rec.key, attempt) : s.dispatches.find((x) => x.key === rec.key);
        if (!d) throw new Error(`dispatch ${rec.key} vanished`);
        // A re-priced version is the same nonce: its time stays the first broadcast's (review of RT-20261126-35).
        if (info.nonce !== undefined && (d.sentNonce !== info.nonce || d.sentNonceAt === undefined)) d.sentNonceAt = this.now().toISOString();
        if (info.nonce !== undefined && d.firstSentAt === undefined) d.firstSentAt = d.sentNonceAt ?? this.now().toISOString();
        // RT-20261126-34 (third triage bypass): one nonce's versions only ever grow (merged, never overwritten).
        d.sentVersions = d.sentNonce === info.nonce ? mergeSentVersions(d.sentVersions ?? [], info.versions) : info.versions;
        d.sentNonce = info.nonce;
        d.sentTxHash = info.txHash;
        d.updatedAt = this.now().toISOString();
      });
    };
  }

  /** The Base twin of `preSend`: the Base keeper's nonce and the ids the burn closes, on disk before the broadcast. */
  private preSendBurn(rec: Disp, attempt: symbol): (info: { nonce?: number; txHash?: `0x${string}`; versions?: SentVersionRecord[]; closeIds: bigint[]; leftOver?: number }) => Promise<void> {
    return async (info) => {
      await this.d.store.mutate((s) => {
        const d = this.assertLive(s, rec.key, attempt);
        const nowIso = this.now().toISOString();
        const sameNonce = info.nonce !== undefined && d.sentNonce === info.nonce;
        // RT-20261126-34 (third triage bypass): one nonce's versions only ever grow (merged, never overwritten).
        if (info.versions) d.sentVersions = sameNonce ? mergeSentVersions(d.sentVersions ?? [], info.versions) : info.versions;
        // Review of RT-20261126-35: when the nonce went on disk — the Solana side's hold on a lost answer is timed from it.
        // Third triage bypass: a re-send at the SAME nonce keeps the first time (as preVersionBurn does) — restamped on
        // every replay inside the hold, the stall window never ended and the last resort was held for ever.
        if (info.nonce !== undefined && (!sameNonce || d.sentNonceAt === undefined)) d.sentNonceAt = nowIso;
        // Fourth triage bypass: the FIRST burn's time, never reset by a re-send at a new nonce (only a landed burn clears it).
        if (info.nonce !== undefined && d.firstSentAt === undefined) d.firstSentAt = nowIso;
        // Sixth triage bypass: every pre-send write is a newly planned burn (a new call, a new deadline), a re-plan at the
        // same nonce included — its own time bounds the hold by its validity. (A re-price goes through preVersionBurn.)
        if (info.nonce !== undefined) d.latestSendAt = nowIso;
        d.sentNonce = info.nonce;
        d.sentTxHash = info.txHash;
        d.closeIds = info.closeIds.map(String);
        d.closeLeftOver = info.leftOver ?? 0;
        d.updatedAt = nowIso;
      });
    };
  }

  private preSend(rec: Disp, attempt: symbol): (info: { signature: string }) => Promise<void> {
    return async ({ signature }) => {
      await this.d.store.mutate((s) => {
        const d = this.assertLive(s, rec.key, attempt);
        d.txHash = signature;
        d.status = "SENT";
        d.updatedAt = this.now().toISOString();
      });
    };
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
   * RT-20261126-32: a result the store refuses (a hash its codec rejects, any field that fails validation) is contained
   * to THAT record — it used to throw out of the resume loop, reject the tick and exit the keeper, and every restart
   * resumed the same record first, so every account went unprotected. In-flight state is judged from the RESULT as
   * well as the record (fresh-eyes review):
   *  - a record that was SENT, or a crossing already open, stays as it was: confirmed again, never re-sent;
   *  - a result that reports a Base burn (it carries a bridge) on a record not yet tracking one is ABANDONED and a
   *    person is told with the burn hash: the USDC is out on Base, the record cannot track it, and Solana has no
   *    nonce guard, so re-dispatching would burn a second time (deliver by hand, CROSSCHAIN-RUNBOOK §3);
   *  - anything else becomes FAILED and is charged one attempt, so the existing cap applies (the program refuses a
   *    keeper_protect whose rung is no longer crossed, so a re-plan cannot act twice).
   * A person is told the first time, and then at recordResult's last-resort cadence (attempt 1, then every
   * `maxDispatchAttempts`), so a last-resort rung the cap never abandons is not retried in silence.
   */
  private async containUnrecorded(rec: Disp, result: SolanaDispatchResult, e: unknown, l: Logger): Promise<void> {
    const reported = "bridge" in result && result.bridge ? result.bridge : undefined;
    const ids = [reported ? `burn ${reported.burnTxHash} (stage ${reported.stage})` : null, "signature" in result && result.signature ? `signature ${result.signature}` : null].filter(Boolean).join(", ");
    const msg = `could not record the result${ids ? ` (${ids})` : ""}: ${errMsg(e)}`;
    l.error("the dispatch result could not be recorded — contained to this record", { error: errMsg(e), result: result.status, ids });
    const inFlight = rec.status === "SENT" || openBridge(rec);
    const abandon = !inFlight && !!reported;
    let charged: number | null = null;
    try {
      await this.d.store.mutate((s) => {
        const d = s.dispatches.find((x) => x.key === rec.key);
        if (!d) return;
        d.error = abandon ? `permanent: ${msg} — the burned USDC is out on Base and this record cannot track it; deliver by hand` : msg;
        d.updatedAt = this.now().toISOString();
        if (abandon) d.status = "ABANDONED";
        else if (!inFlight) {
          d.status = "FAILED";
          d.attempts = rec.attempts + 1;
          charged = d.attempts;
        }
      });
    } catch (e2) {
      if (this.fatal(e2)) throw e2;
      l.error("the containment write failed too — the record is left as it was", { error: errMsg(e2) });
    }
    const n = charged as number | null;
    const cadence = n !== null && (n === 1 || n % this.d.config.maxDispatchAttempts === 0);
    if (abandon || cadence || !this.unrecordedTold.has(rec.key)) {
      this.unrecordedTold.add(rec.key);
      try {
        await this.escalate(rec.account, [`dispatch ${rec.key}: ${abandon ? "ABANDONED — " : ""}${msg}`], n ?? rec.attempts);
      } catch (e3) {
        l.error("escalation of an unrecorded result failed", { error: errMsg(e3) });
      }
    }
  }


  private async recordResult(rec: Disp, result: SolanaDispatchResult, l: Logger, signal: AbortSignal): Promise<void> {
    void signal;
    this.liveAttempt.delete(rec.key); // this attempt is over: nothing it left running may persist or send for it now
    // K-8 (Next up 54): an observe-only process's answer about a keeper's work changes nothing on the record — its
    // status, error and attempts stay as the keeper left them (an undelivered crossing keeps its marker); only the
    // time it was looked at moves.
    if ((result.status === "SENT" && result.note === OBSERVE_ONLY_SENT_NOTE) || (result.status === "FAILED" && result.waiting === true && !result.permanent)) {
      await this.d.store.updateDispatch(rec.key, {}, this.now());
      l.info("left for a keeper-mode process", { key: rec.key, status: rec.status });
      // Told once per record per process (review of Next up 54): a person must hear that work is held — an open
      // crossing's burned USDC with its hash, amount and runbook — without the record being marked undelivered.
      if (!this.leftForKeeperTold.has(rec.key)) {
        this.leftForKeeperTold.add(rec.key);
        const held = `this process holds no KEEPER_SOLANA_KEYPAIR, so dispatch ${rec.key} (${rec.rung}), started by a keeper-mode process, is held for one — restart with the key`;
        const b = openBridge(rec) ? rec.bridge! : undefined;
        await this.escalate(rec.account, [b ? `${held}; its ${usdcText(b.amountUsdc)} USDC burned on Base (burn ${b.burnTxHash}, stage ${b.stage}) waits to be delivered — or deliver it by hand from the burn hash (CROSSCHAIN-RUNBOOK §3)` : held], rec.attempts);
      }
      return;
    }
    if (result.status === "CONFIRMED") this.confirmedThisTick.add(rec.key);
    const nowIso = this.now().toISOString();
    // Next up 42: a crossing whose burn never left Base is closed by this result — handled as an ordinary record below.
    const endCrossing = result.status === "FAILED" && result.endCrossing === true;
    const crossing = openBridge(rec) && !endCrossing;
    // A crossing that is still waiting (on the receipt, on Circle, on a delivery's confirmation) is not an attempt:
    // charging every poll ran a long Circle wait plus one transient failure into ABANDONED (H-1).
    // Next up 38 (PK-1, RT-20261126-1): a refusal only time clears is not an attempt either — the dispatcher's wait on a
    // Base burn still crossing (`waiting`), or any non-permanent refusal while ANOTHER record of this account holds an
    // open crossing (that burn is what the rung waits on; recognised by the store, never by the reason's words).
    const waitRefusal =
      result.status === "REFUSED" &&
      !result.permanent &&
      (result.waiting === true ||
        // Only a crossing still being driven — resumable, this episode. An abandoned or permanently refused crossing
        // is never resumed, and would otherwise make every later refusal on the account free and silent (review, F1).
        this.d.store.listDispatches({ account: rec.account }).some((d) => d.key !== rec.key && d.episode === rec.episode && RESUMABLE.has(d.status) && !!openBridge(d)));
    // Next up 145: a refusal that waits ranks below every failing record in the resume pass.
    if (waitRefusal) this.waitedLast.add(rec.key);
    else this.waitedLast.delete(rec.key);
    const attempts = (crossing && result.status === "SENT") || waitRefusal ? rec.attempts : rec.attempts + 1;
    const sig = "signature" in result ? result.signature : undefined;
    // A Base burn's hash is not a Solana signature: it lives in `bridge.burnTxHash` (the store checks `txHash`
    // against the Solana codec), and the dispatcher confirms a bridge record from there.
    const reported = "bridge" in result && result.bridge ? result.bridge : undefined;
    // RT-20261126-32: on a crossing, a result with no bridge (a Base receipt not visible yet answers SENT with only the
    // Base hash) is a wait on the SAME crossing — it keeps the record's bridge, and its hash is never filed as the
    // Solana record's txHash, which the store's base58 codec refuses.
    const bridged = reported ?? (crossing ? rec.bridge : undefined);
    const patch: Partial<Disp> = { attempts, updatedAt: nowIso, txHash: bridged ? rec.txHash : (sig ?? rec.txHash) };
    // closed: no longer in flight, nothing undelivered — and its nonce is no burn that may be out (fresh-eyes review, H2:
    // left set, the record read as a lost-answer burn the moment its bridge was cleared)
    const closeLost = () => Object.assign(patch, { sentNonce: undefined, sentNonceAt: undefined, latestSendAt: undefined, sentTxHash: undefined, sentVersions: undefined, closeIds: undefined, closeLeftOver: undefined });
    if (endCrossing) {
      patch.bridge = undefined;
      closeLost();
    }
    let escalation: string | null = null;
    // RT-20261126-34 (triage of a regression its re-pricing caused): a re-priced burn has several versions under ONE
    // nonce, and the one that mines may be any. A hash the record persisted among its versions (`sentTxHash`,
    // `sentVersions` — read again from the store: a confirm persists a re-priced version on the way) is THIS burn, not a
    // second one: the crossing follows the version reported and advances. Only a hash outside them is a second burn.
    const ownVersion = (h: string | undefined): boolean => {
      if (!h) return false;
      const lc = h.toLowerCase();
      const on = this.d.store.getDispatch(rec.key) ?? rec;
      return [on, rec].some((d) => d.sentTxHash?.toLowerCase() === lc || (d.sentVersions ?? []).some((v) => v.hash.toLowerCase() === lc));
    };
    if (bridged && crossing && bridged.burnTxHash !== rec.bridge!.burnTxHash && ownVersion(bridged.burnTxHash)) {
      l.warn("another version of the same burn (one nonce, re-priced) is the one reported — the crossing follows it", { was: rec.bridge!.burnTxHash, now: bridged.burnTxHash, stage: bridged.stage });
      patch.bridge = bridged;
    } else if (bridged && crossing && bridged.burnTxHash !== rec.bridge!.burnTxHash) {
      // A different burn reported for a record already tracking one: the record keeps the FIRST (it is the one
      // whose USDC is out and undelivered); the second is named where a person reads it (H-1).
      escalation = `a second burn ${bridged.burnTxHash} was reported for ${rec.key}, which is already delivering ${rec.bridge!.burnTxHash} — the record keeps the first; check the second by hand`;
    } else if (bridged) {
      patch.bridge = bridged;
      // RT-20261126-35 (fourth triage bypass): a burn of this record landed — its failing-burn clock starts again.
      if (!crossing) patch.firstSentAt = undefined;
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
        if (result.status === "REFUSED" && result.permanent && crossing) {
          // Not an owner's grant problem, and not the end of the crossing: burned USDC the keeper cannot deliver right
          // now. It stays open (confirmed again each tick, so a configuration fix lets it finish). The record names the
          // burn and the runbook.
          patch.status = "REFUSED";
          patch.error = undeliveredCrossing(rec, msg);
          // Told the first time it becomes undelivered; every later refusal is the same fact and is only logged.
          if (!(rec.error ?? "").includes("is NOT delivered")) escalation = patch.error;
          else l.error("crossing still undelivered — the person was told when it first stopped", { key: rec.key, burn: rec.bridge!.burnTxHash });
        } else if (result.status === "REFUSED" && result.permanent) {
          patch.status = "REFUSED";
          patch.error = `permanent: ${msg}`;
          // A held lost-answer record stays resumable (the resume path skips its abandon) and the person hears the nonce.
          const held = this.lostHeldNow(rec.key);
          // Next up 148: an observe-only refusal is the keeper's own configuration (no key), not the owner's grant.
          escalation = observeOnlyRefusal(msg)
            ? observeOnlyRefusalPage(rec.key, msg, "KEEPER_SOLANA_KEYPAIR")
            : `keeper refused permanently: ${msg}${held ? ` — kept, not abandoned, while a Base burn of ${rec.key} may be out under the keeper's Base nonce (its search is unresolved)` : ""}`;
        } else if (result.status === "FAILED" && result.permanent && crossing && rec.bridge!.stage === "burn-sent" && msg.startsWith("Base burn:")) {
          // Next up 50 (founder, 2026-11-30): the Base receipt says the burn burned nothing (reverted, or no router
          // BurnedToSolana) — nothing left the account, so there is nothing to deliver. The record ends AND its bridge
          // closes, so the account's next rung may route again at once rather than wait out the stall window and then
          // lose the Base leg for good. The burn hash stays in the error, where a person reads it.
          patch.status = "ABANDONED";
          patch.bridge = undefined;
          closeLost();
          patch.error = `permanent: the Base transaction ${rec.bridge!.burnTxHash} burned nothing (${msg}); there is nothing to deliver`;
          escalation = `dispatch abandoned — ${patch.error}`;
        } else if (result.status === "FAILED" && result.permanent && !this.lostHeldNow(rec.key)) {
          // A failure re-trying cannot fix — today only Circle returning a message that is not our burn
          // (AUDIT-2026-09-13.md O-5). Abandoned on the spot rather than re-run until the attempt cap:
          // the error is the same every tick, and burying the one line a person must read under N copies
          // of itself is how it gets missed. The `permanent:` prefix is the same marker the resume path
          // already reads, so a record left in the store by a crash is abandoned rather than retried too.
          patch.status = "ABANDONED";
          patch.error = `permanent: ${msg}`;
          escalation = crossing ? `dispatch abandoned — retrying cannot fix this. ${undeliveredCrossing(rec, msg)}` : `dispatch abandoned — retrying cannot fix this: ${msg}`;
        } else if (crossing) {
          // Stays open (the resume path keeps driving the stage machine); a person is told once, at the cap.
          patch.status = result.status;
          patch.error = msg;
          if (attempts === this.d.config.maxDispatchAttempts) escalation = `crossing ${rec.key} (burn ${rec.bridge!.burnTxHash}, stage ${rec.bridge!.stage}) has failed ${attempts} times and stays open — the burned USDC is not delivered yet: ${msg}`;
        } else if (attempts >= this.d.config.maxDispatchAttempts && (rec.rung === this.lastResortRung.id || this.lostHeldNow(rec.key))) {
          // Next up 38 (PK-1, RT-20261126-1): the last resort is never abandoned for its attempt count while the account
          // is below it — the resume path keeps retrying it — and a person hears it once per maxDispatchAttempts
          // counted attempts, never on a wait.
          patch.status = result.status;
          patch.error = msg;
          if (lastResortEscalationDue(this.lastResortEscalatedAt.get(rec.key), attempts, this.d.config.maxDispatchAttempts)) {
            this.lastResortEscalatedAt.set(rec.key, attempts);
            escalation = rec.rung === this.lastResortRung.id ? `emergency dispatch ${rec.key} has failed ${attempts} times: ${msg} — still retrying` : `dispatch ${rec.key} has failed ${attempts} times and is kept while a Base burn of it may be out (its search is unresolved): ${msg} — still retrying`;
          }
        } else if (attempts >= this.d.config.maxDispatchAttempts) {
          patch.status = "ABANDONED";
          patch.error = `after ${attempts} attempts: ${msg}`;
          escalation = `dispatch abandoned after ${attempts} attempts: ${msg}`;
        } else {
          patch.status = result.status;
          patch.error = msg;
        }
        break;
      }
    }
    await this.d.store.mutate((s) => {
      const d = s.dispatches.find((x) => x.key === rec.key);
      if (!d) throw new Error(`dispatch ${rec.key} vanished`);
      Object.assign(d, patch);
    });
    const level = result.status === "CONFIRMED" || result.status === "NOTIFIED" ? "info" : "warn";
    l[level](`dispatch ${result.status}`, { key: rec.key, rung: rec.rung, action: rec.action, attempts, signature: sig, detail: patch.error });
    // The owner rides on the event (RT-20261126-30: a crossing's note naming a leg kept unsold is for them to read).
    await this.emit({ kind: "dispatch", severity: escalation ? "critical" : result.status === "CONFIRMED" ? "info" : "warn", account: rec.account, owner: this.d.store.getAccount(rec.account)?.owner, rung: rec.rung, action: rec.action, hf: rec.hf, status: patch.status, key: rec.key, txHash: sig, reasons: patch.error ? [patch.error] : undefined });
    // An open crossing is never an owner's grant problem, whatever the status says (review of the crossing fix, L-4),
    // and neither is an observe-only refusal — that is the keeper's own configuration (Next up 148).
    if (escalation) await this.escalate(rec.account, [escalation], attempts, result.status === "REFUSED" && !crossing && !observeOnlyRefusal(patch.error) ? "grant-misconfigured" : "escalation");
    // RT-20261203-10: a crossing still at `burn-sent` after the stall window is a Base burn with no finality. The record
    // stays SENT and no re-arm (or second burn) happens, so the account's last resort is held — tell a person, on the
    // Base monitor's cadence, instead of leaving the hold silent.
    if (result.status === "SENT") await this.noteStuckBurn(rec, (patch.bridge ?? rec.bridge)?.stage, l);
  }

  /**
   * RT-20261203-10: a Base burn that has had no finality for the whole stall window (`lostBurnHoldS`, default 1800 s)
   * holds its Solana rung — the last resort included — because the existing no-second-burn rule keeps the record SENT.
   * A person must be told: the runbook's §2 cadence ("a person is told each `waitingEscalateS`") used to hold on Base
   * only. Told when the window is first outlasted and again each `waitingEscalateS` (default 600 s). Nothing is re-sent.
   */
  private async noteStuckBurn(rec: Disp, stage: string | undefined, l: Logger): Promise<void> {
    if (stage !== "burn-sent") return;
    const on = this.d.store.getDispatch(rec.key) ?? rec;
    const b = on.bridge ?? rec.bridge;
    if (!b) return;
    const since = Date.parse(on.firstSentAt ?? on.sentNonceAt ?? on.createdAt);
    if (!Number.isFinite(since)) return;
    const nowMs = this.now().getTime();
    const stallS = this.d.config.lostBurnHoldS ?? 1800;
    const ageS = Math.floor((nowMs - since) / 1000);
    if (ageS < stallS) return;
    const every = this.d.config.waitingEscalateS ?? 600;
    const last = this.burnWaitingToldAt.get(rec.key);
    if (last !== undefined && nowMs - last < every * 1000) return;
    this.burnWaitingToldAt.set(rec.key, nowMs);
    l.error("a Base burn has had no finality past the stall window — the Solana rung stays held; a person is told", { burn: b.burnTxHash, stage: b.stage, ageS, stallS });
    await this.escalate(
      rec.account,
      [
        `crossing ${rec.key}: the Base burn ${b.burnTxHash} (stage ${b.stage}) has had no Base finality for ${ageS} s (stall window ${stallS} s). The Solana rung stays held and no second burn is sent, so the account is unprotected until this clears — check the keeper's Base RPC, and if the burn never lands deliver the crossing by hand from the burn hash (CROSSCHAIN-RUNBOOK §3).`,
      ],
      rec.attempts
    );
  }

  /**
   * RT-20261126-9 (Next up 39, K-7, the perps monitor's check ported): while an account with debt is healthy, the grant
   * to this keeper is re-read at most every `grantCheckEveryS` and judged as `keeper_protect` judges it
   * (`grantRemaining`: unexpired, the account's grant epoch). Not live, or none: told when first seen so. Live and inside
   * `grantExpiryWarnS`: told once per expiry. A failed read is logged and retried next tick; it never stops the ladder.
   */
  private async checkGrant(account: string, view: DiscoveredSolanaAccount | undefined, nowS: bigint, l: Logger, signal: AbortSignal): Promise<void> {
    // An observe-only process holds no keeper key: it cannot know whose grant to read.
    if (!view || this.d.dispatcher.mode === "observe-only") return;
    const prev = this.d.store.getAccount(account)?.grant;
    const every = this.d.config.grantCheckEveryS ?? 3_600;
    const nowMs = this.now().getTime();
    if (prev && (nowMs - Date.parse(prev.checkedAt)) / 1000 < every) return;
    const failedAt = this.grantCheckFailedAt.get(account);
    if (failedAt !== undefined && nowMs - failedAt < 5 * 60_000) return; // back-off after a failed read (review)
    const keeper = this.d.keeper ?? this.d.simPayer;
    let g: Awaited<ReturnType<SolanaReader["readGrant"]>>;
    try {
      g = await this.d.reader.readGrant(new PublicKey(account), keeper, signal);
    } catch (e) {
      if (e instanceof AbortedError || signal.aborted) throw e;
      this.grantCheckFailedAt.set(account, nowMs);
      l.warn("grant check failed — retried after a back-off", { error: errMsg(e) });
      return;
    }
    this.grantCheckFailedAt.delete(account);
    const rem = g ? grantRemaining(g, view.view.grantEpoch, nowS) : null;
    const live = !!rem?.live;
    const expiry = g ? Number(g.expiryTs) : 0;
    await this.bookkeep(account, { grant: { target: keeper.toBase58(), selector: "keeper_protect", active: live, allowCallback: true, expiry, checkedAt: this.now().toISOString() } }, l);
    if (!live) {
      const why = !g ? "no grant names this keeper" : `the grant is not live (expired at ${expiry}, or of an older epoch — revoked)`;
      if ((!prev || prev.active) && !this.grantNotLiveTold.has(account)) {
        this.grantNotLiveTold.add(account);
        await this.escalate(account, [`the keeper cannot protect this account: ${why} — only the owner can re-grant`], 0, "grant-misconfigured");
      }
      return;
    }
    this.grantNotLiveTold.delete(account);
    const left = expiry - Number(nowS);
    if (left > (this.d.config.grantExpiryWarnS ?? 7 * 86_400)) return;
    const key = `${account}:${expiry}`;
    if (this.expiryTold.has(key) || this.d.store.getAccount(account)?.grantExpiryToldFor === expiry) return;
    this.expiryTold.add(key);
    await this.emit({ kind: "grant-expiring", severity: "warn", account, detail: { expiry, secondsLeft: left, keeper: keeper.toBase58() } });
    await this.bookkeep(account, { grantExpiryToldFor: expiry }, l);
  }

  private async bookkeep(account: string, patch: Partial<Omit<Rec, "account" | "owner">>, l: Logger): Promise<void> {
    try {
      await this.d.store.updateAccount(account, patch);
    } catch (e) {
      if (this.fatal(e)) throw e;
      l.error("bookkeeping write failed", { error: errMsg(e) });
    }
  }
}
