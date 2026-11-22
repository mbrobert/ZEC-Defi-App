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
