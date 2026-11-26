import { BaseError, ContractFunctionRevertedError, isAddressEqual, toFunctionSelector, type PublicClient } from "viem";
import { entryGuardErrorsAbi, guardedMorphoVenueAbi } from "../abi/oilskin.js";
import type { Address } from "../types/evm.js";
import { withDeadline } from "./deadline.js";

/**
 * The cbZEC entry guard, read by the keeper as a second price check (MASTER-PLAN D22, Next up 2).
 *
 * `GuardedMorphoBlueVenue.checkEntry(asset)` passes, or reverts naming why a NEW deposit or borrow would
 * be refused right now: a stale or broken ZEC/USD round, Base's sequencer, a cbZEC price on Base too far
 * from ZEC's own (`PegBreak`), or the market's oracle diverging from the guard. The keeper and the Morpho
 * market both price cbZEC at ZEC's price, so a cbZEC depeg is visible to neither; the guard sees it.
 *
 * What the keeper does with it is only this: tell an owner who holds cbZEC on that venue, once per
 * episode. It gains no action, never feeds a valuation, and is read after the tick's accounts are
 * evaluated, so it can neither delay nor stop a protective step (D22). The rules mirror the web's
 * pre-sign check (`web/lib/entryGuard.ts`): a node error is never read as "unguarded" or "clear".
 */

const ZERO: Address = "0x0000000000000000000000000000000000000000";
/** `entryGuardOf(address)` as solc writes it into a contract's dispatch table. */
const ENTRY_GUARD_OF_SELECTOR = toFunctionSelector("entryGuardOf(address)").slice(2).toLowerCase();
const CHECK_ABI = [...guardedMorphoVenueAbi, ...entryGuardErrorsAbi] as const;

export type GuardCheck =
  /** The venue has no guard for the asset: nothing to say. */
  | { kind: "unguarded"; venue: Address }
  /** The guard would let an entry through right now. */
  | { kind: "clear"; venue: Address; guard: Address }
  /** The guard would refuse an entry right now; `name` is the revert's name, `reason` the owner's sentence. */
  | { kind: "refused"; venue: Address; guard: Address; name: string; reason: string }
  /** The check could not be made this tick (a node error, a deadline). Logged, never told as a refusal. */
  | { kind: "unreadable"; reason: string };

/** The part of the owner's sentence that names why, per refusal. Anything else is shown by name. */
const WHY: Readonly<Record<string, string>> = {
  PegBreak: "cbZEC is trading on Base further from ZEC's own price than Oilskin allows",
  StalePrice: "the ZEC/USD price has not updated for longer than the check allows",
  SequencerDown: "Base reports that it is not running normally",
  SequencerFeedUninitialized: "the signal that says whether Base is running normally has not reported yet",
  SequencerGracePeriodNotOver: "Base has just come back after an outage and prices are still catching up",
  NonPositivePrice: "the latest ZEC/USD price reads zero or less",
  RoundNotComplete: "the latest ZEC/USD price update did not finish",
  FutureTimestamp: "the latest ZEC/USD price update is dated in the future",
  MarketOracleDiverges: "the Morpho market values cbZEC differently from Oilskin's price check by more than it allows",
  GuardPriceZero: "Oilskin's price check for cbZEC answered zero",
  OLD: "the USDC/cbZEC pool does not yet hold enough recent price history for the check",
};

/** True for a refusal the keeper has words for; anything else is told without its (RPC-supplied) text. */
export function isKnownRefusal(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(WHY, name);
}

/**
 * The owner's sentence for a refusal. Plain words; no claim about safety. An unrecognised refusal is not
 * echoed: its name or text comes from the RPC's answer, and the owner's message is no place for it.
 */
export function guardRefusalSentence(name: string): string {
  const why = isKnownRefusal(name) ? WHY[name] : "the check refused for a reason the keeper does not recognise";
  return (
    `Oilskin's price check for cbZEC would refuse a new deposit right now: ${why}. ` +
    "Your position and its protection are unchanged — the keeper still acts on its usual ladder. " +
    "This is a warning that cbZEC's market price and ZEC's may have come apart."
  );
}

function decodedRevert(e: unknown): string | null {
  if (!(e instanceof BaseError)) return null;
  const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  // No data, reason or selector: a node can raise this error for a failed read; not a decoded revert.
  if (!r || (!r.data && !r.reason && !r.signature)) return null;
  // A plain-text revert (`require(..., "OLD")`) decodes as errorName "Error" with the text as its reason.
  const named = r.data?.errorName && r.data.errorName !== "Error" ? r.data.errorName : undefined;
  return named ?? r.reason ?? (r.signature ? `revert ${r.signature}` : "an unnamed revert");
}

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

/**
 * Ask `venue` (the registry's current venue for `asset`, from the tick's venue context) whether it would
 * let a new `asset` entry through. Every read has the tick's deadline; nothing here throws.
 */
export async function readGuardCheck(
  client: PublicClient,
  venue: Address,
  asset: Address,
  opts: { deadlineMs: number; signal?: AbortSignal; hasGuardTable?: Map<string, boolean> }
): Promise<GuardCheck> {
  const call = <T>(label: string, work: () => Promise<T>) => withDeadline(label, opts.deadlineMs, opts.signal, work);
  // Whether the venue's code carries the guard table: an address's code does not change, so a read answer
  // is cached per venue (a new venue from the registry is a new key). A failed read is never cached.
  let hasTable = opts.hasGuardTable?.get(venue.toLowerCase());
  if (hasTable === undefined) {
    let code: string | undefined;
    try {
      code = await call(`getCode(${venue})`, () => client.getCode({ address: venue }));
    } catch (e) {
      return { kind: "unreadable", reason: `venue code: ${errMsg(e)}` };
    }
    if (!code || code === "0x") return { kind: "unreadable", reason: `no code at the venue ${venue}` };
    hasTable = code.toLowerCase().includes(ENTRY_GUARD_OF_SELECTOR);
    opts.hasGuardTable?.set(venue.toLowerCase(), hasTable);
  }
  if (!hasTable) return { kind: "unguarded", venue };

  let guard: Address;
  try {
    guard = (await call(`entryGuardOf(${asset})`, () =>
      client.readContract({ address: venue, abi: guardedMorphoVenueAbi, functionName: "entryGuardOf", args: [asset] })
    )) as Address;
  } catch (e) {
    return { kind: "unreadable", reason: `entryGuardOf: ${errMsg(e)}` };
  }
  if (!guard || isAddressEqual(guard, ZERO)) return { kind: "unguarded", venue };

  try {
    await call(`checkEntry(${asset})`, () => client.readContract({ address: venue, abi: CHECK_ABI, functionName: "checkEntry", args: [asset] }));
    return { kind: "clear", venue, guard };
  } catch (e) {
    const name = decodedRevert(e);
    if (name !== null) return { kind: "refused", venue, guard, name, reason: guardRefusalSentence(name) };
    return { kind: "unreadable", reason: `checkEntry: ${errMsg(e)}` };
  }
}
