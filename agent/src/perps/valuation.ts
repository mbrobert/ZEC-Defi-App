/**
 * Fail-closed valuation of one account's SHORT on Hyperliquid — the third chain's twin of
 * `engine/valuation.ts` (Base, G1–G4) and `solana/valuation.ts` (S1–S6); design §4–§5.
 *
 * Inputs are one `PerpsSnapshot` (every precompile read at one block, the venue's entry record, the
 * independent mark). Verdicts:
 *   NO_POSITION — no perp position and no other notional on the account: nothing to protect;
 *   NO_ZEC_POSITION — no ZEC position, but the account carries other notional: still nothing for Oilskin to protect
 *                 (RT-20261203-3). A COLD class: an account anyone can mint with a $10 non-ZEC perp must not be HOT,
 *                 escalated and written every tick. A ZEC short sharing the account with another position is P5
 *                 UNKNOWN, as before — that rule is not weakened;
 *   OK          — every rule passed; the distance and the equivalent HF are the venue's own rule in integers
 *                 (`shortDistanceBps`), the numbers `protect` will recompute;
 *   UNKNOWN     — any rule failed, every failed rule named. The ladder never runs on UNKNOWN.
 * Rules, each sufficient alone to force UNKNOWN:
 *   P0 every read the health rests on answered and decoded (a precompile that does not answer stops every rung);
 *   P1 `szDecimals` is the deployed one (`VenueParamsChanged` is what `protect` would say: the order encoding moved).
 *      A moved `maxLeverage` is NOT fatal (RT-20261203-6): the venue measures on tier 0 of the LIVE market, so this
 *      valuation does too, and the move is a caution; a `maxLeverage` with no whole-bps rate is fatal;
 *   P2 the mark agrees with the oracle within the venue's own bound (`MarkOracleDeviation`);
 *   P3 an independent mark, when required, exists, is fresh, and agrees with the precompile's;
 *   P4 the position is a short — a long is not this product (design §11) — and cross-margined;
 *   P5 the account carries ONE position: `accountMarginSummary.ntlPos` is this short's notional, to the
 *      venue's own tolerance (`OtherPositionsOpen`): another perp would share the account value and make
 *      the distance a fiction, so every rung stops rather than act on it. P5 applies to a ZEC position; a
 *      zero-sized ZEC position with other notional is NO_ZEC_POSITION (above), not an UNKNOWN.
 * One P1 check is a CAUTION, not a rule (review of RT-20261127-16): the market's margin table differing from the table
 * the tier-0 maintenance rate belongs to. The venue's `protect` recomputes the distance on that same tier-0 rate and
 * does not read the table, so a rung the keeper fires on it is one the venue accepts, and every rung only reduces the
 * short or adds margin. Withholding the ladder (the first fix made it UNKNOWN) withheld the last resort too, for an
 * action that would have gone through. So the verdict stays OK on the venue's own numbers, `cautions` names the move,
 * and the monitor tells a person (the distance may be overstated: a higher tier would liquidate sooner). With any
 * other rule failing, the caution joins the UNKNOWN's reasons.
 * A non-positive account value with a short open is NOT unknown: it is a distance of zero (HF 1.00), the
 * venue's engine is already entitled to act, and every rung fires.
 */
import { MAX_SHORT_DISTANCE_BPS, equivalentHfBps, maintenanceMarginRateBps, notionalE6, shortDistanceBps, type PerpPosition } from "@zyo/shared";
import type { PerpsEntry, PerpsSnapshot } from "./reader.js";

export interface PerpsValuationParams {
  /** Maximum age of the independent mark, seconds. */
  independentMaxAgeS: number;
  /** Precompile mark versus the independent mark, basis points. */
  oracleDeviationBps: number;
  /** false ONLY on testnet without an API; the keeper says so loudly at startup. */
  requireIndependent: boolean;
  /**
   * The oldest chain head acted on, seconds by the host clock; applied only when the caller passes `hostNowS`.
   * Without it a frozen RPC's head (every precompile read at an old block) passed P3, because the independent
   * mark's age was taken as chain time minus host time and came out negative (AUDIT-2026-11-22 fourth batch, PK-6).
   */
  maxHeadAgeS?: number;
  /**
   * The margin table the tier-0 rate (`mmrBps`) belongs to. Omitted: the table read at startup. On chain 999 the
   * keeper passes the shared facts' table (52), so a restart after Hyperliquid re-tiers ZEC keeps naming the move.
   */
  rateMarginTableId?: number;
}

