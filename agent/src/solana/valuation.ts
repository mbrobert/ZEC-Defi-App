/**
 * Fail-closed valuation of one Oilskin account on Solana — the twin of `engine/valuation.ts` (G1–G4) and
 * `docs/SOLANA-ARCHITECTURE.md` §4.
 *
 * Inputs come from ONE simulated transaction (refresh both reserves, refresh the obligation) whose returned
 * account states are Kamino's own refreshed view at the RPC's slot — the same view `keeper_protect` will
 * judge on — plus the Scope entries the reserves read and an independent price. Verdicts:
 *   NO_DEBT  — no obligation, no debt, or debt at or below the shared dust threshold;
 *   OK(hf)   — every rule passed; `hf` is Kamino's own ratio in Kamino's own units;
 *   UNKNOWN  — any rule failed, with every failed rule named. The ladder never runs on UNKNOWN.
 * Rules, each sufficient alone to force UNKNOWN:
 *   S1 the obligation is refreshed at the simulation slot and not stale;
 *   S2 the ZEC reserve is refreshed at that slot and its price status, and the obligation's (the AND of both reserves'
 *      — Next up 133), carry the checks klend's own liquidation needs (loaded, age, usage allowed — Next up 37);
 *      `saleAllowed` reports whether all six are set on both (a sale needs them); each reserve's `status` is one klend
 *      knows — Active, Obsolete or Hidden (RT-20261126-38: none of them stops a repay or klend's liquidation, so none
 *      stops the keeper; an Obsolete USDC reserve beside an Active ZEC one stops the sale's withdraw, `saleRefusal`);
 *   S3 the Scope ZEC price is positive and no older than the reserve's max age (klend's own bound);
 *   S4 an independent price, when required, exists, is fresh, and agrees with Scope within the deviation;
 *   S5 the HF recomputed from collateral × price × LT / (debt × the USDC reserve's borrow factor) agrees with Kamino's
 *      within the tolerance (klend weights debt by its reserve's borrow factor — RT-20261126-37);
 *   S6 the numbers are sane (finite, positive collateral value when there is debt).
 */
import { LOAN_DUST_UNITS } from "@zyo/shared";
import { PRICE_STATUS_ALL_CHECKS, PRICE_STATUS_LIQUIDATION_CHECKS, SF_ONE, ctokensToLiquidity, withdrawalCapRoom, type ObligationView, type ReserveView, type ScopeEntry } from "./layouts.js";

export interface IndependentPrice {
  priceUsd: number;
  atS: number;
  source: string;
}

export interface SolanaSnapshot {
  /** Slot the simulation ran at (the refreshed accounts carry it). */
  slot: bigint;
  /** Chain time at that slot. */
  nowS: bigint;
  /** null when klend has closed the obligation (an emptied one) or it was never created. */
  obligation: ObligationView | null;
  zecReserve: ReserveView;
  usdcReserve: ReserveView;
  scopeZec: ScopeEntry;
  scopeUsdc: ScopeEntry;
  independent: IndependentPrice | null;
  /** The Account's own token balances (base units). */
  accountUsdc: bigint;
  accountZec: bigint;
}

export interface SolanaValuationParams {
  /** Maximum age of the Scope ZEC price, seconds. The reserve's own `maxAgePriceSeconds` (180) is the ceiling. */
  priceMaxAgeS: number;
  /** Maximum age of the independent price, seconds. */
  independentMaxAgeS: number;
  /** Scope vs independent, basis points. */
  oracleDeviationBps: number;
  /** Recomputed vs Kamino HF, basis points. */
  hfToleranceBps: number;
  /** false ONLY on localnet, where no independent source exists; the keeper says so loudly at startup. */
  requireIndependent: boolean;
}

