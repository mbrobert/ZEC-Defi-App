/**
 * The in-app ZEC entry in the web app: native ZEC, sent from the holder's own Zcash wallet, arrives
 * as Solana ZEC (the token Kamino's ZCASH market accepts) in the holder's own Solana wallet, through
 * NEAR Intents (`docs/MASTER-PLAN.md` D16, stage 1 item 3). SHIPPED DARK.
 *
 * Two locks, as for Door 1 (`lib/exit.ts`), and no quote is asked of the bridge until both are open:
 *
 * 1. `NEXT_PUBLIC_ZEC_ENTRY_ENABLED` — the operator's switch, checked here. While it is off nothing
 *    renders and no request leaves the browser, not even to Oilskin's own service.
 * 2. A `docs/VERIFIED-ZEC-ROUTES-<date>.md` carrying the entry's own readiness line — the
 *    precondition, checked by the yield service (`/v1/entry-readiness`), which is the side with a
 *    filesystem. Anything but an HTTP 200 with an exact `ready: true` is a refusal.
 *
 * A status check for an address that has been issued asks the flag only, not the service again: once
 * a holder may have sent ZEC, what the bridge reports is the one view of it they have, and a lock
 * closing (or Oilskin's service going down) must not take that view away.
 *
 * THE BROWSER ASKS THE BRIDGE ITSELF (the founder's choice, 2026-11-23). Oilskin's service is asked
 * one yes/no question and is never sent an amount or an address, so it never sees a holder's Zcash
 * and Solana addresses together and cannot be the party that hands out a deposit address. The
 * bridge's answer is read by `readEntryQuote` (`@zyo/shared`), which refuses a quote for another
 * amount or address and a deposit address that is not a valid transparent Zcash address.
 *
 * Oilskin never holds the coin and never signs (`CLAUDE.md` rule 1): the holder sends the ZEC from
 * their own Zcash wallet, to a deposit address shown in full.
 */
import {
  ENTRY_MIN_DEPOSIT_WINDOW_MS,
  buildEntryQuoteRequest,
  oneClickBridgeNowMs,
  oneClickSendByMs,
  readEntryQuote,
  readEntryStatus,
  zecEntryReadiness,
  type EntryQuote,
  type EntryQuoteRead,
  type EntryStatusRead,
  type ZecEntryReadiness,
} from "@zyo/shared";
import { ENV } from "@/lib/env";

/**
 * NEAR Intents' 1Click service. Read 2026-11-22 and 2026-11-23
 * (`docs/ZEC-ROUTES-PARTIAL-2026-11-22.md` §1, §6); it answers browsers from any origin.
 */
export const ONECLICK_ORIGIN = "https://1click.chaindefuser.com";

type Deps = { fetchImpl?: typeof fetch; now?: () => number };

/**
 * How long any one request may take before it counts as unanswered. A product choice, not a fact
 * about the bridge: a hung request must not leave the page stuck on "Asking the bridge…".
 */
export const ENTRY_FETCH_TIMEOUT_MS = 20_000;
const timeout = (): AbortSignal | undefined => (typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(ENTRY_FETCH_TIMEOUT_MS) : undefined);

/** Whether this build offers the entry at all: the flag, which is all a browser can know by itself. */
export function zecEntryOffered(): boolean {
  return ENV.zecEntryEnabled;
}

const SERVICE_UNREACHABLE: ZecEntryReadiness = {
  ready: false,
  blockedBy: "facts-missing",
  reason: "Oilskin's service could not be asked whether this route has been checked, so it is not offered. Nothing has been sent.",
};

/**
 * Both locks, in order. With the flag off this touches no network. With it on, the yield service is
 * asked, and only an exact `ready: true` opens the entry: a failure, a timeout or a body this build
 * cannot read all count as shut.
 */
export async function fetchEntryReadiness(deps: Deps = {}): Promise<ZecEntryReadiness> {
  const local = zecEntryReadiness({ factsPresent: true, flagEnabled: ENV.zecEntryEnabled });
  if (!local.ready) return local;
  try {
    const res = await (deps.fetchImpl ?? fetch)(new URL("/v1/entry-readiness", ENV.yieldUrl).toString(), { signal: timeout() });
    if (res.status !== 200) return SERVICE_UNREACHABLE;
    const body = (await res.json()) as Record<string, unknown> | null;
    if (body && body.ready === true && body.blockedBy === null) return { ready: true, blockedBy: null, reason: "" };
    // RT-20261124-3: the sentence is rebuilt here from `blockedBy` alone, from the same fixed copy the honest service
    // sends; the service's own `reason` text is never shown, so a compromised service cannot put words (an address) on
    // the step where the holder expects a deposit address.
    if (body && body.ready === false && (body.blockedBy === "facts-missing" || body.blockedBy === "flag-off")) {
      return zecEntryReadiness({ factsPresent: body.blockedBy !== "facts-missing", flagEnabled: body.blockedBy !== "flag-off" });
    }
    return SERVICE_UNREACHABLE;
  } catch {
    return SERVICE_UNREACHABLE;
  }
}

/** A typed ZEC amount ("0.5", "1", ".25") as zatoshi, or null. Up to 8 decimals; no float on the way. */
export function parseZecAmount(text: string): string | null {
  const t = text.trim();
  if (!/^(\d{1,12}(\.\d{0,8})?|\.\d{1,8})$/.test(t)) return null;
  const [whole = "", frac = ""] = t.split(".");
  const z = BigInt((whole || "0") + frac.padEnd(8, "0"));
  return z > 0n ? z.toString() : null;
}

