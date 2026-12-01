/**
 * A capped close does not spend a refire (Next up 107, review of `8124add`).
 *
 * One keeper transaction closes at most `MAX_CLOSE_IDS_PER_TX` LP ids (RT-20261124-23); the plan records how many the
 * rung wanted and left out (`closeLeftOver`). Such a send confirms and the rung stays fired, so the ordinary re-arm
 * would count it against `maxRungRefires` — and a stranger who mints enough dust ids to the account could spend the
 * whole budget while a real position is still open. Here a capped CONFIRMED re-arms its rung uncounted, but only:
 *
 *   • while the leftover keeps FALLING: it must be under every earlier capped record of the same rung in this
 *     episode; a leftover that holds or grows is counted again, as before;
 *   • for as many sends as the ids left over at the FIRST cap need: ⌈first leftover / MAX_CLOSE_IDS_PER_TX⌉. A
 *     stranger minting just under the cap each round keeps the count falling by one, and without this bound would
 *     buy one keeper transaction per id minted (fresh-eyes review of 107, M1);
 *   • when the operator allows re-arms at all (`maxRungRefires > 0`, the caller's `enabled`).
 *
 * The cap cuts a stranger's ids before the account's own (`ownFirst`), so a leftover is usually dust — but a real
 * position that was never staked, or whose stake record was lost, looks exactly like dust, and that is the position
 * this exists for. The bounds keep what a stranger can make the keeper spend proportional to what they minted.
 *
 * Pure: both the Base and the Solana monitor call it with the rung's records from the current episode, and with the
 * rung's `CappedHistory` (Next up 115): the store prunes old terminal records, so the earliest capped ones — the first
 * leftover that sets the bound, and the count of sends against it — would otherwise vanish in a long episode and reset
 * the bound one send per prune. The summary lives on the account record and is never pruned.
 */
import { MAX_CLOSE_IDS_PER_TX } from "../dispatch/policy.js";

export interface CappedRecordView {
  seq: number;
  status: string;
  closeLeftOver?: number;
}

export interface CappedRearm {
  /** True when this re-arm is not counted against the rung's refire budget. */
  free: boolean;
  /** The last record's leftover (0 when absent). */
  leftOver: number;
  /** The lowest leftover among the earlier capped CONFIRMED records; null when there is none. */
  lowestBefore: number | null;
  /** Capped CONFIRMED records so far, the last included, and how many the first cap's leftover allows. */
  cappedSends: number;
  allowed: number;
}

/**
 * Next up 115: every capped CONFIRMED record of one rung in one episode, summarised up to `lastSeq` — what
 * `cappedRearm` needs once the records themselves may have been pruned. Kept on the account record, per rung.
 */
export interface CappedHistory {
  episode: number;
  /** The FIRST capped record's leftover: it sets how many free sends the episode gets. */
  first: number;
  /** Capped CONFIRMED records folded in so far. */
  sends: number;
  /** The newest record folded in. */
  lastSeq: number;
  /** The lowest leftover so far, that record included. */
  lowest: number;
  /** The lowest leftover BEFORE the record at `lastSeq`; null when it is the only one. */
  lowestBeforeLast: number | null;
}

function capped(d: CappedRecordView): boolean {
  return d.status === "CONFIRMED" && (d.closeLeftOver ?? 0) > 0;
}

function wellFormed(h: CappedHistory | undefined): h is CappedHistory {
  const n = (x: unknown) => typeof x === "number" && Number.isInteger(x) && x >= 0;
  return (
    !!h &&
    n(h.episode) &&
    n(h.first) && h.first > 0 &&
    n(h.sends) && h.sends > 0 &&
    n(h.lastSeq) &&
    n(h.lowest) && h.lowest > 0 && h.lowest <= h.first &&
    (h.lowestBeforeLast === null || (n(h.lowestBeforeLast) && h.lowestBeforeLast > 0))
  );
}

/**
 * Fold the rung's records (this episode's) into its summary: those after `prev.lastSeq`, oldest first. A summary from
 * another episode, or a malformed one, is dropped and the fold starts from the records. Idempotent.
 */
export function foldCapped(prev: CappedHistory | undefined, records: readonly CappedRecordView[], episode: number): CappedHistory | undefined {
  let h: CappedHistory | undefined = wellFormed(prev) && prev.episode === episode ? { ...prev } : undefined;
  const fresh = records.filter((d) => capped(d) && (!h || d.seq > h.lastSeq)).sort((a, b) => a.seq - b.seq);
  for (const d of fresh) {
    const l = d.closeLeftOver!;
    h = h
      ? { episode, first: h.first, sends: h.sends + 1, lastSeq: d.seq, lowest: Math.min(h.lowest, l), lowestBeforeLast: h.lowest }
      : { episode, first: l, sends: 1, lastSeq: d.seq, lowest: l, lowestBeforeLast: null };
  }
  return h;
}

export function cappedRearm(last: CappedRecordView, sameRungThisEpisode: readonly CappedRecordView[], enabled: boolean, history?: CappedHistory): CappedRearm {
  const leftOver = last.status === "CONFIRMED" ? (last.closeLeftOver ?? 0) : 0;
  // Next up 115: when the summary ends at `last`, it is the whole history, pruned records included.
  if (wellFormed(history) && leftOver > 0 && history.lastSeq === last.seq) {
    const allowed = Math.ceil(history.first / MAX_CLOSE_IDS_PER_TX);
    const lowestBefore = history.lowestBeforeLast;
    const cappedSends = history.sends;
    const free = enabled && (lowestBefore === null || leftOver < lowestBefore) && cappedSends <= allowed;
    return { free, leftOver, lowestBefore, cappedSends, allowed };
  }
  let lowestBefore: number | null = null;
  let first: CappedRecordView | null = null;
  let cappedSends = leftOver > 0 ? 1 : 0;
  for (const d of sameRungThisEpisode) {
    if (d.seq >= last.seq || d.status !== "CONFIRMED") continue;
    const l = d.closeLeftOver ?? 0;
    if (l <= 0) continue;
    cappedSends += 1;
    if (lowestBefore === null || l < lowestBefore) lowestBefore = l;
    if (first === null || d.seq < first.seq) first = d;
  }
  const firstLeftOver = first ? (first.closeLeftOver ?? 0) : leftOver;
  const allowed = Math.ceil(firstLeftOver / MAX_CLOSE_IDS_PER_TX);
  const free = enabled && leftOver > 0 && (lowestBefore === null || leftOver < lowestBefore) && cappedSends <= allowed;
  return { free, leftOver, lowestBefore, cappedSends, allowed };
}

/**
 * Next up 115: fold an account's records of its OPEN episode into each rung's summary (both monitors call this every
 * evaluation). No open episode: no summary. A summary from an earlier episode is dropped.
 */
export function foldEpisode<R extends CappedRecordView & { rung: string; episode: number }>(
  prev: Readonly<Record<string, CappedHistory>> | undefined,
  episode: number | null,
  records: readonly R[]
): Record<string, CappedHistory> {
  const out: Record<string, CappedHistory> = {};
  if (episode === null) return out;
  const byRung = new Map<string, R[]>();
  for (const d of records) {
    if (d.episode !== episode) continue;
    const arr = byRung.get(d.rung) ?? [];
    arr.push(d);
    byRung.set(d.rung, arr);
  }
  const rungs = new Set([...Object.keys(prev ?? {}), ...byRung.keys()]);
  for (const rung of rungs) {
    const h = foldCapped(prev?.[rung], byRung.get(rung) ?? [], episode);
    if (h) out[rung] = h;
  }
  return out;
}
