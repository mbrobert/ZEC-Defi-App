/**
 * Bridge-out on the browser-to-1Click route (MASTER-PLAN Next up 20; scoped by item 4). The holder sends a coin
 * they hold in their OWN wallet — Solana ZEC or Solana USDC after the Solana close, or USDC on Base after the Base
 * unwind and a sweep to the wallet — to a deposit address 1Click issues, and 1Click delivers native ZEC to a mainnet
 * transparent address (t1/t3). Pure: no URL, no network. The browser calls 1Click itself (`web/lib/exit.ts`).
 *
 * Mirrors the bridge-in (`nearIntents.ts`): the same request shape, the same echo strictness (a quote that answers
 * for a different amount, address, allowance or deadline is not a quote for this request — Door 1's RT-5), D34's
 * 100 bps and two-hour deadline. What differs is checked here: the deposit address is on the coin's own chain and
 * must never be a token, the holder's own wallet or token account, or their Oilskin account; and USDC in is not
 * comparable with ZEC out, so `out ≤ in` is only checked ZEC → ZEC.
 *
 * Every fact a real out-direction quote would settle is still open (`ZEC_EXIT_OPEN_QUESTIONS`), and Door 1's lock
 * stays shut until a facts file answers them.
 */

import { BASE_TOKENS } from "./base.js";
import { isSameAddress, isValidAddress, isZeroAddress } from "./evm.js";
import {
  ENTRY_REQUEST_DEADLINE_MS,
  ENTRY_SLIPPAGE_BPS,
  NEAR_INTENTS_VERIFIED_IN,
  ONECLICK_ASSET,
  checkSolanaRecipient,
  oneClickEchoExtrasOk,
  oneClickMonoNowMs,
  oneClickRecordIsOurs,
  oneClickSendByMs,
  type EntryQuoteRequest,
} from "./nearIntents.js";
import { atomic, base58Bytes, digits, isObj, isoTime, isSignature } from "./oneClickRead.js";
import { SOLANA_PROGRAMS, SOLANA_TOKENS } from "./solana.js";
import { checkZecExitDestination } from "./zecExit.js";

/** The three origins Door 1 offers. Ids read 2026-11-23 (`docs/research/near-intents-quotes-2026-11-23.json`, results 9, 11, 12). */
export const ONECLICK_EXIT_ORIGIN = {
  /** Solana ZEC, from the holder's Solana wallet after the Solana close. 8 decimals. */
  zecSolana: ONECLICK_ASSET.zecSolana,
  /** USDC on Solana, from the holder's Solana wallet after the Solana close. 6 decimals. */
  usdcSolana: "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near",
  /** USDC on Base, from the holder's Base wallet after the Base unwind and a sweep (1Click terms §4.1(h): the wallet sends). 6 decimals. */
  usdcBase: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
} as const;

export type ExitOrigin = keyof typeof ONECLICK_EXIT_ORIGIN;

export const EXIT_ORIGIN_COIN: Record<ExitOrigin, { label: string; decimals: number; chain: "solana" | "base" }> = {
  zecSolana: { label: "Solana ZEC", decimals: SOLANA_TOKENS.ZEC.decimals, chain: "solana" },
  usdcSolana: { label: "USDC on Solana", decimals: SOLANA_TOKENS.USDC.decimals, chain: "solana" },
  usdcBase: { label: "USDC on Base", decimals: BASE_TOKENS.USDC.decimals, chain: "base" },
};

export type ExitRequestBuild = { ok: true; body: EntryQuoteRequest } | { ok: false; reason: string };

/**
 * Build the quote request: `amount` of the origin coin from the connected `wallet` → native ZEC at `recipient`.
 * The refund goes back to the same wallet, on the origin chain — never a typed address, never the Solana program's
 * account or the `OilskinAccount` (1Click's terms need the end user's own wallet as sender). The DECODED t1/t3 is
 * what is sent, never the raw paste (ZX-3).
 */