export type EntryQuoteInput = {
  zatoshiIn: string;
  /** The holder's transparent Zcash address: where a refund lands. */
  refundTo: string;
  /** The holder's Solana wallet: where the Solana ZEC is delivered. */
  solanaRecipient: string;
  /** true = a preview that issues no deposit address; false = the real quote, which issues one. */
  dry: boolean;
};

/**
 * Ask the bridge for a quote. Refused locally, with no request to the bridge, while either lock is
 * shut or the inputs do not check out.
 */
export async function requestEntryQuote(input: EntryQuoteInput, deps: Deps = {}): Promise<EntryQuoteRead> {
  const readiness = await fetchEntryReadiness(deps);
  if (!readiness.ready) return { kind: "refused", reason: readiness.reason };
  const now = (deps.now ?? Date.now)();
  const built = buildEntryQuoteRequest({ ...input, nowMs: now });
  if (!built.ok) return { kind: "refused", reason: built.reason };
  let status: number;
  let body: unknown;
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${ONECLICK_ORIGIN}/v0/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(built.body),
      redirect: "error",
      signal: timeout(),
    });
    status = res.status;
    body = await res.json().catch(() => null);
  } catch {
    return { kind: "unreadable", reason: "The bridge could not be reached, so there is no quote to show you. Nothing has been sent." };
  }
  return readEntryQuote(status, body, built.body, (deps.now ?? Date.now)());
}

/** The issued transfer a status is checked against: the request this page sent and the floor it showed (item 88). */
export type IssuedTransfer = { depositAddress: string; recipient: string; refundTo: string; zatoshiIn: string; minZecOut: string; requestDeadline: string };

/**
 * What, in a status read, takes the "send exactly…" prompt away for good, until the quote is discarded
 * (RT-20261128-62 (b), the exit's `stopReason`): a 404, a mismatch, or a status past PENDING_DEPOSIT — the bridge has
 * seen a deposit, and a later PENDING_DEPOSIT (a stale cache, a flip) does not undo that.
 */
export function entryStopReason(s: EntryStatusRead): string | null {
  if (s.kind === "not-found" || s.kind === "mismatch") return s.reason;
  if (s.kind === "status" && s.status !== "PENDING_DEPOSIT") return "The bridge has seen a deposit to this address. Do not send to it again.";
  return null;
}

/**
 * The bridge-in's "do not send" latch, applied to each status read (Next up 47, RT-20261124-2): the latest stop reason
 * wins, and once set no later read lifts it — an unreadable read, or a PENDING_DEPOSIT again after a 404, a mismatch or
 * a seen deposit. Only discarding the quote clears it (the component's `discard()`).
 */
export function entryDisownedLatch(prev: string | null, s: EntryStatusRead): string | null {
  return entryStopReason(s) ?? prev;
}

/**
 * Why the bridge-in's "send exactly…" prompt is hidden, or null when it may show (RT-20261128-62, the exit's
 * `exitSendRefusal` for a send the holder makes from their own wallet): a stop latched since the quote was issued
 * (b); no readable PENDING_DEPOSIT yet, or an unreadable latest read (a); or less than the least deposit window left
 * before the earlier of the address's and the request's deadlines, on the latest the bridge's clock can be (c).
 */
export function entryPromptRefusal(g: { quote: EntryQuote; status: EntryStatusRead | null; stopped: string | null; nowMs: number; monoNowMs?: number }): string | null {
  if (g.stopped) return g.stopped;
  if (g.status === null) return "Checking this address with the bridge before you send anything to it…";
  if (g.status.kind === "not-found" || g.status.kind === "mismatch") return g.status.reason;
  if (g.status.kind === "unreadable") return "The bridge's status for this address cannot be read right now, so do not send to it yet. This page keeps asking.";
  if (g.status.status !== "PENDING_DEPOSIT") return "The bridge has seen a deposit to this address. Do not send to it again.";
  const bridgeNow = g.monoNowMs === undefined ? oneClickBridgeNowMs(g.quote, g.nowMs) : oneClickBridgeNowMs(g.quote, g.nowMs, g.monoNowMs);
  const left = oneClickSendByMs(g.quote) - bridgeNow;
  if (!(left > 0)) return "This address's deadline has passed. Do not send to it. If you already sent before the deadline, the status below is still being checked.";
  if (left < ENTRY_MIN_DEPOSIT_WINDOW_MS) return "This address is too close to its deadline for a Zcash transfer to be sure to reach it. Do not send to it; ask for a new quote.";
  return null;
}

/**
 * Ask the bridge where an issued transfer stands. Reading only. Behind the flag, but not the service:
 * see the note at the top of this file.
 */
export async function fetchEntryStatus(issued: IssuedTransfer, deps: Deps = {}): Promise<EntryStatusRead> {
  const cannot = "This page cannot check on the transfer right now. That does not change a transfer you have already sent.";
  if (!ENV.zecEntryEnabled) return { kind: "unreadable", reason: cannot };
  try {
    const url = new URL("/v0/status", ONECLICK_ORIGIN);
    url.searchParams.set("depositAddress", issued.depositAddress);
    const res = await (deps.fetchImpl ?? fetch)(url.toString(), { redirect: "error", signal: timeout() });
    return readEntryStatus(res.status, await res.json().catch(() => null), issued);
  } catch {
    return { kind: "unreadable", reason: cannot };
  }
}
