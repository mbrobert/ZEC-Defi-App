/**
 * NEAR Intents' 1Click service, as Oilskin uses it: the in-app ZEC entry (Door 2 performed in-app,
 * `docs/MASTER-PLAN.md` D16 and stage 1 item 3). SHIPPED DARK behind its own facts lock.
 *
 * Abbreviations: ZEC = Zcash's native coin; SPL = Solana Program Library (Solana's token standard);
 * bps = basis points (1 bps = 0.01 %); ISO = the ISO 8601 date-time format.
 *
 * WHAT THE ROUTE IS
 *
 * A holder with ZEC at a transparent Zcash address asks the service for a quote. A real (not dry)
 * quote names a deposit address on Zcash. The holder sends ZEC there FROM THEIR OWN Zcash wallet, and
 * the service issues Solana ZEC (an SPL token that stands for the deposited ZEC, the token Kamino's
 * ZCASH market accepts) to the holder's own Solana wallet. Oilskin never holds the coin, never signs,
 * and never builds the Zcash transfer (`CLAUDE.md` rule 1, D16). The founder chose, on 2026-11-23,
 * that the BROWSER asks the service directly: Oilskin's own server never sees the holder's Zcash and
 * Solana addresses side by side, and cannot be the one that hands out a deposit address.
 *
 * WHAT THIS MODULE IS
 *
 * The request builder and the response readers, nothing else. It holds no URL and reaches no
 * network; the caller fetches and passes the HTTP status and parsed body in.
 *
 * What was OBSERVED (2026-11-23, `docs/ZEC-ROUTES-PARTIAL-2026-11-22.md` §6, raw responses in
 * `docs/research/near-intents-quotes-2026-11-23.json`): a dry quote, a refusal, and the status
 * endpoint's answer for an address it never issued. What follows the service's SPECIFICATION only
 * (openapi 0.1.10; the fields this module reads are extracted in
 * `docs/research/near-intents-openapi-0.1.10-extract.json`): the four deposit fields of a real
 * quote, and the whole status answer for an issued address. Those are checked hard rather than
 * trusted, and the entry's own facts lock stays shut until a real transfer has been observed.
 *
 * Every reader is strict. A number this build does not recognise is not a zero, and a quote that
 * answers for a different amount, address, slippage, fee or deadline than the one asked for is not a
 * quote for this request (the same rule as Door 1's RT-5).
 */

import { parseZcashAddress } from "./zcashAddress.js";
import { checkZecExitDestination, factsFileDeclares } from "./zecExit.js";
import { SOLANA_TOKENS } from "./solana.js";
import { atomic, base58Bytes, digits, isObj, isoTime, isSignature } from "./oneClickRead.js";

// ---------------------------------------------------------------------------
// The asset ids the service uses (read from its token list, 2026-11-22 and again 2026-11-23)
// ---------------------------------------------------------------------------

export const ONECLICK_ASSET = {
  /** Native ZEC on the Zcash chain. 8 decimals. */
  zecNative: "nep141:zec.omft.near",
  /** Solana ZEC: the SPL mint Kamino's ZCASH market accepts (`SOLANA_TOKENS.ZEC.mint`). 8 decimals. */
  zecSolana: `1cs_v1:sol:spl:${SOLANA_TOKENS.ZEC.mint}`,
} as const;

/** Where every shape and asset id in this module was read. Carried on every parsed quote. */
export const NEAR_INTENTS_VERIFIED_IN = "docs/ZEC-ROUTES-PARTIAL-2026-11-22.md §6 (read 2026-11-23)";

// ---------------------------------------------------------------------------
// Product choices — Oilskin's settings, not facts about the route. Each is shown or stated where it
// matters, and each is the founder's to change.
// ---------------------------------------------------------------------------

/**
 * How far below its own quote the bridge may deliver before it must refund instead
 * (`slippageTolerance`). Every 2026-11-23 read used 100 bps, and its `minAmountOut` was exactly
 * floor(amountOut × 0.99). The screen states this allowance as Oilskin's setting.
 */