export function buildExitQuoteRequest(input: { origin: ExitOrigin; amount: unknown; recipient: unknown; wallet: unknown; dry: boolean; nowMs: number; forbidden?: ExitDepositForbidden }): ExitRequestBuild {
  if (typeof input.origin !== "string" || !Object.hasOwn(ONECLICK_EXIT_ORIGIN, input.origin)) return { ok: false, reason: "This page does not offer that coin out." };
  const originAsset = ONECLICK_EXIT_ORIGIN[input.origin];
  if (typeof input.dry !== "boolean") return { ok: false, reason: "This page does not offer that coin out." };
  const notWallet = (a: string) => (input.forbidden?.addresses ?? []).some((f) => f === a || isSameAddress(f, a));
  const amount = atomic(input.amount);
  if (!amount) return { ok: false, reason: "Enter how much to send." };
  const dest = checkZecExitDestination(input.recipient);
  if (!dest.accepted || !dest.address) return { ok: false, reason: dest.sentence };
  let refundTo: string;
  if (EXIT_ORIGIN_COIN[input.origin].chain === "solana") {
    const w = checkSolanaRecipient(input.wallet);
    if (!w.ok || w.address === SOLANA_TOKENS.USDC.mint || SOLANA_PROGRAM_IDS.has(w.address) || notWallet(w.address)) return { ok: false, reason: "Connect the Solana wallet the coins are in." };
    refundTo = w.address;
  } else {
    if (!isValidAddress(input.wallet) || isZeroAddress(input.wallet) || isSameAddress(input.wallet, BASE_TOKENS.USDC.address) || notWallet(input.wallet)) {
      return { ok: false, reason: "Connect the Base wallet the USDC is in." };
    }
    refundTo = input.wallet as string;
  }
  if (!Number.isFinite(input.nowMs)) return { ok: false, reason: "The page has no clock to date the request by." };
  return {
    ok: true,
    body: {
      dry: input.dry,
      swapType: "EXACT_INPUT",
      slippageTolerance: ENTRY_SLIPPAGE_BPS,
      originAsset,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: ONECLICK_ASSET.zecNative,
      amount,
      refundTo,
      refundType: "ORIGIN_CHAIN",
      recipient: dest.address,
      recipientType: "DESTINATION_CHAIN",
      deadline: new Date(input.nowMs + ENTRY_REQUEST_DEADLINE_MS).toISOString(),
    },
  };
}

export interface ExitQuote {
  dry: boolean;
  origin: ExitOrigin;
  /** Base units of the origin coin the holder sends, exactly. */
  amountIn: string;
  /** Zatoshi the bridge quotes on the Zcash chain. */
  zatoshiOut: string;
  /** The least the bridge may deliver under this quote (its quote less Oilskin's allowance). */
  minZatoshiOut: string;
  timeEstimateS: number;
  /** What the bridge takes on delivery, zatoshi; null when not said. */
  withdrawFee: string | null;
  /** What a refund costs, origin base units; null when not said. */
  refundFee: string | null;
  /** The deposit address on the origin chain. Null on a dry quote. Shown in full, never shortened. */
  depositAddress: string | null;
  depositDeadline: string | null;
  /**
   * The `deadline` this page sent (and the echo repeated): 1Click's specification calls it "when the user refund
   * begins if the swap isn't completed by then" (docs/ZEC-ROUTES-PARTIAL-2026-11-22.md). A send is measured against
   * the earlier of it and `depositDeadline` (RT-20261128-60).
   */
  requestDeadline: string;
  refundTo: string;
  recipient: string;
  correlationId: string;
  signature: string;
  /** The bridge's own clock when it answered. */
  quoteTimestamp: string;
  /** The page's clock when the answer was read: with `quoteTimestamp`, how far the two clocks differ (RT-20261128-4). */
  readAtMs: number;
  /** The page's monotonic clock at the same moment, which a changed device clock cannot move (RT-20261128-4, round two). */
  readAtMonoMs: number;
  verifiedIn: string;
}

export type ExitQuoteRead = { kind: "quote"; quote: ExitQuote; raw: unknown } | { kind: "refused"; reason: string } | { kind: "unreadable"; reason: string };

const NOTHING = "Nothing has been sent.";
const UNREADABLE = `The bridge answered with something this page cannot read, so there is no quote to show you. ${NOTHING}`;
const MISMATCH = `The bridge answered for a different amount, address, allowance or deadline than the ones on this page, so the quote is not used. ${NOTHING}`;
const BAD_DEPOSIT = (coin: string) => `The bridge returned a deposit address this page will not send ${coin} to, so it is not shown. ${NOTHING}`;

