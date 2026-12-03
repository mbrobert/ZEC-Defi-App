import type { Address } from "../types/evm.js";
import { LOAN_DUST_UNITS, isLoanDust } from "@zyo/shared";
import { MAX_UINT256 } from "../types/evm.js";

/**
 * Fail-closed valuation of one OilskinAccount's Aave v3 position.
 *
 * Input is a raw snapshot exactly as read from chain (services/chain.ts) —
 * possibly incomplete, possibly inconsistent, possibly adversarial. Output is
 * one of three verdicts:
 *
 *   NO_DEBT  — provably nothing to protect (and every input agrees);
 *   OK       — a health factor we independently recomputed and cross-checked;
 *   UNKNOWN  — anything else. The ladder never runs on UNKNOWN; the monitor
 *              escalates instead.
 *
 * The invariant that matters (AUDIT-FINDINGS Part 4 row 1: a debt asset whose
 * oracle read 0 valued the debt at $0 → HF +∞ → HEALTHY with $9,500 of live
 * debt): **non-empty debt can never yield NO_DEBT, and can yield OK only when
 * every reserve carrying exposure has a positive price from two independent
 * sources that agree, and the recomputed HF agrees with the pool's.**
 *
 * Four independent guards, each sufficient on its own to force UNKNOWN:
 *   G1 completeness  — a reserve row that failed to read, or debt reported by
 *                      the pool with no reserve row carrying it (or vice versa);
 *   G2 prices        — zero / stale / future / non-finalised Chainlink answer,
 *                      zero Aave-oracle price, or the two disagreeing — only
 *                      while the account owes (RT-20261124-18: a debt-free
 *                      account's collateral protects nothing, and anyone can
 *                      supply some onto it);
 *   G3 accounting    — Σ reserve debt and Σ reserve collateral must reproduce
 *                      the pool's totals, and the weighted LT must reproduce
 *                      `currentLiquidationThreshold`;
 *   G4 health factor — the pool's HF must equal the one recomputed from
 *                      reserve rows; MAX_UINT with debt, 0 with collateral, or
 *                      an HF above the sanity bound is absurd.
 *
 * All arithmetic is bigint; a `number` is produced only at the very end.
 */

export type ReserveSymbol = string;

export interface ChainlinkRead {
  roundId: bigint;
  answer: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
  decimals: number;
}

export interface ReserveRow {
  asset: Address;
  symbol: ReserveSymbol;
  decimals: number;
  /** DataProvider.getReserveConfigurationData → liquidationThreshold (bps). */
  liquidationThresholdBps: bigint;
  /** DataProvider.getUserReserveData → currentATokenBalance. */
  aTokenBalance: bigint;
  /** currentVariableDebt + currentStableDebt. */
  debt: bigint;
  /** getUserReserveData → usageAsCollateralEnabled (user-level flag). */
  usingAsCollateral: boolean;
  /** AaveOracle.getAssetPrice(asset), BASE_CURRENCY_UNIT = 1e8. */
  aavePrice: bigint;
  /** Independent Chainlink read for the same asset, or null when none is wired. */
  chainlink: ChainlinkRead | null;
}

export interface AccountSnapshot {
  account: Address;
  /** Pool.getUserAccountData(account). */
  totalCollateralBase: bigint;
  totalDebtBase: bigint;
  currentLiquidationThresholdBps: bigint;
  healthFactorWad: bigint;
  /** One row per reserve the keeper knows how to value. */
  reserves: ReserveRow[];
  /** Reserves the reader tried to fetch and could not (G1). */
  unreadableReserves: { symbol: ReserveSymbol; reason: string }[];
  /** Block the snapshot was read at (for logging only). */
  blockNumber: bigint;
  /**
   * Next up 106: the reserves OUTSIDE the tracked list that the pool's own user configuration marks as collateral for
   * this account (`getUserConfiguration`, slots mapped by `getReserveAddressById`), each with its LT and its value at
   * Aave's own price. A collateral gap is counted as untracked only when these named reserves ACCOUNT for it (review of
   * Next up 106: a dust donation must not cover a later fault). Absent = none named.
   */
  untrackedCollateral?: { asset: Address; liquidationThresholdBps: bigint; valueBase: bigint }[];
  /** Set when those reads failed: a collateral gap is then a fault (fail closed). */
  untrackedUnreadable?: string;
}