export type SolanaValuation =
  | { kind: "NO_DEBT" }
  | {
      kind: "OK";
      hf: number;
      debtUsdc: bigint;
      collateralZec: bigint;
      collateralCtokens: bigint;
      zecUsd: number;
      liquidationThresholdBps: number;
      /** The obligation's current LTV (debt / collateral value), bps. */
      loanToValueBps: number;
      /** Kamino's LTV cap on the ZEC reserve, bps — the bound a withdraw must leave the obligation under. */
      ltvCapBps: number;
      /**
       * RT-20261126-37: the USDC reserve's borrow factor as a multiplier (`borrowFactorPct` ÷ 100; 1 = 100 %). klend's HF
       * and LTV divide by the debt × this, and a repay of R lowers that by R × this, so every repay and sale size uses it.
       * Optional so fixtures that predate it still type (absent = 1).
       */
      debtBorrowFactor?: number;
      idleUsdc: bigint;
      idleZec: bigint;
      independent: boolean;
      /**
       * Every klend price check is set on the ZEC reserve AND on the refreshed obligation (the AND of the ZEC and USDC
       * reserves' — Next up 133), so a sale may be planned — the program refuses a sale otherwise. False when only TWAP
       * or heuristic bits are clear on either: a plain repay only (Next up 37).
       */
      saleAllowed: boolean;
      /**
       * Every klend price check is set on the ZEC reserve alone (item 37's rule). Gates the Base burn: a delivered
       * crossing ends in a plain repay, which needs no USDC TWAP check (review of Next up 133, M).
       */
      zecChecksWhole: boolean;
      /**
       * RT-20261127-3: ZEC (base units) Kamino's per-interval deposit-withdrawal cap still lets out of the ZEC reserve
       * now — a sale withdraws against it, klend's liquidation does not. null = no cap (or not read). Optional so
       * fixtures that predate it still type.
       */
      zecWithdrawRoom?: bigint | null;
      /**
       * RT-20261126-38: why klend would refuse the sale's ZEC withdraw whatever its size, or absent. Today one case: the
       * USDC reserve is Obsolete and the ZEC reserve Active — klend's `withdraw_obligation_collateral` refuses
       * `ObligationInObsoleteReserve` (VERIFIED-SOLANA-FACTS Addendum 14). A repay is unaffected.
       */
      saleRefusal?: string;
      /**
       * RT-20261126-39: Kamino states under which klend may liquidate this obligation at ANY health factor — an individual
       * auto-deleverage mark, the USDC debt's maturity reached or near, a reserve whose limit is crossed with
       * auto-deleverage on. The ladder still runs on HF; these are told to a person (the monitor), never silent.
       */
      deleveraging?: { key: string; text: string }[];
    }
  | { kind: "UNKNOWN"; reasons: string[] };

/**
 * A sale needs all six klend price checks on the ZEC reserve (item 37) AND on the refreshed obligation, which carries
 * the AND of the ZEC and USDC reserves' statuses (Next up 133) — the program's `protect_prices_ok` for `sell_zec > 0`.
 */
export function pricesAllowSale(zecReserveStatus: number, obligationStatus: number): boolean {
  return (zecReserveStatus & PRICE_STATUS_ALL_CHECKS) === PRICE_STATUS_ALL_CHECKS && (obligationStatus & PRICE_STATUS_ALL_CHECKS) === PRICE_STATUS_ALL_CHECKS;
}

/** How long before the USDC debt's maturity a person is told (7 days) — a design choice, not a chain fact. */
export const DEBT_MATURITY_WARN_S = 7n * 86_400n;

/**
 * RT-20261126-39: klend's liquidation paths that do not need HF < 1 (`get_liquidation_params`, read at klend c3258aa,
 * VERIFIED-SOLANA-FACTS Addendum 16), as far as the snapshot shows them. The LendingMarket's own `autodeleverageEnabled`
 * gate is not read, so each is said as what Kamino MAY do.
 */