export const ENTRY_SLIPPAGE_BPS = 100;

/**
 * The request's `deadline`: per the specification, "when the user refund begins if the swap isn't
 * completed by then", and it "must exceed the time required for the deposit transaction to be
 * mined". Two hours is what every 2026-11-23 read asked for and was accepted.
 */
export const ENTRY_REQUEST_DEADLINE_MS = 2 * 60 * 60 * 1000;

/**
 * The least time a REAL quote's deposit deadline may leave, measured from both this page's clock and
 * the bridge's own `timestamp`. A Zcash transfer needs at least a block and the bridge's
 * confirmations (how many is unread), so an address that expires sooner is refused rather than shown.
 * Thirty minutes is a placeholder pending the founder's decision.
 */
export const ENTRY_MIN_DEPOSIT_WINDOW_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Readiness — the entry's OWN facts lock, and its flag
// ---------------------------------------------------------------------------

/**
 * The line a `docs/VERIFIED-ZEC-ROUTES-<date>.md` must carry, alone on a line, before the entry's
 * lock opens. It is not Door 1's line: Door 1's questions are about USDC → ZEC out, and a pass that
 * answers them can say nothing about a ZEC deposit into Solana. Matched like Door 1's
 * (`factsFileDeclares`): quoted, fenced or commented copies never count.
 */
export const ZEC_ENTRY_FACTS_READY_LINE = "ZEC entry readiness: every entry question is answered in this file.";

/** What that file must answer before the entry opens. Shown beside the closed state. */
export const ZEC_ENTRY_OPEN_QUESTIONS: readonly string[] = [
  "A real (not dry) ZEC → Solana ZEC quote, observed: the deposit address, its deadline and the time it goes cold, as the service actually returns them.",
  "A real deposit, followed through the status endpoint to SUCCESS, with the delay measured from the Zcash send to the Solana token arriving.",
  "How many Zcash confirmations the bridge waits for before it credits a deposit.",
  "A short deposit, followed to its refund: where the refund lands, how long it takes, and what it costs.",
  "What happens to a deposit sent after the deadline.",
  "Who mints the Solana ZEC token and what backs it: the signer set, how many, who, and what threshold.",
  "What the bridge's screening does to a deposit it holds, and how a held deposit is released.",
];

/** Whether a facts file's text declares the entry's questions answered. */
export function zecEntryFactsDeclareReady(markdown: unknown): boolean {
  return factsFileDeclares(markdown, ZEC_ENTRY_FACTS_READY_LINE);
}

export type ZecEntryBlocker = "facts-missing" | "flag-off";

export interface ZecEntryReadiness {
  ready: boolean;
  blockedBy: ZecEntryBlocker | null;
  /** Shown verbatim when refused. Never blank. */
  reason: string;
}