export interface ValuationParams {
  /**
   * Unix seconds "now" for staleness checks. The monitor and the dispatcher
   * take this from the CHAIN HEAD's block timestamp, not the host clock: a
   * keeper host 10 minutes slow used to read every feed as "updated in the
   * future" and every account as UNKNOWN (audit C-LOW-1).
   */
  nowS: bigint;
  /**
   * Fallback staleness bound, in seconds, for a feed with no per-feed policy.
   * Kept only as a floor for feeds whose cadence could not be probed.
   */
  priceMaxAgeS: number;
  /**
   * PER-FEED staleness bounds, keyed by reserve symbol, derived at startup
   * from each aggregator's OWN observed round cadence (engine/feeds.ts).
   *
   * One global constant cannot be right for two feeds at once: the live
   * USDC/USD round was 44,475 s old — a $1-pegged asset on a long heartbeat,
   * perfectly healthy — against a 10,800 s default, so EVERY borrower (they
   * all carry USDC debt) read UNKNOWN on every tick and the ladder never ran,
   * while raising that one constant past 24 h would have disabled the guard
   * for cbBTC and WETH, the assets that actually move (audit C-HIGH-2).
   */
  priceMaxAgeBySymbol?: ReadonlyMap<string, number>;
  oracleDeviationBps: number;
  hfToleranceBps: number;
}

/** The staleness bound this valuation will apply to `symbol`. */
export function maxAgeFor(p: ValuationParams, symbol: string): number {
  return p.priceMaxAgeBySymbol?.get(symbol) ?? p.priceMaxAgeS;
}


export interface CollateralShare {
  asset: Address;
  symbol: ReserveSymbol;
  valueBase: bigint;
  liquidationThresholdBps: bigint;
}

/** One reserve carrying debt, with everything needed to size a repay in its own units. */
export interface DebtShare {
  asset: Address;
  symbol: ReserveSymbol;
  decimals: number;
  /** Raw debt in the asset's own units. */
  amount: bigint;
  /** Aave oracle price, 8 decimals — the same price the pool values it at. */
  price8: bigint;
  valueBase: bigint;
}

/**
 * The venue's own oracle and the keeper's Chainlink feed disagree about the collateral's price by
 * more than ORACLE_DEVIATION_BPS (RISKS.md §8 residual (b); policy set 2026-09-10). The verdict
 * that carries this is OK at the PESSIMISTIC of the two implied health factors — enough for a
 * protective repay to be sized and fired — and any path that would WITHDRAW collateral must treat
 * it as UNKNOWN (`valuationForWithdraw` in venueValuation.ts). Never a reason to call the account
 * healthy: the dashboard shows it as unreadable.
 */
export interface OracleDisagreement {
  /** The venue's own `healthFactor(account)`, wad. */
  venueHfWad: bigint;
  /** The band the keeper's feeds imply from the venue's collateral, debt and thresholds, wad. */
  impliedFloorWad: bigint;
  impliedCeilingWad: bigint;
  /** "venue-optimistic": the venue's oracle values the collateral HIGHER than the feed; "venue-pessimistic": lower. */
  direction: "venue-optimistic" | "venue-pessimistic";
  reasons: string[];
}

export type Valuation =
  | { kind: "NO_DEBT"; collateralBase: bigint; untrackedCollateralBase?: bigint }
  | {
      kind: "OK";
      /** Recomputed health factor as a JS number (for the ladder). */
      hf: number;
      hfWad: bigint;
      /** Present when the venue's oracle and the keeper's feed disagree — `hf` is then the pessimistic one. */
      oracleDisagreement?: OracleDisagreement;
      debtBase: bigint;
      collateralBase: bigint;
      /** Collateral reserves ordered by value, largest first. */
      collateral: CollateralShare[];
      /** Debt reserves ordered by value, largest first. */
      debt: DebtShare[];
      /** The asset whose ladder applies (largest collateral share). */
      dominantCollateral: CollateralShare;
      /**
       * RT-20261124-9: collateral the pool counts and the keeper does not value (a reserve outside the tracked list —
       * which anyone can supply onto an account). Counted as worth ZERO: `hf` is from the tracked reserves alone,
       * a lower bound on the pool's, so a rung fires early, never late. Absent when there is none.
       */
      untrackedCollateralBase?: bigint;
    }
  | { kind: "UNKNOWN"; reasons: string[] };

