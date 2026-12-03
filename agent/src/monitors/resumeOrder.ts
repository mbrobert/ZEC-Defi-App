/**
 * RT-20261126-11 (MASTER-PLAN Next up 34): which unfinished records a monitor resumes this tick.
 *
 * Both the Base and the Solana monitor used to take a window of `maxResumePerTick` records that slid ONE record per
 * tick over a list in insertion order. An outsider's Sybil accounts under the last-resort rung, each with nothing the
 * keeper can close, REFUSE on every resume and are never abandoned — so with L of them a victim's held emergency retry
 * at the end of the list waited about L − budget ticks (100 Sybils: ~74 ticks, ~37 minutes).
 *
 * Now the budget is filled in two halves:
 *   • priority — up to half, in tier order, each tier least-recently-tried first (`lastTried`, then `seq`):
 *       0 — confirms: SENT / PENDING records and an open crossing (`isOpen`) — reading a receipt or delivering;
 *       1 — records not yet at the attempts cap, every record not yet tried this episode among them;
 *       2 — records at or past the cap (only the last resort lives here: the others are abandoned at the cap);
 *       3 — a record, other than the last resort, whose last result was a wait (Next up 145, review of adf5262, M2): a
 *           wait never counts an attempt, so an owner acting on their own account every block kept such records in
 *           tier 1 for ever, above a victim's last resort failing for real. A wait is retried by the fairness half, as
 *           everything is. A waiting LAST RESORT keeps its own tier (1, or 2 at the cap): a fleet that could hold it
 *           there is one of accounts under their own last-resort rung — the class item 34 already bounds — and
 *           demoted, a victim's guard-held emergency would wait behind every capped one (review of 6fc3586).
 *   • fairness — the rest, the least-recently-tried records of ANY tier not already taken.
 * So whatever fills a tier (records a router guard holds `waiting`, which never count an attempt; crossings stuck on an
 * attestation outage), every record still gets a turn within ⌈L / (budget − priority half)⌉ ticks — strict tiers
 * alone let tier 1 starve a real last resort at the cap for ever (review of Next up 34, F1, F4). The monitors stamp
 * each record they pick with the tick (`lastTried`), so the fairness half rotates by itself.
 */
export interface Resumable {
  key: string;
  status: string;
  attempts: number;
  updatedAt: string;
  seq: number;
}

export function resumeTier<R extends Resumable>(r: R, maxAttempts: number, open = false, o: { waiting?: (r: R) => boolean; isLastResort?: (r: R) => boolean } = {}): 0 | 1 | 2 | 3 {
  if (open || r.status === "SENT" || r.status === "PENDING") return 0;
  if (o.waiting?.(r) && !o.isLastResort?.(r)) return 3;
  return r.attempts < maxAttempts ? 1 : 2;
}

/** When a record was last tried, by default its `updatedAt`; the monitors pass the tick they last resumed it in. */
const updatedAtOf = (r: Resumable): number => {
  const t = Date.parse(r.updatedAt);
  return Number.isFinite(t) ? t : 0;
};

export interface ResumeOpts<R> {
  maxAttempts: number;
  isOpen?: (r: R) => boolean;
  /**
   * When the record was last tried, lower = longer ago. The monitors pass the tick number they last resumed it in
   * (in memory, set when it is picked): a wall clock can stand still between ticks or give every record of a tick the
   * same second, and a record that never returns writes nothing (review of Next up 34, F3).
   */
  lastTried?: (r: R) => number;
  /** Next up 145: the record's LAST result was a wait (not an attempt). The monitors keep this in memory. */
  waiting?: (r: R) => boolean;
  /** Next up 145: the record is the account's last-resort rung — a waiting one keeps its own tier (never 3). */
  isLastResort?: (r: R) => boolean;
}

/** Tier order, least-recently-tried first inside a tier. */
export function resumeOrder<R extends Resumable>(records: readonly R[], opts: ResumeOpts<R>): R[] {
  const tried = opts.lastTried ?? updatedAtOf;
  const keyed = records.map((r) => ({ r, tier: resumeTier(r, opts.maxAttempts, opts.isOpen?.(r) ?? false, opts), at: tried(r) }));
  keyed.sort((a, b) => a.tier - b.tier || a.at - b.at || a.r.seq - b.r.seq);
  return keyed.map((k) => k.r);
}

/** The records to resume this tick: half the budget by priority, the rest least-recently-tried of any tier. */
export function resumeSlice<R extends Resumable>(records: readonly R[], opts: ResumeOpts<R> & { budget: number; turn?: number }): R[] {
  const budget = Math.max(1, Math.floor(opts.budget));
  if (records.length <= budget) return resumeOrder(records, opts);
  const tried = opts.lastTried ?? updatedAtOf;
  // A budget of one has no half to give: its one slot goes to priority and fairness on alternate passes (`turn`).
  const priority = budget >= 2 ? Math.ceil(budget / 2) : (opts.turn ?? 0) % 2 === 0 ? 1 : 0;
  const taken = resumeOrder(records, opts).slice(0, priority);
  const seen = new Set(taken.map((r) => r.key));
  const rest = records
    .filter((r) => !seen.has(r.key))
    .map((r) => ({ r, at: tried(r) }))
    .sort((a, b) => a.at - b.at || a.r.seq - b.r.seq)
    .slice(0, budget - taken.length)
    .map((x) => x.r);
  return [...taken, ...rest];
}

/**
 * Whether a last resort past the attempts cap is escalated "still retrying" on this resume: the first time, then once
 * per `maxAttempts` COUNTED attempts since the last escalation. A refusal that waits does not count an attempt, so it
 * is never escalated again by this rule (review of Next up 34, F2).
 */
export function lastResortEscalationDue(lastEscalatedAt: number | undefined, attempts: number, maxAttempts: number): boolean {
  return lastEscalatedAt === undefined || attempts - lastEscalatedAt >= Math.max(1, maxAttempts);
}