/** Whether the in-app entry may run. The facts beat the flag, as for Door 1. */
export function zecEntryReadiness(input: { factsPresent: boolean; flagEnabled: boolean }): ZecEntryReadiness {
  if (!input.factsPresent) {
    return {
      ready: false,
      blockedBy: "facts-missing",
      reason:
        "Bridging ZEC in from here is not switched on. The bridge's fees and minimum have been read, but not a real transfer: how long it takes, who holds the coin in transit, or what happens to one that is never filled. Oilskin does not offer a route it has not read in full. The route itself is NEAR Intents, which you can use directly.",
    };
  }
  if (!input.flagEnabled) {
    return { ready: false, blockedBy: "flag-off", reason: "Bridging ZEC in from here is built but switched off in this deployment." };
  }
  return { ready: true, blockedBy: null, reason: "" };
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export type SolanaRecipientCheck = { ok: true; address: string } | { ok: false; reason: string };

/**
 * The Solana wallet the token is delivered to: 32 bytes in base58, and not the ZEC mint itself.
 * Naming the mint is what made every 2026-11-22 quote fail (§6.1). It cannot tell the holder's own
 * wallet from another well-formed one, which is why the web takes it from the connected wallet.
 */
export function checkSolanaRecipient(candidate: unknown): SolanaRecipientCheck {
  if (typeof candidate !== "string") return { ok: false, reason: "Connect the Solana wallet the ZEC should arrive in." };
  const s = candidate.trim();
  const bytes = s.length >= 32 && s.length <= 44 ? base58Bytes(s) : null;
  if (!bytes || bytes.length !== 32) return { ok: false, reason: "That is not a Solana wallet address." };
  if (s === SOLANA_TOKENS.ZEC.mint) return { ok: false, reason: "That is the ZEC token's own address on Solana, not a wallet. Connect your wallet instead." };
  return { ok: true, address: s };
}

/** The request body, exactly as it is sent, so the answer's echo can be compared with it. */
export interface EntryQuoteRequest {
  dry: boolean;
  swapType: "EXACT_INPUT";
  slippageTolerance: number;
  originAsset: string;
  depositType: "ORIGIN_CHAIN";
  destinationAsset: string;
  amount: string;
  refundTo: string;
  refundType: "ORIGIN_CHAIN";
  recipient: string;
  recipientType: "DESTINATION_CHAIN";
  deadline: string;
}

export type EntryRequestBuild = { ok: true; body: EntryQuoteRequest } | { ok: false; reason: string };

/**
 * Build the quote request for native ZEC (sent from the holder's own Zcash wallet) → Solana ZEC at
 * `solanaRecipient`. The refund address must be one the route can pay: a mainnet t1 or t3
 * (`checkZecExitDestination`; a Sapling refund address was refused by the service on 2026-11-23), and
 * the DECODED address is what is sent, never the raw paste (ZX-3).
 */
export function buildEntryQuoteRequest(input: { zatoshiIn: unknown; refundTo: unknown; solanaRecipient: unknown; dry: boolean; nowMs: number }): EntryRequestBuild {
  const amount = atomic(input.zatoshiIn);
  if (!amount) return { ok: false, reason: "Enter how much ZEC to bridge." };
  const refund = checkZecExitDestination(input.refundTo);
  if (!refund.accepted || !refund.address) return { ok: false, reason: refund.sentence };
  const recipient = checkSolanaRecipient(input.solanaRecipient);
  if (!recipient.ok) return { ok: false, reason: recipient.reason };
  if (!Number.isFinite(input.nowMs)) return { ok: false, reason: "The page has no clock to date the request by." };
  return {
    ok: true,
    body: {
      dry: input.dry,
      swapType: "EXACT_INPUT",
      slippageTolerance: ENTRY_SLIPPAGE_BPS,
      originAsset: ONECLICK_ASSET.zecNative,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: ONECLICK_ASSET.zecSolana,
      amount,
      refundTo: refund.address,
      refundType: "ORIGIN_CHAIN",
      recipient: recipient.address,
      recipientType: "DESTINATION_CHAIN",
      deadline: new Date(input.nowMs + ENTRY_REQUEST_DEADLINE_MS).toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Reading a quote
// ---------------------------------------------------------------------------

export interface EntryQuote {
  dry: boolean;
  /** Zatoshi the holder sends, exactly. */
  zatoshiIn: string;
  /** Solana ZEC base units (8 decimals) the bridge quotes. */
  zecOut: string;
  /** The least the bridge may deliver under this quote (its quote less Oilskin's slippage allowance). */
  minZecOut: string;
  /** The bridge's own estimate, seconds after the deposit confirms. Not a measured delay. */
  timeEstimateS: number;
  /** What the bridge takes on delivery, Solana ZEC base units; null when the answer did not say. */
  withdrawFee: string | null;
  /** What a refund costs, zatoshi; null when the answer did not say. */
  refundFee: string | null;
  /** The decoded mainnet t1/t3 address to send to. Null on a dry quote. Shown in full, never shortened. */
  depositAddress: string | null;
  /** When the deposit address becomes inactive (the specification: "funds may be lost" after it). Null on a dry quote. */
  depositDeadline: string | null;
  /**
   * The `deadline` this page sent (the echo must repeat it): "when the user refund begins if the swap isn't completed
   * by then" (docs/ZEC-ROUTES-PARTIAL-2026-11-22.md). Send before the earlier of it and `depositDeadline`
   * (RT-20261128-60's twin, rule 6).
   */
  requestDeadline: string;
  refundTo: string;
  recipient: string;
  correlationId: string;
  /** The page's wall clock and monotonic clock when the answer was read (RT-20261128-17, the exit's -4). */
  readAtMs: number;
  readAtMonoMs: number;
  /** The service's signature over the quote. No key to check it is published; it is kept for disputes, as the specification asks. */
  signature: string;
  quoteTimestamp: string;
  verifiedIn: string;
}

export type EntryQuoteRead =
  | { kind: "quote"; quote: EntryQuote; raw: unknown }
  | { kind: "refused"; reason: string }
  | { kind: "unreadable"; reason: string };

const UNREADABLE = "The bridge answered with something this page cannot read, so there is no quote to show you. Nothing has been sent.";
const MISMATCH = "The bridge answered for a different amount, address, allowance or deadline than the ones on this page, so the quote is not used. Nothing has been sent.";


/**
 * The bridge's refusal as one of a few fixed sentences. The bridge's own text is never shown: a page
 * that prints whatever a third party sends can be made to print instructions.
 */
function refusalSentence(message: string): string {
  const m = /^Amount is too low for bridge, try at least ([1-9][0-9]{0,15})$/.exec(message.trim());
  if (m) return `The bridge will not take less than ${formatZatoshi(m[1])} ZEC.`;
  if (/^refundTo is not valid$/i.test(message.trim())) return "The bridge refused the refund address. It must be a transparent Zcash address (t1 or t3).";
  if (/^recipient is not valid$/i.test(message.trim())) return "The bridge refused the Solana wallet address.";
  return "The bridge refused this quote and gave a reason this page does not recognise. Nothing has been sent.";
}

/** Zatoshi as a decimal ZEC string, no float on the way (8 decimals, trailing zeros trimmed). */
export function formatZatoshi(z: string): string {
  if (!/^[0-9]+$/.test(z)) return "?";
  const p = z.padStart(9, "0");
  const whole = p.slice(0, -8).replace(/^0+(?=\d)/, "");
  const frac = p.slice(-8).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

const ECHOED: readonly (keyof EntryQuoteRequest)[] = [
  "dry",
  "swapType",
  "slippageTolerance",
  "originAsset",
  "depositType",
  "destinationAsset",
  "amount",
  "refundTo",
  "refundType",
  "recipient",
  "recipientType",
];

/**
 * The keys every 1Click echo carried in the 2026-11-23 reads (`docs/research/near-intents-quotes-2026-11-23.json`).
 * A key outside it (a virtual-chain recipient, a custom message) could route the delivery elsewhere without changing
 * a field this page compares, so it is refused (RT-20261128-14, -17).
 */
export const ONECLICK_ECHO_KEYS: ReadonlySet<string> = new Set([...ECHOED, "deadline", "depositMode", "appFees", "confidentiality", "quoteWaitingTimeMs", "insured"]);

/**
 * The parts of a 1Click echo this page never sends: only absent, or at the values every 2026-11-23 read carried
 * (SIMPLE deposit, no app fees, "public", not insured, no waiting time); and no key outside `ONECLICK_ECHO_KEYS`.
 * An insured, confidential, memo-mode or fee-paying swap is not the one this page asked for.
 */
export function oneClickEchoExtrasOk(echo: Record<string, unknown>): boolean {
  for (const k of Object.keys(echo)) if (!ONECLICK_ECHO_KEYS.has(k)) return false;
  if (echo.depositMode !== undefined && echo.depositMode !== "SIMPLE") return false;
  if (echo.appFees !== undefined && !(Array.isArray(echo.appFees) && echo.appFees.length === 0)) return false;
  if (echo.confidentiality !== undefined && echo.confidentiality !== "public") return false;
  if (echo.insured !== undefined && echo.insured !== false) return false;
  if (echo.quoteWaitingTimeMs !== undefined && echo.quoteWaitingTimeMs !== 0) return false;
  return true;
}

/**
 * Is a status record's stored request and quote the one this page issued (RT-20261128-5, -17)? Every field this page
 * sends, at the value it sent (a missing field is no proof: no real status for an issued address has been read); the
 * echo's extras as `oneClickEchoExtrasOk`; the request's deadline, when the caller knows it; and the stored quote for
 * the same amount, with no memo and a floor no lower than the one the holder was shown.
 */
export function oneClickRecordIsOurs(
  req: Record<string, unknown>,
  quote: Record<string, unknown>,
  // `requestDeadline` is required of every typed caller (the fresh-eyes review of round two); a caller that still
  // omits it at run time (an untyped one) skips only that one comparison, never the rest.
  issued: { originAsset: string; destinationAsset: string; amount: string; recipient: string; refundTo: string; minOut: string; requestDeadline: string }
): boolean {
  if (
    req.dry !== false ||
    req.swapType !== "EXACT_INPUT" ||
    req.slippageTolerance !== ENTRY_SLIPPAGE_BPS ||
    req.depositType !== "ORIGIN_CHAIN" ||
    req.refundType !== "ORIGIN_CHAIN" ||
    req.recipientType !== "DESTINATION_CHAIN" ||
    req.originAsset !== issued.originAsset ||
    req.destinationAsset !== issued.destinationAsset ||
    req.amount !== issued.amount ||
    req.recipient !== issued.recipient ||
    req.refundTo !== issued.refundTo ||
    !oneClickEchoExtrasOk(req)
  ) {
    return false;
  }
  if (issued.requestDeadline !== undefined && (isoTime(req.deadline) === null || isoTime(req.deadline) !== Date.parse(issued.requestDeadline))) return false;
  if (quote.amountIn !== issued.amount || quote.depositMemo !== undefined) return false;
  if (!digits(quote.minAmountOut) || !digits(issued.minOut) || BigInt(quote.minAmountOut) < BigInt(issued.minOut)) return false;
  return true;
}

/**
 * The page's monotonic clock, where there is one (browsers and Node): it cannot be set back, so a deadline measured
 * from it holds when the device clock is changed after a quote is read (RT-20261128-4). NaN where there is none.
 */
export function oneClickMonoNowMs(): number {
  const perf = (globalThis as { performance?: { now(): number } }).performance;
  return perf && typeof perf.now === "function" ? perf.now() : NaN;
}

/**
 * The latest the bridge's clock can be now, for a quote read earlier (RT-20261128-4, both rounds): the page's wall
 * clock; the page's clock plus how far the bridge's ran ahead of it at the read; and the bridge's stamp plus the
 * monotonic time since the read, which a device clock set back after the read cannot shrink. Only finite candidates
 * count, so a missing anchor never opens anything: the page's own clock always stands.
 */
export function oneClickBridgeNowMs(q: { quoteTimestamp: string; readAtMs: number; readAtMonoMs: number }, nowMs: number, monoNowMs: number = oneClickMonoNowMs()): number {
  const stamp = Date.parse(q.quoteTimestamp);
  const skew = stamp - q.readAtMs;
  const elapsed = monoNowMs - q.readAtMonoMs;
  const candidates = [nowMs, Number.isFinite(skew) && skew > 0 ? nowMs + skew : NaN, Number.isFinite(stamp) && Number.isFinite(elapsed) && elapsed >= 0 ? stamp + elapsed : NaN];
  const finite = candidates.filter((c) => Number.isFinite(c));
  // No finite clock at all is no clock: NaN, so every deadline compared against it refuses (never -Infinity).
  return finite.length > 0 ? Math.max(...finite) : NaN;
}

/**
 * The time a transfer to an issued deposit address must be sent by: the earlier of the address's own deadline and the
 * request's refund deadline (RT-20261128-60). NaN when the quote has no deposit deadline (a dry quote) or either is
 * unreadable, so a caller comparing against it refuses.
 */
export function oneClickSendByMs(q: { depositDeadline: string | null; requestDeadline: string }): number {
  if (!q.depositDeadline) return NaN;
  const a = Date.parse(q.depositDeadline);
  const b = Date.parse(q.requestDeadline);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
  return Math.min(a, b);
}

/**
 * Read the service's answer to `sent`. `httpStatus` and `body` are what the fetch returned (the body
 * parsed as JSON, or null). `nowMs` dates the deadline checks; `monoMs` is the monotonic clock at the same moment.
 */
export function readEntryQuote(httpStatus: number, body: unknown, sent: EntryQuoteRequest, nowMs: number, monoMs: number = oneClickMonoNowMs()): EntryQuoteRead {
  if (httpStatus === 400 && isObj(body) && typeof body.message === "string") return { kind: "refused", reason: refusalSentence(body.message) };
  if (httpStatus !== 201 && httpStatus !== 200) return { kind: "unreadable", reason: `The bridge did not answer with a quote (its server returned error code ${httpStatus}). Nothing has been sent.` };
  if (!isObj(body) || !isObj(body.quote) || !isObj(body.quoteRequest)) return { kind: "unreadable", reason: UNREADABLE };
  const { quote: q, quoteRequest: echo } = body;
  const stamped = isoTime(body.timestamp);
  if (typeof body.correlationId !== "string" || body.correlationId.length === 0 || stamped === null || !isSignature(body.signature)) {
    return { kind: "unreadable", reason: UNREADABLE };
  }

  // The answer must be for THIS request: same amount, assets, addresses, allowance and deadline, and
  // no fee or deposit mode added on the way.
  for (const k of ECHOED) if (echo[k] !== sent[k]) return { kind: "unreadable", reason: MISMATCH };
  if (isoTime(echo.deadline) !== Date.parse(sent.deadline)) return { kind: "unreadable", reason: MISMATCH };
  // RT-20261128-17 (the exit's -14, rule 6): no key this page never sends, and the unsent ones at the read values.
  if (!oneClickEchoExtrasOk(echo)) return { kind: "unreadable", reason: MISMATCH };

  if (!digits(q.amountIn) || q.amountIn !== sent.amount || !digits(q.amountOut) || !digits(q.minAmountOut)) return { kind: "unreadable", reason: UNREADABLE };
  const inn = BigInt(q.amountIn);
  const out = BigInt(q.amountOut);
  const min = BigInt(q.minAmountOut);
  // Something must arrive; the floor may not sit below what the requested allowance allows.
  if (out <= 0n || min <= 0n || min > out || out > inn) return { kind: "unreadable", reason: UNREADABLE };
  if (min < (out * BigInt(10_000 - sent.slippageTolerance)) / 10_000n) return { kind: "unreadable", reason: MISMATCH };
  if (typeof q.timeEstimate !== "number" || !Number.isFinite(q.timeEstimate) || q.timeEstimate < 0) return { kind: "unreadable", reason: UNREADABLE };
  if (q.withdrawFee !== undefined && !digits(q.withdrawFee)) return { kind: "unreadable", reason: UNREADABLE };
  if (q.refundFee !== undefined && (!digits(q.refundFee) || BigInt(q.refundFee) >= inn)) return { kind: "unreadable", reason: UNREADABLE };

  let depositAddress: string | null = null;
  let depositDeadline: string | null = null;
  if (sent.dry) {
    // A dry quote issues no address. One that carries an address anyway is not the dry quote that was asked for.
    if (q.depositAddress !== undefined || q.depositMemo !== undefined) return { kind: "unreadable", reason: UNREADABLE };
  } else {
    // The address the holder sends real ZEC to. It must be a mainnet transparent address with a correct
    // checksum, exactly as decoded; anything else is refused before it is ever shown.
    const parsed = parseZcashAddress(q.depositAddress);
    if (!parsed.ok || parsed.network !== "mainnet" || (parsed.kind !== "p2pkh" && parsed.kind !== "p2sh") || parsed.address !== q.depositAddress) {
      return { kind: "unreadable", reason: "The bridge returned a deposit address that is not a valid transparent Zcash address, so it is not shown. Nothing has been sent." };
    }
    // A memo-mode deposit needs a memo this page does not handle; a Zcash deposit was SIMPLE in every read.
    if (q.depositMemo !== undefined) return { kind: "unreadable", reason: "The bridge asked for a deposit memo, which this page does not support. Nothing has been sent." };
    const dl = isoTime(q.deadline);
    if (dl === null) return { kind: "unreadable", reason: "The bridge returned no usable deposit deadline. Nothing has been sent." };
    if (dl - nowMs < ENTRY_MIN_DEPOSIT_WINDOW_MS || dl - stamped < ENTRY_MIN_DEPOSIT_WINDOW_MS) {
      return { kind: "unreadable", reason: "The bridge returned a deposit address that would stop being watched too soon for a Zcash transfer to reach it. It is not shown. Nothing has been sent." };
    }
    if (q.timeWhenInactive !== undefined) {
      const cold = isoTime(q.timeWhenInactive);
      if (cold === null || cold <= nowMs) return { kind: "unreadable", reason: UNREADABLE };
    }
    depositAddress = parsed.address;
    depositDeadline = q.deadline as string;
  }

  return {
    kind: "quote",
    raw: body,
    quote: {
      dry: sent.dry,
      zatoshiIn: q.amountIn,
      zecOut: q.amountOut,
      minZecOut: q.minAmountOut,
      timeEstimateS: q.timeEstimate,
      withdrawFee: (q.withdrawFee as string | undefined) ?? null,
      refundFee: (q.refundFee as string | undefined) ?? null,
      depositAddress,
      depositDeadline,
      requestDeadline: sent.deadline,
      refundTo: sent.refundTo,
      recipient: sent.recipient,
      correlationId: body.correlationId,
      signature: body.signature,
      quoteTimestamp: body.timestamp as string,
      readAtMs: nowMs,
      readAtMonoMs: monoMs,
      verifiedIn: NEAR_INTENTS_VERIFIED_IN,
    },
  };
}

/**
 * Whether the real quote is worse for the holder than the preview they read: less arriving, a lower
 * floor, or a dearer refund. The bridge's fee moved by a few zatoshi within half an hour on 2026-11-23,
 * so a real quote often differs; a worse one is shown and acknowledged again before its address is.
 */
export function entryQuoteWorseThan(real: EntryQuote, preview: EntryQuote): boolean {
  // Item 88 (the exit's rules): another recipient or refund address, or a refund fee where the preview had none.
  if (real.zatoshiIn !== preview.zatoshiIn || real.recipient !== preview.recipient || real.refundTo !== preview.refundTo) return true;
  if (BigInt(real.zecOut) < BigInt(preview.zecOut) || BigInt(real.minZecOut) < BigInt(preview.minZecOut)) return true;
  if (real.refundFee === null) return preview.refundFee !== null;
  return preview.refundFee === null || BigInt(real.refundFee) > BigInt(preview.refundFee);
}

// ---------------------------------------------------------------------------
// Reading a status
// ---------------------------------------------------------------------------

/** The seven states the service's specification lists. */
export const ENTRY_STATUSES = ["PENDING_DEPOSIT", "KNOWN_DEPOSIT_TX", "INCOMPLETE_DEPOSIT", "PROCESSING", "SUCCESS", "REFUNDED", "FAILED"] as const;
export type EntryStatus = (typeof ENTRY_STATUSES)[number];

/** What each state means, as the bridge's report: Oilskin reads no chain to confirm it. */
export const ENTRY_STATUS_SENTENCE: Record<EntryStatus, string> = {
  PENDING_DEPOSIT: "The bridge reports it is waiting for your ZEC to reach the deposit address.",
  KNOWN_DEPOSIT_TX: "The bridge reports it has seen your transfer on the Zcash chain and is waiting for confirmations.",
  INCOMPLETE_DEPOSIT:
    "The bridge reports less ZEC arrived than the quote was for. Its documentation says a short deposit is refunded to your refund address, less its refund fee. Oilskin has not seen a refund and does not know how long one takes.",
  PROCESSING: "The bridge reports your ZEC arrived and that it is delivering the Solana token to your wallet.",
  SUCCESS: "The bridge reports it delivered the Solana token to your wallet. Check the balance in your own wallet.",
  REFUNDED: "The bridge reports it sent your ZEC back to your refund address, less its refund fee. Check your Zcash wallet.",
  FAILED: "The bridge reports this transfer failed. Keep the quote below; the bridge asks for it to resolve a dispute.",
};

/** The states after which nothing more happens. */
export const ENTRY_TERMINAL: ReadonlySet<EntryStatus> = new Set<EntryStatus>(["SUCCESS", "REFUNDED", "FAILED"]);

export type EntryStatusRead =
  | { kind: "status"; status: EntryStatus; sentence: string; updatedAt: string; originTxHashes: string[]; destinationTxHashes: string[] }
  | { kind: "not-found"; reason: string }
  | { kind: "mismatch"; reason: string }
  | { kind: "unreadable"; reason: string };

/**
 * Read `GET /v0/status?depositAddress=…` for the transfer `issued`. A 404 is how the service says it
 * never issued the address (observed 2026-11-23). The 200 shape follows the specification only, so it
 * must name THIS deposit address, and where it echoes the request, this request.
 */
export function readEntryStatus(
  httpStatus: number,
  body: unknown,
  issued: { depositAddress: string; recipient: string; refundTo: string; zatoshiIn: string; minZecOut: string; requestDeadline: string }
): EntryStatusRead {
  if (httpStatus === 404) return { kind: "not-found", reason: "The bridge says it has no record of this deposit address. Do not send ZEC to it." };
  if (httpStatus !== 200 || !isObj(body)) return { kind: "unreadable", reason: "This page cannot check on the transfer right now. That does not change a transfer you have already sent." };
  const status = body.status;
  if (typeof status !== "string" || !(ENTRY_STATUSES as readonly string[]).includes(status) || isoTime(body.updatedAt) === null) {
    return { kind: "unreadable", reason: "The bridge's status is in a form this page cannot read. That does not change a transfer you have already sent." };
  }
  const qr = isObj(body.quoteResponse) ? body.quoteResponse : null;
  const quote = qr && isObj(qr.quote) ? qr.quote : null;
  if (!quote || quote.depositAddress !== issued.depositAddress) {
    return { kind: "mismatch", reason: "The bridge answered about a different deposit address. Do not send ZEC to this one until it answers about it." };
  }
  // Item 88 and RT-20261128-17 (the exit's rules, rule 6): the record must carry THIS request, field by field, and a
  // stored quote for the same amount with a floor no lower than the one shown; an address alone is no proof.
  const req = qr && isObj(qr.quoteRequest) ? qr.quoteRequest : null;
  const ours =
    req !== null &&
    oneClickRecordIsOurs(req, quote, {
      originAsset: ONECLICK_ASSET.zecNative,
      destinationAsset: ONECLICK_ASSET.zecSolana,
      amount: issued.zatoshiIn,
      recipient: issued.recipient,
      refundTo: issued.refundTo,
      minOut: issued.minZecOut,
      requestDeadline: issued.requestDeadline,
    });
  if (!ours) {
    return { kind: "mismatch", reason: "The bridge's record for this address does not show the swap this page asked for, or promises less than the quote you were shown. Do not send ZEC to it." };
  }
  const hashes = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((h) => (isObj(h) && typeof h.hash === "string" && /^[0-9A-Za-z]{8,128}$/.test(h.hash) ? h.hash : null)).filter((h): h is string => h !== null) : [];
  const sd = isObj(body.swapDetails) ? body.swapDetails : {};
  return {
    kind: "status",
    status: status as EntryStatus,
    sentence: ENTRY_STATUS_SENTENCE[status as EntryStatus],
    updatedAt: body.updatedAt as string,
    originTxHashes: hashes(sd.originChainTxHashes),
    destinationTxHashes: hashes(sd.destinationChainTxHashes),
  };
}