export const BASE_CURRENCY_UNIT = 100_000_000n; // Aave base currency = USD, 8 decimals
export const WAD = 1_000_000_000_000_000_000n;
export const BPS = 10_000n;
/** HF above this with live debt is not a real account. */
export const HF_SANITY_MAX_WAD = 1_000_000_000_000n * WAD;
/** Feed updatedAt more than this far in the future is a broken clock or feed. */
export const FUTURE_SKEW_S = 300n;

function absDiff(a: bigint, b: bigint): bigint {
  return a > b ? a - b : b - a;
}

/** |a-b| ≤ tolBps of max(|a|,|b|). Two zeros agree; zero vs non-zero never do. */
export function withinBps(a: bigint, b: bigint, tolBps: number): boolean {
  if (a === b) return true;
  const ref = a > b ? a : b;
  if (ref <= 0n) return false;
  return absDiff(a, b) * BPS <= ref * BigInt(tolBps);
}

/** Normalise a feed answer with `decimals` to the 8-decimal base unit. */
export function normaliseTo8(answer: bigint, decimals: number): bigint {
  if (decimals === 8) return answer;
  if (decimals > 8) return answer / 10n ** BigInt(decimals - 8);
  return answer * 10n ** BigInt(8 - decimals);
}

/**
 * The G2 feed rules on one Chainlink read, shared with the venue-aware valuation
 * (engine/venueValuation.ts), which prices a non-Aave venue from the same feed: decimals in range,
 * answer > 0, updated at least once, not from the future, fresh against THIS feed's own bound, round
 * finalised, and not rounding to 0 at 8 decimals. Every failed rule is pushed as a `${tag} ${symbol}:`
 * reason; the return value is the 8-decimal price, or null when it cannot be used.
 */
export function usableFeedPrice8(symbol: string, cl: ChainlinkRead | null, p: ValuationParams, reasons: string[], tag = "G2"): bigint | null {
  if (cl === null) {
    reasons.push(`${tag} ${symbol}: no independent price feed wired for a reserve with exposure`);
    return null;
  }
  if (!Number.isInteger(cl.decimals) || cl.decimals < 0 || cl.decimals > 18) {
    reasons.push(`${tag} ${symbol}: feed decimals ${cl.decimals} out of range`);
    return null;
  }
  const before = reasons.length;
  if (cl.answer <= 0n) reasons.push(`${tag} ${symbol}: feed answer ${cl.answer} ≤ 0`);
  if (cl.updatedAt === 0n) reasons.push(`${tag} ${symbol}: feed never updated`);
  if (cl.updatedAt > p.nowS + FUTURE_SKEW_S) reasons.push(`${tag} ${symbol}: feed updatedAt in the future`);
  const maxAge = maxAgeFor(p, symbol);
  if (cl.updatedAt < p.nowS && p.nowS - cl.updatedAt > BigInt(maxAge)) {
    reasons.push(`${tag} ${symbol}: feed stale by ${(p.nowS - cl.updatedAt).toString()}s (max ${maxAge}s for this feed)`);
  }
  if (cl.answeredInRound < cl.roundId) reasons.push(`${tag} ${symbol}: feed round not finalised`);
  if (cl.answer <= 0n) return null;
  const cl8 = normaliseTo8(cl.answer, cl.decimals);
  if (cl8 <= 0n) {
    reasons.push(`${tag} ${symbol}: feed answer rounds to 0 at 8 decimals`);
    return null;
  }
  return reasons.length === before ? cl8 : null;
}

function checkChainlink(row: ReserveRow, p: ValuationParams, reasons: string[]): void {
  const cl = row.chainlink;
  if (cl === null || !Number.isInteger(cl.decimals) || cl.decimals < 0 || cl.decimals > 18) {
    usableFeedPrice8(row.symbol, cl, p, reasons);
    return;
  }
  // Same rules as before, but the Aave comparison runs whenever the answer is positive — a stale
  // feed that also disagrees reports both, exactly as it always did.
  const scratch: string[] = [];
  usableFeedPrice8(row.symbol, cl, p, scratch);
  reasons.push(...scratch);
  if (cl.answer > 0n) {
    const cl8 = normaliseTo8(cl.answer, cl.decimals);
    if (cl8 > 0n && !withinBps(cl8, row.aavePrice, p.oracleDeviationBps)) {
      reasons.push(
        `G2 ${row.symbol}: chainlink ${cl8} vs aave ${row.aavePrice} disagree beyond ${p.oracleDeviationBps} bps`
      );
    }
  }
}