export function deleveragingReasons(s: SolanaSnapshot): { key: string; text: string }[] {
  const out: { key: string; text: string }[] = [];
  const ob = s.obligation;
  if (ob?.deleverageMarkedAtS && ob.deleverageMarkedAtS > 0n) {
    out.push({ key: `marked:${ob.deleverageMarkedAtS}`, text: `Kamino marked this position for auto-deleveraging at ${ob.deleverageMarkedAtS} (unix), target LTV ${ob.deleverageTargetLtvPct ?? "?"} %: once the market's margin-call period passes it may be liquidated down to that LTV whatever its health factor — repaying to under that LTV avoids it` });
  }
  const mat = s.usdcReserve.debtMaturityTimestamp ?? 0n;
  if (mat > 0n) {
    if (s.nowS >= mat) out.push({ key: `matured:${mat}`, text: `the USDC debt reached its maturity at ${mat} (unix): Kamino may liquidate it whatever the health factor — repay or close` });
    else if (mat - s.nowS <= DEBT_MATURITY_WARN_S) out.push({ key: `maturing:${mat}`, text: `the USDC debt matures at ${mat} (unix), in ${(Number(mat - s.nowS) / 3600).toFixed(1)} h: after that Kamino may liquidate it whatever the health factor — repay or close before then` });
  }
  // Triage of RT-20261126-39: klend `check_borrow_reserve_debt_term_reached` — a borrow is liquidatable at any HF from
  // `last_borrowed_at_timestamp + debtTermSeconds` (klend `get_debt_term_end_timestamp`; an untracked 0 is ignored by klend).
  const term = s.usdcReserve.debtTermSeconds ?? 0n;
  const lastBorrowed = ob?.usdcLastBorrowedAtS ?? 0n;
  if (term > 0n && lastBorrowed > 0n && (ob?.usdcBorrowedAmountSf ?? 0n) > 0n) {
    const end = lastBorrowed + term;
    if (s.nowS >= end) out.push({ key: `term:${end}`, text: `the USDC borrow's debt term ended at ${end} (unix; borrowed at ${lastBorrowed} with a ${term} s term): Kamino may liquidate it whatever the health factor — repay or close` });
    else if (end - s.nowS <= DEBT_MATURITY_WARN_S) out.push({ key: `term-ending:${end}`, text: `the USDC borrow's debt term ends at ${end} (unix), in ${(Number(end - s.nowS) / 3600).toFixed(1)} h: after that Kamino may liquidate it whatever the health factor — repay or close before then` });
  }
  for (const [r, name, crossed] of [[s.zecReserve, "ZEC deposit", s.zecReserve.depositLimitCrossedAtS], [s.usdcReserve, "USDC borrow", s.usdcReserve.borrowLimitCrossedAtS]] as const) {
    if ((r.autodeleverageEnabled ?? 0) !== 0 && crossed && crossed > 0n) out.push({ key: `limit:${name}:${crossed}`, text: `the ${name} limit was crossed at ${crossed} (unix) with auto-deleveraging on for that reserve: after its margin-call period Kamino may deleverage positions whatever their health factor` });
  }
  return out;
}

/** klend's `ReserveStatus` (state/reserve.rs, read at klend c3258aa): 0 Active, 1 Obsolete, 2 Hidden. */
export const RESERVE_STATUS = { active: 0, obsolete: 1, hidden: 2 } as const;
const KNOWN_RESERVE_STATUS = new Set<number>(Object.values(RESERVE_STATUS));

