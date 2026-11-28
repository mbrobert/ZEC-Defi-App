/**
 * The entry guard, asked before a user signs (MASTER-PLAN D18, D20, D21).
 *
 * The cbZEC Morpho market's own oracle cannot be changed, prices ZEC rather than cbZEC and does not check
 * the age of its price (VERIFIED-BASE-FACTS Addendum 20). The venue the deploy registers for cbZEC,
 * `GuardedMorphoBlueVenue`, therefore refuses a deposit or a borrow while its guard (`ChainlinkOracleAdapter`)
 * refuses: a price too old, Base's sequencer down or just back, cbZEC trading away from ZEC, or Morpho's own
 * oracle disagreeing with the guard. Repaying and withdrawing never go through the guard.
 *
 * `readEntryCheck` asks the same question the contract will ask, through `checkEntry`, before anything is
 * signed, so a refusal reaches the user as a sentence instead of a failed transaction after an approval and
 * a signature. Rules:
 *  - The venue is the one the registry names for the asset now, read each time, never assumed.
 *  - Whether the venue HAS a guard is read from its deployed code (the `entryGuardOf` selector in its function
 *    table), never inferred from an error: a node can report a failure the way it reports a revert, and an
 *    error must never be what turns a guarded venue into an unguarded one. A venue whose code carries the
 *    selector must answer `entryGuardOf`; if it cannot, the check fails CLOSED. A zero guard: unguarded.
 *  - `checkEntry` is a lone `readContract`, never a multicall row, so its revert data survives; it is decoded
 *    against the venue's errors AND the adapter's, because the guard's reasons are declared on the adapter.
 *  - An asset the registry does not know fails closed: the check cannot vouch for a venue it cannot find.
 *
 * Abbreviations: ABI = application binary interface.
 */
import { BaseError, ContractFunctionRevertedError, isAddressEqual, toFunctionSelector, type Address } from "viem";
import { CHAINLINK_ORACLE_ADAPTER_ABI, COLLATERAL_REGISTRY_ABI, GUARDED_VENUE_ABI } from "./abi/oilskin";
import type { ReadClient } from "./reads";

const ZERO: Address = "0x0000000000000000000000000000000000000000";
/** `entryGuardOf(address)`, as solc writes it into a contract's function table (PUSH4 selector). */
const ENTRY_GUARD_OF_SELECTOR = toFunctionSelector("entryGuardOf(address)").slice(2).toLowerCase();
/** The longest reason name shown inside a sentence; anything longer is cut. */
const MAX_NAME = 60;

/** The venue's ABI plus the adapter's errors: `checkEntry` can revert with either contract's error. */
export const ENTRY_CHECK_ABI = [
  ...GUARDED_VENUE_ABI,
  ...CHAINLINK_ORACLE_ADAPTER_ABI.filter((x) => (x as { type: string }).type === "error"),
] as const;

export type EntryCheck =
  /** The asset's venue has no entry guard: nothing to ask. */
  | { kind: "unguarded"; venue: Address }
  /** The guard answered and the venue would let an entry through right now. */
  | { kind: "clear"; venue: Address; guard: Address }
  /** The venue would refuse an entry right now; `reason` is the sentence to show. */
  | { kind: "refused"; venue: Address; guard: Address; name: string; reason: string }
  /** The check could not be made; an entry is refused until it can be. */
  | { kind: "unreadable"; reason: string };

/** Every refusal the guard or the venue can raise on entry, each with the sentence a user is shown. */
export const ENTRY_GUARD_REFUSALS = [
  "StalePrice",
  "PegBreak",
  "SequencerDown",
  "SequencerFeedUninitialized",
  "SequencerGracePeriodNotOver",
  "NonPositivePrice",
  "RoundNotComplete",
  "FutureTimestamp",
  "MarketOracleDiverges",
  "GuardPriceZero",
] as const;
export type EntryGuardRefusal = (typeof ENTRY_GUARD_REFUSALS)[number];

const AFTER = " Nothing was signed. This check does not block repaying or withdrawing.";

const PLAIN: Record<EntryGuardRefusal, (asset: string) => string> = {
  StalePrice: (a) => `The ZEC price Oilskin checks before a new ${a} deposit or loan has not updated for longer than the check allows, so none can start until it updates.`,
  PegBreak: (a) => `${a} is trading on Base further from ZEC's own price than Oilskin allows for a new deposit or loan, so none can start until the two prices come back together.`,
  SequencerDown: (a) => `Base reports that it is not running normally, and prices read while it is down cannot be trusted, so new ${a} deposits and loans wait until it recovers.`,
  SequencerFeedUninitialized: (a) => `The signal that says whether Base is running normally has not reported yet, so new ${a} deposits and loans wait until it does.`,
  SequencerGracePeriodNotOver: (a) => `Base has just come back after an outage, and Oilskin waits for prices to catch up before new ${a} deposits and loans. Try again later.`,
  NonPositivePrice: (a) => `The latest ZEC price reads zero or less, which cannot be a real price, so new ${a} deposits and loans wait until a real one arrives.`,
  RoundNotComplete: (a) => `The latest ZEC price update did not finish, so new ${a} deposits and loans wait until a complete one arrives.`,
  FutureTimestamp: (a) => `The latest ZEC price update is dated in the future, so Oilskin cannot use it, and new ${a} deposits and loans wait until a correctly dated one arrives.`,
  MarketOracleDiverges: (a) => `The Morpho Blue market that would hold this loan values ${a} differently from the price Oilskin checks, by more than Oilskin allows, so new deposits and loans wait until the two agree.`,
  GuardPriceZero: (a) => `Oilskin's price check for ${a} answered zero, which cannot be a real price, so new deposits and loans wait until it answers a real one.`,
};

