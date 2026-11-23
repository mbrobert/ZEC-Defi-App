/**
 * Whether a page may lead to a signature on the numbers it holds. In a live (wallet-connected) session the
 * amounts are sized from the view, so the view must have come from the live service and be fresh: the offline
 * snapshot (which the hook falls back to when the service is down) carries an old price and would size a loan
 * whose real health factor lands far from the one shown. Demo sessions sign nothing, so they are never blocked.
 */
import type { SolanaBorrowView } from "./yield";

export const SOLANA_STALE_VIEW_WORDS = "The live rates could not be read, so this page will not size a loan from an old snapshot. Try again shortly.";
export const BASE_STALE_MARKET_WORDS = "The live market read failed, so this page will not size a loan from an old snapshot. Try again shortly.";

/**
 * The oldest a live view's own `sampledAt` may be when a signature is offered. It mirrors the yield service's own
 * `staleAfterMs` default of 600,000 ms (services/yield/src/config.ts:127), the age past which the service itself
 * stops deriving numbers from a Kamino read. Design choice to confirm: a tighter bound is possible, since the
 * hook refetches every 60 s.
 */
export const MAX_VIEW_AGE_MS = 600_000;
/** How far ahead of `now` a view's timestamp may be (clock difference between the service and this browser). */
export const MAX_VIEW_FUTURE_SKEW_MS = 60_000;

/**
 * `now` is passed in (milliseconds since the epoch) so the check is a pure function. In a live session the view
 * must come from the live service, must not be flagged stale by it, and its own `sampledAt` must parse and sit
 * between `now - MAX_VIEW_AGE_MS` and `now + MAX_VIEW_FUTURE_SKEW_MS`: the service's flag alone is not trusted.
 */
export function canSignWithView(view: Pick<SolanaBorrowView, "source" | "stale" | "sampledAt">, sessionMode: "demo" | "live", now: number): boolean {
  if (sessionMode !== "live") return true;
  if (view.source !== "live" || view.stale) return false;
  if (typeof view.sampledAt !== "string" || view.sampledAt.trim() === "") return false;
  const t = Date.parse(view.sampledAt);
  if (!Number.isFinite(t) || !Number.isFinite(now)) return false;
  return t >= now - MAX_VIEW_AGE_MS && t <= now + MAX_VIEW_FUTURE_SKEW_MS;
}

/** The same rule for the Base market read (`"live"` against the bundled snapshot). */
export function canSignWithMarketSource(source: "live" | "snapshot", sessionMode: "demo" | "live"): boolean {
  return sessionMode !== "live" || source === "live";
}

export const SOLANA_PRICE_MISMATCH_WORDS = "The ZEC price from the rates service and the price read from the chain do not agree, so this page will not size a loan from either. Try again shortly.";

/**
 * How far the yield service's ZEC price may sit from Scope's own entry, read through the wallet's RPC, before a
 * signature is refused: 500 basis points. The two are the same oracle read at slightly different moments, so in a
 * quiet market they agree to a fraction of this; the bound is loose enough for a fast move inside the ten-minute
 * view age and tight enough that a lied-about price cannot move the health factor shown by more than about one
 * part in twenty. A design choice (2026-11-22), not a chain fact.
 */
export const MAX_PRICE_DISAGREEMENT_BPS = 500;

/**
 * In a live session the loan is sized from the service's ZEC price. This is the second opinion: null when the
 * chain's price is readable, fresh and within the bound of the service's; otherwise the reason signing is off.
 * Demo sessions sign nothing and are never blocked. Pure: the chain read and the time are passed in.
 */
export function priceCrossCheckProblem(i: {
  sessionMode: "demo" | "live";
  servicePriceUsd: number | null;
  chain: { priceUsd: number; unixTimestamp: number } | null;
  now: number;
}): string | null {
  if (i.sessionMode !== "live") return null;
  const s = i.servicePriceUsd;
  if (s === null || !Number.isFinite(s) || !(s > 0)) return SOLANA_STALE_VIEW_WORDS;
  if (!i.chain || !Number.isFinite(i.chain.priceUsd) || !(i.chain.priceUsd > 0)) return SOLANA_PRICE_MISMATCH_WORDS;
  const t = i.chain.unixTimestamp * 1000;
  if (!Number.isFinite(t) || !Number.isFinite(i.now) || t < i.now - MAX_VIEW_AGE_MS || t > i.now + MAX_VIEW_FUTURE_SKEW_MS) return SOLANA_PRICE_MISMATCH_WORDS;
  const gapBps = (Math.abs(s - i.chain.priceUsd) / i.chain.priceUsd) * 10_000;
  return gapBps > MAX_PRICE_DISAGREEMENT_BPS ? SOLANA_PRICE_MISMATCH_WORDS : null;
}