export function evaluateSolana(s: SolanaSnapshot, p: SolanaValuationParams): SolanaValuation {
  const reasons: string[] = [];
  if (!s.obligation) return { kind: "NO_DEBT" };
  const ob = s.obligation;

  // S1 obligation freshness
  if (ob.slot !== s.slot) reasons.push(`S1 obligation refreshed at slot ${ob.slot}, simulation slot ${s.slot}`);
  if (ob.stale) reasons.push("S1 obligation marked stale after refresh");

  // S2 ZEC reserve freshness + price status
  if (s.zecReserve.slot !== s.slot) reasons.push(`S2 ZEC reserve refreshed at slot ${s.zecReserve.slot}, simulation slot ${s.slot}`);
  // RT-20261126-21 (Next up 37): the price klend itself would liquidate on (loaded, fresh, usable) values the account; a
  // TWAP that lags spot in a fast fall clears only the TWAP bits, and then the keeper may still repay, not sell.
  if ((s.zecReserve.priceStatus & PRICE_STATUS_LIQUIDATION_CHECKS) !== PRICE_STATUS_LIQUIDATION_CHECKS) reasons.push(`S2 ZEC reserve price status ${s.zecReserve.priceStatus} lacks a check klend's own liquidation needs (need ${PRICE_STATUS_LIQUIDATION_CHECKS})`);
  // Next up 133: the refreshed obligation carries the AND of both reserves' statuses (klend), and the program now asks it
  // for the same bits — a USDC price klend's own liquidation would not use is unvaluable here too.
  if ((s.obligation.priceStatus & PRICE_STATUS_LIQUIDATION_CHECKS) !== PRICE_STATUS_LIQUIDATION_CHECKS) reasons.push(`S2 obligation price status ${s.obligation.priceStatus} lacks a check klend's own liquidation needs (need ${PRICE_STATUS_LIQUIDATION_CHECKS}) — the USDC reserve's price, which the obligation carries`);
  // RT-20261126-38: klend's ReserveStatus is Active (0), Obsolete (1) or Hidden (2). Hidden is a listing flag no
  // instruction reads; Obsolete stops borrows, deposits and rollovers — not a repay, a refresh or klend's liquidation
  // (VERIFIED-SOLANA-FACTS Addendum 14). Neither stops the keeper's repay, so neither makes the account unvaluable; the
  // monitor tells a person once per change. A byte klend has no status for is still refused.
  if (!KNOWN_RESERVE_STATUS.has(s.zecReserve.status)) reasons.push(`S2 ZEC reserve status ${s.zecReserve.status} is not one klend defines (0 Active, 1 Obsolete, 2 Hidden)`);
  if (!KNOWN_RESERVE_STATUS.has(s.usdcReserve.status)) reasons.push(`S2 USDC reserve status ${s.usdcReserve.status} is not one klend defines (0 Active, 1 Obsolete, 2 Hidden)`);

  // S3 Scope price
  const maxAge = BigInt(Math.min(p.priceMaxAgeS, Number(s.zecReserve.maxAgePriceSeconds)));
  const scopeAge = s.nowS - s.scopeZec.unixTimestamp;
  if (!(s.scopeZec.priceUsd > 0)) reasons.push("S3 Scope ZEC price is zero");
  if (scopeAge > maxAge) reasons.push(`S3 Scope ZEC price is ${scopeAge}s old (max ${maxAge}s)`);
  if (scopeAge < -300n) reasons.push(`S3 Scope ZEC price is ${-scopeAge}s in the future`);
  if (!(s.scopeUsdc.priceUsd > 0.9 && s.scopeUsdc.priceUsd < 1.1)) reasons.push(`S3 Scope USDC price ${s.scopeUsdc.priceUsd} is off the dollar`);

  // S4 independent price
  if (p.requireIndependent) {
    if (!s.independent) reasons.push("S4 no independent ZEC price");
    else {
      const age = Number(s.nowS) - s.independent.atS;
      if (age > p.independentMaxAgeS) reasons.push(`S4 independent price (${s.independent.source}) is ${age}s old`);
      const dev = Math.abs(s.independent.priceUsd - s.scopeZec.priceUsd) / s.scopeZec.priceUsd;
      if (!(dev * 10_000 <= p.oracleDeviationBps)) reasons.push(`S4 independent price ${s.independent.priceUsd} (${s.independent.source}) disagrees with Scope ${s.scopeZec.priceUsd} by ${(dev * 100).toFixed(2)} % (max ${p.oracleDeviationBps} bps)`);
    }
  }

  // debt and collateral in units
  const debtUsdc = ob.usdcBorrowedAmountSf / SF_ONE;
  const collateralZec = ctokensToLiquidity(ob.zecDepositedCtokens, s.zecReserve);
  if (debtUsdc <= BigInt(LOAN_DUST_UNITS) || ob.borrowFactorAdjustedDebtValueSf === 0n) {
    return reasons.length ? { kind: "UNKNOWN", reasons } : { kind: "NO_DEBT" };
  }

  // Kamino's HF and the recomputation (S5, S6). RT-20261126-37: klend weights the debt by the USDC reserve's borrow factor
  // (`borrow_factor_adjusted_debt_value`), so the recomputation does too — as klend reads it, `max(1, pct ÷ 100)`
  // (`ReserveConfig::get_borrow_factor`; an elevation group would make it 1, and this market has none).
  const bf = Math.max(1, Number(s.usdcReserve.borrowFactorPct) / 100);
  const hfKamino = Number((ob.unhealthyBorrowValueSf * 10_000n) / ob.borrowFactorAdjustedDebtValueSf) / 10_000;
  const ltBps = s.zecReserve.liquidationThresholdPct * 100;
  const collateralUsd = (Number(collateralZec) / 10 ** s.zecReserve.mintDecimals) * s.scopeZec.priceUsd;
  const debtUsd = (Number(debtUsdc) / 10 ** s.usdcReserve.mintDecimals) * s.scopeUsdc.priceUsd;
  const hfRecomputed = debtUsd > 0 ? (collateralUsd * ltBps) / 10_000 / (debtUsd * bf) : Number.POSITIVE_INFINITY;
  if (!(collateralUsd > 0)) reasons.push("S6 debt with no collateral value");
  if (!Number.isFinite(hfKamino) || hfKamino <= 0) reasons.push(`S6 Kamino HF ${hfKamino} is not a positive number`);
  if (Number.isFinite(hfRecomputed) && Number.isFinite(hfKamino) && hfKamino > 0) {
    const dev = Math.abs(hfRecomputed - hfKamino) / hfKamino;
    if (!(dev * 10_000 <= p.hfToleranceBps)) reasons.push(`S5 recomputed HF ${hfRecomputed.toFixed(4)} disagrees with Kamino's ${hfKamino.toFixed(4)} by ${(dev * 100).toFixed(2)} % (max ${p.hfToleranceBps} bps)`);
  }
  const ltvBps = ob.depositedValueSf > 0n ? Number((ob.borrowFactorAdjustedDebtValueSf * 10_000n) / ob.depositedValueSf) : 10_000;

  if (reasons.length) return { kind: "UNKNOWN", reasons };
  const deleveraging = deleveragingReasons(s);
  return {
    kind: "OK",
    ...(deleveraging.length ? { deleveraging } : {}),
    hf: hfKamino,
    debtUsdc,
    collateralZec,
    collateralCtokens: ob.zecDepositedCtokens,
    zecUsd: s.scopeZec.priceUsd,
    liquidationThresholdBps: ltBps,
    loanToValueBps: ltvBps,
    ltvCapBps: s.zecReserve.loanToValuePct * 100,
    debtBorrowFactor: bf,
    idleUsdc: s.accountUsdc,
    idleZec: s.accountZec,
    independent: s.independent !== null,
    saleAllowed: pricesAllowSale(s.zecReserve.priceStatus, s.obligation.priceStatus),
    zecChecksWhole: (s.zecReserve.priceStatus & PRICE_STATUS_ALL_CHECKS) === PRICE_STATUS_ALL_CHECKS,
    zecWithdrawRoom: s.zecReserve.depositWithdrawalCap ? withdrawalCapRoom(s.zecReserve.depositWithdrawalCap, s.nowS) : null,
    ...(s.usdcReserve.status === RESERVE_STATUS.obsolete && s.zecReserve.status === RESERVE_STATUS.active
      ? { saleRefusal: "Kamino marked the USDC reserve Obsolete and the ZEC reserve is Active, so klend refuses any ZEC withdraw from this obligation (ObligationInObsoleteReserve) — a repay still works" }
      : {}),
  };
}
