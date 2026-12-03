import { ladderFor, MIN_LADDER_ENTRY_HF } from "@zyo/shared";
import { validateLadder, type LadderRung } from "../engine/ladder.js";

/**
 * The ladder an account runs on for the entry HF (health factor) the router records for it now (BUILD-PLAN D7 / A4):
 * `ladderFor(entryHf)`, or the floor's ladder when nothing is recorded (0 / null), when the record is under
 * `MIN_LADDER_ENTRY_HF`, or when the derived ladder fails the keeper's shape check — the ladder the monitor's
 * `resolveLadder` picks (it adds the logging), for the resume checks of RT-20261126-36.
 */
export function ladderOf(entryHf: number | null, floor: readonly LadderRung[]): readonly LadderRung[] {
  if (entryHf === null || !(entryHf > 0) || entryHf < MIN_LADDER_ENTRY_HF) return floor;
  try {
    const ladder = ladderFor(entryHf);
    validateLadder(ladder);
    return ladder;
  } catch {
    return floor;
  }
}