/**
 * Σ value of the tracked reserves the pool counts as collateral (`aTokenBalance > 0 && usingAsCollateral`), at Aave's
 * price — G3's `collateralSum`, and the reader's gate (Next up 120) from the same formula.
 */
export function trackedCollateralBase(reserves: readonly ReserveRow[]): bigint {
  let sum = 0n;
  for (const r of reserves) if (r.aTokenBalance > 0n && r.usingAsCollateral) sum += (r.aTokenBalance * r.aavePrice) / 10n ** BigInt(r.decimals);
  return sum;
}

/**
 * Next up 120 (RT-20261129-9): does G3 need the reserves outside the tracked list? Only when the account OWES and the
 * pool counts MORE collateral than the tracked reserves, beyond the tolerance — the condition of every branch below that
 * reads `untrackedCollateral` or `untrackedUnreadable` (with nothing owed, the gap is recorded as untracked without
 * them). Otherwise the verdict is the same whatever they say, so the reader does not read them (a stranger's dust sets
 * collateral bits for gas only). Triage bypass (redteam/RT-20261129-9-bypass-triage @ a971670): the gap is measured
 * against the pool's total, so on an account with NO tracked collateral any dust was a 100 % gap at any tolerance — a
 * Morpho-only, LP-only or fresh account read every dusted reserve every tick; such an account owes nothing on Aave.
 */
export function untrackedReadNeeded(s: Pick<AccountSnapshot, "reserves" | "totalCollateralBase" | "totalDebtBase">, toleranceBps: number): boolean {
  if (!debtOf(s).hasDebt) return false;
  const tracked = trackedCollateralBase(s.reserves);
  return s.totalCollateralBase > tracked && !withinBps(tracked, s.totalCollateralBase, toleranceBps);
}

/**
 * Whether the account owes anything, from the snapshot's debt amounts alone (no price is judged). Slice C (RISKS §8):
 * a loan-token residual at or below LOAN_DUST_UNITS is rounding — `dustBase` is Σ over the USDC debt rows of that
 * threshold in base units, so the pool's total is judged the same way; any debt in another reserve is a debt.
 */
function debtOf(s: Pick<AccountSnapshot, "reserves" | "totalDebtBase">): { anyReserveDebt: boolean; hasDebt: boolean; dustBase: bigint } {
  let anyReserveDebt = false;
  let anyReserveDebtAboveDust = false;
  let dustBase = 0n;
  for (const r of s.reserves) {
    if (r.debt <= 0n) continue;
    anyReserveDebt = true;
    // The threshold is in units of the LOAN token: only the USDC row can carry rounding dust.
    if (r.symbol !== "USDC" || !isLoanDust(r.debt)) anyReserveDebtAboveDust = true;
    if (r.symbol === "USDC") dustBase += (LOAN_DUST_UNITS * r.aavePrice) / 10n ** BigInt(r.decimals);
  }
  return { anyReserveDebt, hasDebt: s.totalDebtBase > dustBase || anyReserveDebtAboveDust, dustBase };
}