export type PerpsValuation =
  | { kind: "NO_POSITION"; spotE6: bigint }
  /**
   * RT-20261203-3: no ZEC position (so nothing for Oilskin to protect), but the account carries other notional.
   * A cold class, like NO_POSITION; `otherNtlE6` is the venue's `ntlPos` that made the account worth naming.
   */
  | { kind: "NO_ZEC_POSITION"; spotE6: bigint; otherNtlE6: bigint }
  | {
      kind: "OK";
      /** The up-move that liquidates, bps, and its equivalent health factor (bps and as the ladder's number). */
      distanceBps: number;
      hfBps: number;
      hf: number;
      /** Signed size (negative), its magnitude, and the mark the distance was taken at. */
      szi: bigint;
      size: bigint;
      markRaw: bigint;
      oracleRaw: bigint;
      accountValueE6: bigint;
      ntlE6: bigint;
      /** The spot reserve on HyperCore (10^6) and what the venue says is withdrawable. */
      spotE6: bigint;
      withdrawableE6: bigint;
      /** The owner's recorded entry (D9), or null when the venue holds none — `protect` then reverts `NoEntry`. */
      entry: PerpsEntry | null;
      szDecimals: number;
      mmrBps: number;
      independent: boolean;
      position: PerpPosition;
      /** What a person must know about these numbers while the keeper acts on them (the margin table moved); empty when none. */
      cautions: string[];
    }
  | { kind: "UNKNOWN"; reasons: string[] };

/** A HyperCore spot balance (weiDecimals) as 10^6 USDC — the venue's `_spotE6`. */
export function spotToE6(totalWei: bigint, weiDecimals: number, evmDecimals: number): bigint {
  return totalWei / 10n ** BigInt(weiDecimals - evmDecimals);
}