const ECHOED: readonly (keyof EntryQuoteRequest)[] = ["dry", "swapType", "slippageTolerance", "originAsset", "depositType", "destinationAsset", "amount", "refundTo", "refundType", "recipient", "recipientType"];
/** Solana program ids (the all-zero key is the System Program's): never a wallet, never a deposit address. */
const SOLANA_PROGRAM_IDS: ReadonlySet<string> = new Set(Object.values(SOLANA_PROGRAMS));

function originOf(asset: string): ExitOrigin | null {
  for (const [k, v] of Object.entries(ONECLICK_EXIT_ORIGIN)) if (v === asset) return k as ExitOrigin;
  return null;
}

/** Base units as a decimal string with `decimals` places, trailing zeros trimmed; no float. */
export function formatUnitsExact(v: string, decimals: number): string {
  if (!/^[0-9]+$/.test(v)) return "?";
  const p = v.padStart(decimals + 1, "0");
  const whole = p.slice(0, -decimals).replace(/^0+(?=\d)/, "");
  const frac = p.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/** The bridge's refusal as one of a few fixed sentences; its own text is never shown. */
function refusalSentence(message: string, origin: ExitOrigin): string {
  const coin = EXIT_ORIGIN_COIN[origin];
  const m = /^Amount is too low for bridge, try at least ([1-9][0-9]{0,30})$/.exec(message.trim());
  if (m) return `The bridge will not take less than ${formatUnitsExact(m[1], coin.decimals)} ${coin.label}.`;
  if (/^refundTo is not valid$/i.test(message.trim())) return "The bridge refused the refund address, which is your connected wallet.";
  if (/^recipient is not valid$/i.test(message.trim())) return "The bridge refused the Zcash address. It must be a transparent Zcash address (t1 or t3).";
  return `The bridge refused this quote and gave a reason this page does not recognise. ${NOTHING}`;
}

/**
 * Who the deposit address may never be, besides what the reader knows itself (the tokens' own addresses, the
 * refund wallet): the holder's token accounts on Solana (associated token accounts, derived by the caller, which
 * holds the curve maths), and the holder's `OilskinAccount` on Base.
 */
export interface ExitDepositForbidden {
  /** Solana: the holder's ATAs for ZEC and USDC (and anything else of theirs). Base: their `OilskinAccount`. */
  addresses: readonly string[];
}

/**
 * Read 1Click's answer to `sent`. A dry quote carries no address. A real quote's deposit address is on the origin
 * chain: on Solana a 32-byte base58 key that is neither a mint nor the holder's wallet or token account; on Base a
 * 20-byte hex address that is not the USDC token, the holder's wallet or their account. A memo is refused (no real
 * out-direction quote has been read; one with a memo is not the shape this page sends to).
 */
export function readExitQuote(httpStatus: number, body: unknown, sent: EntryQuoteRequest, nowMs: number, forbidden: ExitDepositForbidden, monoMs: number = oneClickMonoNowMs()): ExitQuoteRead {
  const origin = originOf(sent.originAsset);
  if (!origin || sent.destinationAsset !== ONECLICK_ASSET.zecNative) return { kind: "unreadable", reason: UNREADABLE };
  const coin = EXIT_ORIGIN_COIN[origin];
  if (httpStatus === 400 && isObj(body) && typeof body.message === "string") return { kind: "refused", reason: refusalSentence(body.message, origin) };
  if (httpStatus !== 201 && httpStatus !== 200) return { kind: "unreadable", reason: `The bridge did not answer with a quote (its server returned error code ${httpStatus}). ${NOTHING}` };
  if (!isObj(body) || !isObj(body.quote) || !isObj(body.quoteRequest)) return { kind: "unreadable", reason: UNREADABLE };
  const { quote: q, quoteRequest: echo } = body;
  const stamped = isoTime(body.timestamp);
  if (typeof body.correlationId !== "string" || body.correlationId.length === 0 || stamped === null || !isSignature(body.signature)) return { kind: "unreadable", reason: UNREADABLE };

  for (const k of ECHOED) if (echo[k] !== sent[k]) return { kind: "unreadable", reason: MISMATCH };
  if (isoTime(echo.deadline) !== Date.parse(sent.deadline)) return { kind: "unreadable", reason: MISMATCH };
  // No key this page never sends, a SIMPLE deposit, no app fees, and the unsent keys at the read values (RT-20261128-14).
  if (!oneClickEchoExtrasOk(echo)) return { kind: "unreadable", reason: MISMATCH };

  if (!digits(q.amountIn) || q.amountIn !== sent.amount || !digits(q.amountOut) || !digits(q.minAmountOut)) return { kind: "unreadable", reason: UNREADABLE };
  const inn = BigInt(q.amountIn);
  const out = BigInt(q.amountOut);
  const min = BigInt(q.minAmountOut);
  if (out <= 0n || min <= 0n || min > out) return { kind: "unreadable", reason: UNREADABLE };
  // ZEC → ZEC (both 8 decimals) can never deliver more than went in; USDC (6 decimals) is not comparable with ZEC.
  if (origin === "zecSolana" && out > inn) return { kind: "unreadable", reason: UNREADABLE };
  if (min < (out * BigInt(10_000 - sent.slippageTolerance)) / 10_000n) return { kind: "unreadable", reason: MISMATCH };
  if (typeof q.timeEstimate !== "number" || !Number.isFinite(q.timeEstimate) || q.timeEstimate < 0) return { kind: "unreadable", reason: UNREADABLE };
  if (q.withdrawFee !== undefined && (!digits(q.withdrawFee) || BigInt(q.withdrawFee) > out)) return { kind: "unreadable", reason: UNREADABLE };
  // RT-20261128-6: ZEC → ZEC is the same coin at the same decimals, so what arrives is what went in less the stated
  // withdrawal fee (the 2026-11-23 read: 100,000,000 in, 32,000 fee, 99,968,000 out). A quote that states no fee, or
  // promises less than that, is not shown. How large a fee the page accepts is a founder number (Next up 87(d)).
  if (origin === "zecSolana" && (q.withdrawFee === undefined || out < inn - BigInt(q.withdrawFee))) return { kind: "unreadable", reason: UNREADABLE };
  if (q.refundFee !== undefined && (!digits(q.refundFee) || BigInt(q.refundFee) >= inn)) return { kind: "unreadable", reason: UNREADABLE };

  let depositAddress: string | null = null;
  let depositDeadline: string | null = null;
  if (sent.dry) {
    if (q.depositAddress !== undefined || q.depositMemo !== undefined) return { kind: "unreadable", reason: UNREADABLE };
  } else {
    const a = q.depositAddress;
    if (typeof a !== "string") return { kind: "unreadable", reason: BAD_DEPOSIT(coin.label) };
    if (coin.chain === "solana") {
      const bytes = a.length >= 32 && a.length <= 44 ? base58Bytes(a) : null;
      const own = [SOLANA_TOKENS.ZEC.mint, SOLANA_TOKENS.USDC.mint, sent.refundTo, ...forbidden.addresses];
      if (!bytes || bytes.length !== 32 || own.includes(a) || SOLANA_PROGRAM_IDS.has(a)) return { kind: "unreadable", reason: BAD_DEPOSIT(coin.label) };
    } else {
      const own = [BASE_TOKENS.USDC.address, sent.refundTo, ...forbidden.addresses];
      if (!isValidAddress(a) || isZeroAddress(a) || own.some((o) => isSameAddress(o, a))) return { kind: "unreadable", reason: BAD_DEPOSIT(coin.label) };
    }
    if (q.depositMemo !== undefined) return { kind: "unreadable", reason: `The bridge asked for a deposit memo, which this page does not support. ${NOTHING}` };
    const dl = isoTime(q.deadline);
    if (dl === null) return { kind: "unreadable", reason: `The bridge returned no usable deposit deadline. ${NOTHING}` };
    // RT-20261129-7: the least window plus the bridge's own time estimate, as at the click (`exitSendWindowMs`).
    const window = exitSendWindowMs({ timeEstimateS: q.timeEstimate as number });
    if (!(dl - nowMs >= window) || !(dl - stamped >= window)) {
      return { kind: "unreadable", reason: `The bridge returned a deposit address that would stop being watched too soon for a transfer to reach it. It is not shown. ${NOTHING}` };
    }
    if (q.timeWhenInactive !== undefined) {
      // The address goes cold no sooner than the least deposit window, as its deadline must.
      const cold = isoTime(q.timeWhenInactive);
      if (cold === null || cold - nowMs < EXIT_MIN_DEPOSIT_WINDOW_MS) return { kind: "unreadable", reason: UNREADABLE };
    }
    depositAddress = a;
    depositDeadline = q.deadline as string;
  }

  return {
    kind: "quote",
    raw: body,
    quote: {
      dry: sent.dry,
      origin,
      amountIn: q.amountIn,
      zatoshiOut: q.amountOut,
      minZatoshiOut: q.minAmountOut,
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
 * D39 (founder, 2026-11-29, Next up 87(d)): a Solana ZEC → ZEC withdrawal fee above 1 % of the amount sent is allowed
 * only when the holder accepts it in so many words — "a user should have the ability to withdraw regardless of the
 * fee size, as long as they are willing to pay". The reader's outer limit stays (a fee above what arrives is no quote).
 */
export const EXIT_ZEC_FEE_ACCEPT_BPS = 100;

/**
 * The least time a bridge-out deposit address must have left, when the quote is read and again at the click (D39,
 * founder 2026-11-29: "30min seems like alot, lets do 10min"). The bridge-out only: a send from Solana or Base lands in
 * seconds, while the bridge-in keeps `ENTRY_MIN_DEPOSIT_WINDOW_MS` (30 min) for a Zcash transfer to confirm.
 */
export const EXIT_MIN_DEPOSIT_WINDOW_MS = 10 * 60 * 1000;

/**
 * RT-20261129-7: how much time must be left before the earlier of the deposit and refund deadlines for a send to be
 * offered — the least window (`EXIT_MIN_DEPOSIT_WINDOW_MS`) plus the bridge's own time estimate for the swap
 * (`timeEstimateS`; 100 to 152 s in the 2026-11-29 reads). NaN when the estimate is not a finite, non-negative number.
 */
export function exitSendWindowMs(q: { timeEstimateS: number }): number {
  return typeof q.timeEstimateS === "number" && Number.isFinite(q.timeEstimateS) && q.timeEstimateS >= 0 ? EXIT_MIN_DEPOSIT_WINDOW_MS + q.timeEstimateS * 1000 : NaN;
}

/**
 * The latest moment the holder's wallet may approve the transfer (RT-20261129-7): the send-by time
 * (`oneClickSendByMs`) less `exitSendWindowMs`. Send is not offered after it, and the page names it beside the
 * button, because a wallet prompt has no time limit and a plain token transfer has no deadline of its own.
 */
export function exitApproveByMs(q: { depositDeadline: string | null; requestDeadline: string; timeEstimateS: number }): number {
  return oneClickSendByMs(q) - exitSendWindowMs(q);
}

/**
 * D39 (Next up 87(a)): a USDC → ZEC quote may be at most this much worse than Kamino's Scope ZEC price, before the
 * bridge's stated withdraw fee. Set from 60 honest quotes on 2026-11-29 (0.35 % to 0.81 % worse,
 * docs/ZEC-ROUTES-PARTIAL-2026-11-22.md §7): the tightest band they allow; 0.1 % would have refused all of them.
 */
export const EXIT_PRICE_BAND_BPS = 100;
/** The oldest Scope ZEC price the check accepts: the ZEC reserve's own `maxAgePriceSeconds` (VERIFIED-SOLANA-FACTS). */
export const EXIT_PRICE_MAX_AGE_S = 180;

/**
 * How much worse than `zecUsd` a USDC → ZEC quote prices ZEC, in basis points (positive = the holder pays more per ZEC):
 * USDC in ÷ (ZEC out + the stated withdraw fee) ÷ `zecUsd` − 1. USDC counted at $1. Null for a Solana ZEC exit (same
 * coin both sides, no price needed) or an input that cannot be measured.
 */
export function exitQuotePriceGapBps(q: { origin: string; amountIn: string; zatoshiOut: string; withdrawFee: string | null }, zecUsd: number): number | null {
  if ((q.origin !== "usdcSolana" && q.origin !== "usdcBase") || !(Number.isFinite(zecUsd) && zecUsd > 0)) return null;
  if (!digits(q.amountIn) || !digits(q.zatoshiOut) || (q.withdrawFee !== null && !digits(q.withdrawFee))) return null;
  const usdIn = Number(q.amountIn) / 1e6;
  const zec = (Number(q.zatoshiOut) + Number(q.withdrawFee ?? "0")) / 1e8;
  if (!(zec > 0)) return null;
  return (usdIn / zec / zecUsd - 1) * 10_000;
}

/**
 * How much less ZEC a USDC → ZEC quote DELIVERS than `zecUsd` would buy, in basis points: USDC in ÷ ZEC out (the
 * stated withdraw fee NOT added back) ÷ `zecUsd` − 1. `exitQuotePriceGapBps` measures the bridge's price before its
 * fee; this measures what arrives, so a spread just inside the band and a fee just under the 1 % line cannot add up
 * to about 2 % with nobody asked (RT-20261129-5). USDC counted at $1. Null for a Solana ZEC exit or an unmeasurable input.
 */
export function exitQuoteDeliveredGapBps(q: { origin: string; amountIn: string; zatoshiOut: string }, zecUsd: number): number | null {
  if ((q.origin !== "usdcSolana" && q.origin !== "usdcBase") || !(Number.isFinite(zecUsd) && zecUsd > 0)) return null;
  if (!digits(q.amountIn) || !digits(q.zatoshiOut)) return null;
  const zec = Number(q.zatoshiOut) / 1e8;
  if (!(zec > 0)) return null;
  return (Number(q.amountIn) / 1e6 / zec / zecUsd - 1) * 10_000;
}

/**
 * A quote's withdraw fee above `EXIT_ZEC_FEE_ACCEPT_BPS` (D39), or null at or under it. A Solana ZEC → ZEC fee is
 * measured against what is sent (both zatoshi). A USDC → ZEC fee (in ZEC) is measured against the ZEC the USDC buys
 * (`zatoshiOut + fee`): 87(a)'s price check measures before the stated fee, so without this line a quote could hide a
 * lowball in an inflated fee (fresh-eyes review of 87(a)). `percentText` is rounded UP to one decimal place, so the
 * page never shows the fee as smaller than it is; `of` says what it is a share of.
 */
export function exitFeeAboveLine(q: { origin: string; amountIn: string; zatoshiOut: string; withdrawFee: string | null }): { feeZatoshi: string; percentText: string; of: string } | null {
  if (q.withdrawFee === null || !digits(q.withdrawFee)) return null;
  const fee = BigInt(q.withdrawFee);
  let base: bigint;
  let of: string;
  if (q.origin === "zecSolana") {
    if (!digits(q.amountIn)) return null;
    base = BigInt(q.amountIn);
    of = "of what you send";
  } else if (q.origin === "usdcSolana" || q.origin === "usdcBase") {
    if (!digits(q.zatoshiOut)) return null;
    base = BigInt(q.zatoshiOut) + fee;
    of = "of the ZEC your USDC buys";
  } else return null;
  if (base === 0n || fee * 10_000n <= base * BigInt(EXIT_ZEC_FEE_ACCEPT_BPS)) return null;
  const tenths = (fee * 1_000n + base - 1n) / base;
  return { feeZatoshi: q.withdrawFee, percentText: `${tenths / 10n}.${tenths % 10n}`, of };
}

/** Whether the real quote is worse for the holder than the preview: less ZEC arriving, a lower floor, or a dearer refund. */
export function exitQuoteWorseThan(real: ExitQuote, preview: ExitQuote): boolean {
  if (real.amountIn !== preview.amountIn || real.origin !== preview.origin || real.recipient !== preview.recipient || real.refundTo !== preview.refundTo) return true;
  if (BigInt(real.zatoshiOut) < BigInt(preview.zatoshiOut) || BigInt(real.minZatoshiOut) < BigInt(preview.minZatoshiOut)) return true;
  if (real.refundFee === null) return preview.refundFee !== null;
  return preview.refundFee === null || BigInt(real.refundFee) > BigInt(preview.refundFee);
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export const EXIT_STATUSES = ["PENDING_DEPOSIT", "KNOWN_DEPOSIT_TX", "INCOMPLETE_DEPOSIT", "PROCESSING", "SUCCESS", "REFUNDED", "FAILED"] as const;
export type ExitStatus = (typeof EXIT_STATUSES)[number];

export function exitStatusSentence(status: ExitStatus, origin: ExitOrigin): string {
  const coin = EXIT_ORIGIN_COIN[origin].label;
  switch (status) {
    case "PENDING_DEPOSIT":
      return `The bridge reports it is waiting for your ${coin} to reach the deposit address.`;
    case "KNOWN_DEPOSIT_TX":
      return `The bridge reports it has seen your ${coin} transfer and is waiting for confirmations.`;
    case "INCOMPLETE_DEPOSIT":
      return `The bridge reports less ${coin} arrived than the quote was for. Its documentation says a short deposit is refunded to your wallet, less its refund fee. Oilskin has not seen a refund and does not know how long one takes.`;
    case "PROCESSING":
      return `The bridge reports your ${coin} arrived and that it is delivering ZEC to your Zcash address.`;
    case "SUCCESS":
      return "The bridge reports it delivered ZEC to your Zcash address. Check the balance in your own Zcash wallet.";
    case "REFUNDED":
      return `The bridge reports it sent your ${coin} back to your wallet, less its refund fee. Check your wallet.`;
    case "FAILED":
      return "The bridge reports this transfer failed. Keep the quote below; the bridge asks for it to resolve a dispute.";
  }
}

export const EXIT_TERMINAL: ReadonlySet<ExitStatus> = new Set<ExitStatus>(["SUCCESS", "REFUNDED", "FAILED"]);

export type ExitStatusRead =
  | { kind: "status"; status: ExitStatus; sentence: string; updatedAt: string; originTxHashes: string[]; destinationTxHashes: string[] }
  | { kind: "not-found"; reason: string }
  | { kind: "mismatch"; reason: string }
  | { kind: "unreadable"; reason: string };

/**
 * Read `GET /v0/status?depositAddress=…` for the issued exit. A 404 means the service never issued the address:
 * do not send. A 200 must name THIS deposit address and, where it echoes the request, this request.
 */
export function readExitStatus(
  httpStatus: number,
  body: unknown,
  issued: { origin: ExitOrigin; depositAddress: string; recipient: string; refundTo: string; amountIn: string; minZatoshiOut: string; requestDeadline: string }
): ExitStatusRead {
  const coin = EXIT_ORIGIN_COIN[issued.origin].label;
  if (httpStatus === 404) return { kind: "not-found", reason: `The bridge says it has no record of this deposit address. Do not send ${coin} to it.` };
  if (httpStatus !== 200 || !isObj(body)) return { kind: "unreadable", reason: "This page cannot check on the transfer right now. That does not change a transfer you have already sent." };
  const status = body.status;
  if (typeof status !== "string" || !(EXIT_STATUSES as readonly string[]).includes(status) || isoTime(body.updatedAt) === null) {
    return { kind: "unreadable", reason: "The bridge's status is in a form this page cannot read. That does not change a transfer you have already sent." };
  }
  const qr = isObj(body.quoteResponse) ? body.quoteResponse : null;
  const quote = qr && isObj(qr.quote) ? qr.quote : null;
  if (!quote || quote.depositAddress !== issued.depositAddress) {
    return { kind: "mismatch", reason: `The bridge answered about a different deposit address. Do not send ${coin} to this one until it answers about it.` };
  }
  // The record must be for THIS exit, field by field: an answer that names the address but not the request is not
  // proof. Every field this page sends at its value, no key or extra it never sends, the request's own deadline, and a
  // stored quote for the same amount with no memo and a floor no lower than the one shown (RT-20261128-5, round two).
  // A missing field is a mismatch: no real out-direction status has been read (ZEC_EXIT_OPEN_QUESTIONS).
  const req = qr && isObj(qr.quoteRequest) ? qr.quoteRequest : null;
  const ours =
    req !== null &&
    oneClickRecordIsOurs(req, quote, {
      originAsset: ONECLICK_EXIT_ORIGIN[issued.origin],
      destinationAsset: ONECLICK_ASSET.zecNative,
      amount: issued.amountIn,
      recipient: issued.recipient,
      refundTo: issued.refundTo,
      minOut: issued.minZatoshiOut,
      requestDeadline: issued.requestDeadline,
    });
  if (!ours) {
    return { kind: "mismatch", reason: `The bridge's record for this address does not show the swap this page asked for, or promises less ZEC than the quote you were shown. Do not send ${coin} to it.` };
  }
  const hashes = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((h) => (isObj(h) && typeof h.hash === "string" && /^[0-9A-Za-z]{8,128}$/.test(h.hash) ? h.hash : null)).filter((h): h is string => h !== null) : [];
  const sd = isObj(body.swapDetails) ? body.swapDetails : {};
  return {
    kind: "status",
    status: status as ExitStatus,
    sentence: exitStatusSentence(status as ExitStatus, issued.origin),
    updatedAt: body.updatedAt as string,
    originTxHashes: hashes(sd.originChainTxHashes),
    destinationTxHashes: hashes(sd.destinationChainTxHashes),
  };
}