export function evaluateSnapshot(s: AccountSnapshot, p: ValuationParams): Valuation {
  const reasons: string[] = [];

  // ---- G1 completeness ---------------------------------------------------
  for (const u of s.unreadableReserves) reasons.push(`G1 ${u.symbol}: unreadable (${u.reason})`);
  const seen = new Set<string>();
  for (const r of s.reserves) {
    const k = r.asset.toLowerCase();
    if (seen.has(k)) reasons.push(`G1 ${r.symbol}: duplicate reserve row`);
    seen.add(k);
    if (!Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 36) {
      reasons.push(`G1 ${r.symbol}: decimals ${r.decimals} out of range`);
    }
    if (r.debt < 0n || r.aTokenBalance < 0n || r.aavePrice < 0n || r.liquidationThresholdBps < 0n) {
      reasons.push(`G1 ${r.symbol}: negative field`);
    }
    if (r.liquidationThresholdBps > BPS) reasons.push(`G1 ${r.symbol}: LT ${r.liquidationThresholdBps} > 100%`);
  }
  if (s.totalDebtBase < 0n || s.totalCollateralBase < 0n) reasons.push("G1 pool totals negative");
  if (s.currentLiquidationThresholdBps > BPS) reasons.push("G1 pool LT > 100%");
  if (reasons.length) return { kind: "UNKNOWN", reasons };

  const validRows = s.reserves;

  // Is anything owed? Read from the debt amounts before any price is judged (RT-20261124-18, below).
  const { anyReserveDebt, hasDebt } = debtOf(s);
  // RT-20261124-18 (the Aave twin of Next up 111): with nothing owed there is nothing to protect, and Aave's
  // supply(onBehalfOf) lets anyone put a few wei of a TRACKED reserve on any account as collateral. A price fault on
  // that reserve (a stale feed, a Chainlink/Aave split) must not keep a debt-free account UNKNOWN — hot and escalating
  // every tick, for every such account at once, and poisoning the account's other venues. So with no debt the G2
  // reasons are set aside (nothing records or warns about them); every G1, G3 and G4 check still fails closed.
  const priceReasons: string[] = hasDebt ? reasons : [];

  // ---- G2 prices + G3 accounting ----------------------------------------
  let debtSum = 0n;
  // The same formula the reader gates the untracked reads on (Next up 120): one function, so they cannot drift apart.
  const collateralSum = trackedCollateralBase(validRows);
  let weightedLt = 0n; // Σ value_i × LT_i
  const collateral: CollateralShare[] = [];
  const debtRows: DebtShare[] = [];

  for (const r of validRows) {
    const hasExposure = r.debt > 0n || (r.aTokenBalance > 0n && r.usingAsCollateral);
    if (!hasExposure) continue;
    if (r.aavePrice <= 0n) priceReasons.push(`G2 ${r.symbol}: aave oracle price is 0 for a reserve with exposure`);
    checkChainlink(r, p, priceReasons);
    const unit = 10n ** BigInt(r.decimals);
    if (r.debt > 0n) {
      const v = (r.debt * r.aavePrice) / unit;
      if (v === 0n && r.aavePrice > 0n) {
        // Dust debt below one base unit: not zero, so refuse to call it zero.
        reasons.push(`G3 ${r.symbol}: debt ${r.debt} values to 0 base units — dust cannot be valued`);
      }
      debtSum += v;
      debtRows.push({ asset: r.asset, symbol: r.symbol, decimals: r.decimals, amount: r.debt, price8: r.aavePrice, valueBase: v });
    }
    if (r.aTokenBalance > 0n && r.usingAsCollateral) {
      if (r.liquidationThresholdBps === 0n) {
        reasons.push(`G3 ${r.symbol}: used as collateral but reserve LT is 0`);
      }
      const v = (r.aTokenBalance * r.aavePrice) / unit;
      weightedLt += v * r.liquidationThresholdBps;
      collateral.push({ asset: r.asset, symbol: r.symbol, valueBase: v, liquidationThresholdBps: r.liquidationThresholdBps });
    }
  }

  // Debt reported by the pool must be carried by a reserve row and vice versa.
  if (s.totalDebtBase > 0n && !anyReserveDebt) reasons.push("G1 pool reports debt but no reserve row carries any");
  if (s.totalDebtBase === 0n && anyReserveDebt) reasons.push("G1 a reserve row carries debt but the pool reports none");
  if (hasDebt && s.totalDebtBase > 0n && anyReserveDebt && !withinBps(debtSum, s.totalDebtBase, p.hfToleranceBps)) {
    reasons.push(`G3 Σ reserve debt ${debtSum} ≠ pool totalDebtBase ${s.totalDebtBase}`);
  }
  // RT-20261124-9 (reverses half of audit C-MED-5, founder 2026-11-29): the pool seeing MORE collateral than the
  // keeper values means a reserve outside the tracked list — which ANYONE can supply onto an account, so failing
  // closed on it let an outsider switch protection off. It is counted as worth zero instead: extra collateral only
  // raises the pool's health, so the tracked-only HF is a lower bound and a rung fires early, never late. The
  // other direction (the keeper values MORE than the pool sees) stays an accounting fault.
  // Next up 106: the gap is untracked collateral only when the pool itself NAMES a collateral reserve outside the
  // tracked list; otherwise it is a fault (a tracked reserve misread as 0, a reserve missing from the list).
  let untrackedCollateralBase: bigint | undefined;
  const named = s.untrackedCollateral ?? [];
  if (!withinBps(collateralSum, s.totalCollateralBase, p.hfToleranceBps)) {
    // With no debt there is nothing to protect, and an Aave verdict that failed closed would poison the account's other
    // venues (a Morpho-only account): the gap is recorded as untracked, unnamed or not (RT-20261124-9's case (a), (b)).
    if (s.totalCollateralBase > collateralSum && !hasDebt) {
      untrackedCollateralBase = s.totalCollateralBase - collateralSum;
    } else if (s.totalCollateralBase > collateralSum && s.untrackedUnreadable) {
      reasons.push(`G3 Σ reserve collateral ${collateralSum} < pool totalCollateralBase ${s.totalCollateralBase}, and the reserves outside the tracked list could not be read (fail closed): ${s.untrackedUnreadable}`);
    } else if (s.totalCollateralBase > collateralSum && named.length > 0) {
      // Aave counts a reserve with LT 0 as no collateral at all, so it is worth nothing here either.
      const namedSum = named.reduce((acc, n) => acc + (n.liquidationThresholdBps > 0n ? n.valueBase : 0n), 0n);
      if (withinBps(collateralSum + namedSum, s.totalCollateralBase, p.hfToleranceBps)) {
        untrackedCollateralBase = s.totalCollateralBase - collateralSum;
      } else {
        reasons.push(`G3 Σ reserve collateral ${collateralSum} + the named untracked reserves ${namedSum} ≠ pool totalCollateralBase ${s.totalCollateralBase} — the untracked collateral does not account for the gap (a tracked reserve misread?)`);
      }
    } else if (s.totalCollateralBase > collateralSum) {
      reasons.push(`G3 Σ reserve collateral ${collateralSum} < pool totalCollateralBase ${s.totalCollateralBase} and no reserve outside the tracked list is enabled as collateral — a tracked reserve was misread or is missing`);
    } else {
      reasons.push(`G3 Σ reserve collateral ${collateralSum} ≠ pool totalCollateralBase ${s.totalCollateralBase}`);
    }
  }
  // With named untracked collateral the pool's LT is the blend of the tracked AND the named reserves, each at its value
  // (Next up 106 — a tracked LT misread no longer hides behind a donation). With nothing owed it protects nothing here.
  if (untrackedCollateralBase !== undefined && hasDebt) {
    let wNamed = 0n;
    let vNamed = 0n;
    for (const n of named) {
      if (n.liquidationThresholdBps === 0n) continue;
      wNamed += n.valueBase * n.liquidationThresholdBps;
      vNamed += n.valueBase;
    }
    const blend = collateralSum + vNamed > 0n ? (weightedLt + wNamed) / (collateralSum + vNamed) : 0n;
    if (absDiff(blend, s.currentLiquidationThresholdBps) > BigInt(p.hfToleranceBps)) {
      reasons.push(`G3 weighted LT with the untracked reserves ${blend} ≠ pool LT ${s.currentLiquidationThresholdBps}`);
    }
  } else if (untrackedCollateralBase === undefined && collateralSum > 0n) {
    const ltLocal = weightedLt / collateralSum;
    if (absDiff(ltLocal, s.currentLiquidationThresholdBps) > BigInt(p.hfToleranceBps)) {
      reasons.push(`G3 weighted LT ${ltLocal} ≠ pool LT ${s.currentLiquidationThresholdBps}`);
    }
  } else if (s.currentLiquidationThresholdBps !== 0n && s.totalCollateralBase === 0n) {
    reasons.push("G3 pool LT non-zero with zero collateral");
  }

  // ---- G4 health factor --------------------------------------------------
  if (!hasDebt) {
    // Literally nothing owed: the pool must say so (MAX_UINT256). A rounding residual (slice C):
    // the pool's health factor is finite and enormous, and that is not a fault.
    if (!anyReserveDebt && s.totalDebtBase === 0n && s.healthFactorWad !== MAX_UINT256) reasons.push(`G4 no debt but pool HF ${s.healthFactorWad} ≠ MAX_UINT256`);
    if ((anyReserveDebt || s.totalDebtBase > 0n) && s.healthFactorWad === MAX_UINT256) reasons.push(`G4 dust debt but pool HF is MAX_UINT256 (infinite)`);
    if (reasons.length) return { kind: "UNKNOWN", reasons };
    return { kind: "NO_DEBT", collateralBase: collateralSum, ...(untrackedCollateralBase !== undefined ? { untrackedCollateralBase } : {}) };
  }

  if (s.healthFactorWad === MAX_UINT256) reasons.push("G4 debt present but pool HF is MAX_UINT256 (infinite)");
  if (s.healthFactorWad > HF_SANITY_MAX_WAD) reasons.push("G4 pool HF above sanity bound");
  if (collateralSum === 0n) reasons.push("G4 debt with zero valued collateral — nothing to protect, escalate");
  if (debtSum === 0n) reasons.push("G4 debt present but Σ reserve debt values to 0");
  if (reasons.length) return { kind: "UNKNOWN", reasons };

  // hf = Σ(value_i × LT_i / 1e4) / debt, as a wad.
  const hfLocalWad = (weightedLt * WAD) / (debtSum * BPS);
  if (hfLocalWad === 0n) reasons.push("G4 recomputed HF is 0 with positive collateral");
  if (untrackedCollateralBase !== undefined) {
    // The tracked-only HF must not EXCEED the pool's (beyond the tolerance): untracked collateral can only add.
    if (hfLocalWad * BPS > s.healthFactorWad * (BPS + BigInt(p.hfToleranceBps))) {
      reasons.push(`G4 recomputed HF ${hfLocalWad} from the tracked reserves is above pool HF ${s.healthFactorWad} — untracked collateral can only raise the pool's`);
    }
  } else {
    // RT-20261124-9 (the tolerance window): a gap where the pool sees MORE collateral, but inside the tolerance, is not
    // marked untracked above — yet a donated reserve with a higher LT than the account's raises the pool's HF by up to
    // gap × its LT, past the tolerance. So the pool's HF is bounded above by the HF with that gap counted at LT 100 %
    // (no reserve can carry more), and below by the tracked-only HF, each with the tolerance; `hf` stays the tracked-only
    // one, a lower bound. With no gap the ceiling IS the tracked-only HF and this is exactly the two-sided check it replaces.
    const gapBase = s.totalCollateralBase > collateralSum ? s.totalCollateralBase - collateralSum : 0n;
    const hfCeilingWad = ((weightedLt + gapBase * BPS) * WAD) / (debtSum * BPS);
    const localAbove = hfLocalWad > s.healthFactorWad && !withinBps(hfLocalWad, s.healthFactorWad, p.hfToleranceBps);
    const poolAbove = s.healthFactorWad > hfCeilingWad && !withinBps(s.healthFactorWad, hfCeilingWad, p.hfToleranceBps);
    if (localAbove || poolAbove) reasons.push(`G4 recomputed HF ${hfLocalWad} ≠ pool HF ${s.healthFactorWad}`);
  }
  if (reasons.length) return { kind: "UNKNOWN", reasons };

  collateral.sort((a, b) => (b.valueBase > a.valueBase ? 1 : b.valueBase < a.valueBase ? -1 : 0));
  debtRows.sort((a, b) => (b.valueBase > a.valueBase ? 1 : b.valueBase < a.valueBase ? -1 : 0));
  const dominant = collateral[0];
  const hf = Number(hfLocalWad) / Number(WAD);
  if (!Number.isFinite(hf) || hf <= 0) return { kind: "UNKNOWN", reasons: ["G4 HF not a finite positive number"] };

  return {
    kind: "OK",
    hf,
    hfWad: hfLocalWad,
    debtBase: debtSum,
    collateralBase: collateralSum,
    collateral,
    debt: debtRows,
    dominantCollateral: dominant,
    ...(untrackedCollateralBase !== undefined ? { untrackedCollateralBase } : {}),
  };
}