export function evaluatePerps(s: PerpsSnapshot, p: PerpsValuationParams, hostNowS?: number): PerpsValuation {
  const reasons: string[] = [];
  const { params } = s;

  // P3a the head itself is recent: the precompiles answer at the head the RPC serves, however old it is
  if (hostNowS !== undefined && p.maxHeadAgeS !== undefined) {
    const headAge = hostNowS - Number(s.nowS);
    if (headAge > p.maxHeadAgeS) reasons.push(`P3 the chain head (block ${s.blockNumber}) is ${headAge}s old by this host's clock (max ${p.maxHeadAgeS}s): every precompile read is that old — either the RPC lags or this host's clock runs fast`);
  }

  // P0 every read answered
  for (const f of s.readFailures) {
    if (f.what.startsWith("independent")) continue; // P3 judges it
    reasons.push(`P0 ${f.what} did not answer or did not decode: ${f.reason}`);
  }
  if (!s.position || !s.summary || s.markRaw === null || s.oracleRaw === null || !s.assetInfo || !s.spot || s.withdrawableE6 === null) {
    if (reasons.length === 0) reasons.push("P0 a read is missing from the snapshot");
    return { kind: "UNKNOWN", reasons };
  }

  // No position at all: nothing to price, so the pricing rules (P1 venue parameters, P2 mark vs oracle, P3 the
  // independent mark) do not apply — they guard an action on a position. Judged after P0 and the head's age, which a
  // "no position" read depends on as much as any (a stale head may not show a short just opened). Before Next up 110's
  // review, a market-wide P2 / P3 failure made every account with no short UNKNOWN, and UNKNOWN keeps an account hot.
  if (s.position.szi === 0n) {
    // A stale head or a failed read still wins: the "zero ZEC position" itself cannot be trusted then (P3a / P0).
    if (reasons.length) return { kind: "UNKNOWN", reasons };
    const spotE6 = spotToE6(s.spot.total, params.usdcWeiDecimals, params.usdcEvmDecimals);
    // RT-20261203-3: no ZEC position at all — another perp's notional gives Oilskin nothing to protect, and it must
    // not make the account UNKNOWN (HOT, escalated and written every tick) for a position outside the product.
    if (s.summary.ntlPos !== 0n) return { kind: "NO_ZEC_POSITION", spotE6, otherNtlE6: s.summary.ntlPos };
    return { kind: "NO_POSITION", spotE6 };
  }

  // P1 venue parameters
  // szDecimals scales every order size and price; if it moved, `protect` reverts VenueParamsChanged and no rung can go out.
  if (s.assetInfo.szDecimals !== params.szDecimals) {
    reasons.push(`P1 venue parameters moved: szDecimals ${s.assetInfo.szDecimals} versus the deployed ${params.szDecimals} (protect would revert VenueParamsChanged)`);
  }
  // RT-20261203-6: a moved maxLeverage is NOT a refusal. The venue measures the distance on tier 0 of the LIVE
  // market (its `_live` reads `maxLeverage`), and refusing the risk-reducing paths would leave the short with no
  // exit and no rung (RISKS §23). So the keeper measures on the same live rate; the move is named as a caution.
  const cautions: string[] = [];
  let mmrBps = params.mmrBps;
  if (s.assetInfo.maxLeverage !== params.maxLeverage) {
    try {
      mmrBps = maintenanceMarginRateBps(s.assetInfo.maxLeverage);
      cautions.push(`P1 live maxLeverage ${s.assetInfo.maxLeverage} (deployed ${params.maxLeverage}): the maintenance rate is ${mmrBps} bps, tier 0 of the live market, not the deployed ${params.mmrBps} bps — the distance and the ladder's rungs use the live rate`);
    } catch {
      reasons.push(`P1 live maxLeverage ${s.assetInfo.maxLeverage} has no whole-basis-point maintenance rate (the deployed ${params.maxLeverage} does): the venue would revert, not act`);
    }
  }
  // P1 caution: a re-tiered market (the venue's protect neither reads the table nor refuses on it)
  const rateTable = p.rateMarginTableId ?? params.marginTableId;
  if (s.assetInfo.marginTableId !== rateTable) {
    cautions.push(`P1 caution: the market is on margin table ${s.assetInfo.marginTableId}, not ${rateTable}: the maintenance rate ${mmrBps} bps is tier 0 of table ${rateTable} and may no longer apply, so the distance may be overstated. The ladder still acts on the venue's own numbers (protect recomputes them and does not read the table)`);
  }
  if (s.assetInfo.onlyIsolated) reasons.push("P1 the venue marks this market isolated-only; the cross-margin rule does not apply");

  // P2 mark versus oracle, the venue's own bound
  const hi = s.markRaw > s.oracleRaw ? s.markRaw : s.oracleRaw;
  const lo = s.markRaw > s.oracleRaw ? s.oracleRaw : s.markRaw;
  if (lo <= 0n) reasons.push(`P2 a zero price: mark ${s.markRaw}, oracle ${s.oracleRaw}`);
  else {
    const dev = Number(((hi - lo) * 10_000n) / lo);
    if (dev > params.maxMarkOracleDeviationBps) reasons.push(`P2 mark ${s.markRaw} and oracle ${s.oracleRaw} disagree by ${dev} bps (the venue's bound is ${params.maxMarkOracleDeviationBps}; protect would revert MarkOracleDeviation)`);
  }

  // P3 independent mark
  if (p.requireIndependent) {
    if (!s.independent) reasons.push(`P3 no independent mark${s.readFailures.find((f) => f.what.startsWith("independent"))?.reason ? ` (${s.readFailures.find((f) => f.what.startsWith("independent"))!.reason})` : ""}`);
    else {
      // Host time against host time: `atS` is when this process fetched it; chain time minus host time
      // went negative under a lagging head and passed every bound.
      const age = (hostNowS ?? Number(s.nowS)) - s.independent.atS;
      if (age > p.independentMaxAgeS) reasons.push(`P3 independent mark (${s.independent.source}) is ${age}s old (max ${p.independentMaxAgeS}s)`);
      if (s.markRaw > 0n && s.independent.markRaw > 0n) {
        const a = s.markRaw > s.independent.markRaw ? s.markRaw : s.independent.markRaw;
        const b = s.markRaw > s.independent.markRaw ? s.independent.markRaw : s.markRaw;
        const dev = Number(((a - b) * 10_000n) / b);
        if (dev > p.oracleDeviationBps) reasons.push(`P3 independent mark ${s.independent.markRaw} (${s.independent.source}) disagrees with the precompile's ${s.markRaw} by ${dev} bps (max ${p.oracleDeviationBps})`);
      } else reasons.push("P3 a zero mark cannot be checked");
    }
  }

  const spotE6 = spotToE6(s.spot.total, params.usdcWeiDecimals, params.usdcEvmDecimals);

  // P4 a short, cross-margined
  if (s.position.szi > 0n) reasons.push(`P4 the position is a LONG of ${s.position.szi} — not this product (design §11); the keeper does not act on it`);
  if (s.position.isIsolated) reasons.push("P4 the position is isolated-margined; the cross-margin distance rule does not apply");
  if (reasons.length) return { kind: "UNKNOWN", reasons: [...reasons, ...cautions] };

  // P5 one position
  const ntlE6 = s.markRaw > 0n ? notionalE6(s.position.szi, s.markRaw, params.szDecimals) : 0n;
  const tol = ntlE6 / 10_000n + 1n;
  if (s.summary.ntlPos > ntlE6 + tol || s.summary.ntlPos + tol < ntlE6) {
    reasons.push(`P5 the account's total notional ${s.summary.ntlPos} is not this short's ${ntlE6}: another position shares the account value (protect would revert OtherPositionsOpen)`);
  }
  if (reasons.length) return { kind: "UNKNOWN", reasons: [...reasons, ...cautions] };

  const distanceBps = shortDistanceBps({ accountValueE6: s.summary.accountValue, szi: s.position.szi, markRaw: s.markRaw, szDecimals: params.szDecimals, mmrBps });
  const hfBps = equivalentHfBps(Math.min(distanceBps, MAX_SHORT_DISTANCE_BPS));
  return {
    kind: "OK",
    distanceBps,
    hfBps,
    hf: hfBps / 10_000,
    szi: s.position.szi,
    size: -s.position.szi,
    markRaw: s.markRaw,
    oracleRaw: s.oracleRaw,
    accountValueE6: s.summary.accountValue,
    ntlE6,
    spotE6,
    withdrawableE6: s.withdrawableE6,
    entry: s.entry,
    szDecimals: params.szDecimals,
    mmrBps,
    independent: s.independent !== null,
    position: s.position,
    cautions,
  };
}