/**
 * The sentence for a refusal by name. `OLD` is the pool's own string revert when it holds less price
 * history than the guard's average needs. A name with no sentence is shown by name, not hidden.
 */
export function entryGuardPlain(name: string, asset: string): string {
  if ((ENTRY_GUARD_REFUSALS as readonly string[]).includes(name)) return PLAIN[name as EntryGuardRefusal](asset) + AFTER;
  if (name === "OLD") {
    return `The ${poolName(asset)} trading pool does not yet hold enough recent price history for Oilskin's check, so new ${asset} deposits and loans wait until it does.${AFTER}`;
  }
  const shown = name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}…` : name;
  return `Oilskin's price check refused a new ${asset} deposit or loan for a reason this page has no words for yet (${shown}).${AFTER}`;
}

function poolName(asset: string): string {
  return asset === "cbZEC" ? "USDC/cbZEC" : asset;
}

/** The sentence when the check itself could not be made. */
export function entryUnreadablePlain(asset: string, what: string): string {
  return `Oilskin could not ${what}, so it will not start a ${asset} deposit or loan until it can. Nothing was signed. Try again in a minute.`;
}

function decodedRevert(e: unknown): { name: string } | null {
  if (!(e instanceof BaseError)) return null;
  const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  // No revert data, reason or selector: not a decoded revert (a node can raise this error for a failed read).
  if (!r || (!r.data && !r.reason && !r.signature)) return null;
  // A plain-text revert (`require(..., "OLD")`) decodes as errorName "Error" with the text as its reason:
  // the text is what names it.
  const named = r.data?.errorName && r.data.errorName !== "Error" ? r.data.errorName : undefined;
  return { name: named ?? r.reason ?? (r.signature ? `revert ${r.signature}` : "an unnamed revert") };
}

/**
 * Ask, before a user signs, whether `asset`'s venue would let a deposit or a borrow in right now.
 * `symbol` is only for the sentence.
 */
export async function readEntryCheck(client: ReadClient, registry: Address, asset: Address, symbol: string): Promise<EntryCheck> {
  let venue: Address;
  try {
    venue = (await client.readContract({ address: registry, abi: COLLATERAL_REGISTRY_ABI, functionName: "venueOf", args: [asset] })) as Address;
  } catch {
    return { kind: "unreadable", reason: entryUnreadablePlain(symbol, `read which lending venue holds ${symbol}`) };
  }
  if (!venue || isAddressEqual(venue, ZERO)) {
    return { kind: "unreadable", reason: entryUnreadablePlain(symbol, `find ${symbol} in its registry`) };
  }

  let code: string | undefined;
  try {
    code = await client.getCode({ address: venue });
  } catch {
    return { kind: "unreadable", reason: entryUnreadablePlain(symbol, `read the lending venue that holds ${symbol}`) };
  }
  if (!code || code === "0x") return { kind: "unreadable", reason: entryUnreadablePlain(symbol, `find the lending venue that holds ${symbol}`) };
  if (!code.toLowerCase().includes(ENTRY_GUARD_OF_SELECTOR)) return { kind: "unguarded", venue };

  // The venue has a guard table: it must answer. Any failure here fails closed.
  let guard: Address;
  try {
    guard = (await client.readContract({ address: venue, abi: GUARDED_VENUE_ABI, functionName: "entryGuardOf", args: [asset] })) as Address;
  } catch {
    return { kind: "unreadable", reason: entryUnreadablePlain(symbol, `ask the lending venue whether ${symbol} has a price check`) };
  }
  if (!guard || isAddressEqual(guard, ZERO)) return { kind: "unguarded", venue };
  return checkEntryOn(client, venue, guard, asset, symbol);
}

/**
 * Ask `checkEntry` of a venue already identified (and, for cbZEC, already checked against its pins): the lane read
 * asks the SAME venue it verified rather than reading `venueOf` again (MASTER-PLAN Next up 1).
 */
export async function checkEntryOn(client: ReadClient, venue: Address, guard: Address, asset: Address, symbol: string): Promise<EntryCheck> {
  try {
    await client.readContract({ address: venue, abi: ENTRY_CHECK_ABI, functionName: "checkEntry", args: [asset] });
    return { kind: "clear", venue, guard };
  } catch (e) {
    const d = decodedRevert(e);
    if (d) return { kind: "refused", venue, guard, name: d.name, reason: entryGuardPlain(d.name, symbol) };
    // Not a decoded revert (no data, or a node failure): the check could not be made.
    return { kind: "unreadable", reason: entryUnreadablePlain(symbol, `reach its price check for ${symbol}`) };
  }
}

/**
 * The sentence that stops an entry, or null when the check lets it through. `requireGuard` (cbZEC, the founder's
 * rule): a venue with no guard, or a check not read yet, refuses too — the cbZEC lane opens only on a guard that
 * answered clear. cbBTC and WETH keep the old rule (an unguarded venue is let through).
 */
export function entryRefusal(check: EntryCheck | null, opts: { requireGuard?: boolean } = {}): string | null {
  if (!check) return opts.requireGuard ? "The price check for cbZEC has not answered yet, so nothing can be signed. Wait a moment and try again." : null;
  if (check.kind === "refused" || check.kind === "unreadable") return check.reason;
  if (check.kind === "unguarded" && opts.requireGuard) return "The lending venue for cbZEC has no price check, so Oilskin will not open a cbZEC loan through it.";
  return null;
}
