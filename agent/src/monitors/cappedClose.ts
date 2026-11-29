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
 * Pure: both the Base and the Solana monitor call it with the rung's records from the current episode.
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

export function cappedRearm(last: CappedRecordView, sameRungThisEpisode: readonly CappedRecordView[], enabled: boolean): CappedRearm {
  const leftOver = last.status === "CONFIRMED" ? (last.closeLeftOver ?? 0) : 0;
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
