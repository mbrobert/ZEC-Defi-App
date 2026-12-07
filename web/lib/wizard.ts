/**
 * Wizard state + derivations (pure). The page owns the state; everything
 * numeric on Review is produced by `deriveReview` from chain-read inputs, the
 * served forecast cell and the gate verdict (informational since 2026-09-12).
 *
 * The setting is a health factor (BUILD-PLAN-2026-09-12 D7 / §2b): the user chooses the entry HF on
 * a continuous slider from the registry floor up to "borrow nothing"; the borrow follows from
 * debt = collateral × LT ÷ HF and typing a borrow drives the HF back. "Sheltered" and "Expert"
 * are marks on that slider, not modes. Below the Sheltered mark the user ticks an acknowledgment
 * that names the drawdown they chose.
 */
import {
  ENTRY_HF_FLOOR,
  HF_MARKS,
  MIN_LADDER_ENTRY_HF,
  ladderForRecorded,
  offeredLtvBounds,
  presetToLpParams,
  validateLpParams,
  type CollateralSymbol,
  type HfRung,
  type LpParams,
  type LtvBindingCap,
} from "@zyo/shared";
import { COLLATERAL_ASSETS } from "./chain";
import { findCell, refusalPlain, type ForecastCell, type ForecastView } from "./forecast";
import { findVerdict, type GateEntry, type GateView } from "./gate";
import { fmtUsd } from "./format";
import { planLoan, planYield, toAtomic, type LoanPlan, type YieldPlan } from "./math";
import { AAVE_LIKE_CUSHION_BPS, DEFAULT_BAND_TOLERANCE_BPS, MAX_BAND_TOLERANCE_BPS, lpEntriesClosedLine } from "./plan";
import type { MarketRead, VenueHealth } from "./reads";
import ZEC_FALLS_24H from "./zec-falls-24h.json";
import type { B20ProbeVerdict } from "@zyo/shared";
import { cbZecBorrowAtomic, cbZecOpenProblems, type CbZecLane } from "./cbzec";

export type StrategyChoice = { kind: "lp"; entry: GateEntry } | { kind: "hold" } | { kind: "spot" };

/** The two quick-click marks (D7). The Sheltered one is also the line under which the acknowledgment is required. */
export const SHELTERED_MARK = HF_MARKS.find((m) => m.id === "sheltered")!;
export const EXPERT_MARK = HF_MARKS.find((m) => m.id === "expert")!;

export interface WizardState {
  collateral: CollateralSymbol;
  amount: string;
  /**
   * The entry health factor chosen on the slider (D7). +∞ = "borrow nothing", the slider's far end,
   * which the review refuses as a position (there is nothing to deploy). Kept at full precision when
   * it was derived from a typed borrow, so the borrow reads back to the cent.
   */
  entryHf: number;
  /**
   * Ticked on the Setting step when `entryHf` is under the Sheltered mark; the sentence names the
   * drawdown to liquidation the user chose (§2b). Reset whenever the HF, collateral or amount moves.
   */
  hfAcknowledged: boolean;
  /**
   * The second tick, under HF 1.25 (Next up 89, founder 2026-11-28): the fall that liquidates and how often ZEC fell
   * that much in a day in the stored sample. Reset with `hfAcknowledged`.
   */
  lowHfAcknowledged: boolean;
  strategy: StrategyChoice | null;
  /** Advanced only: override the preset's width / delay (on-chain bounds enforced). null = preset value. */
  customWidthBps: number | null;
  customDelayHours: number | null;
  /** Advanced only: price-band tolerance for the deposit, bps of price. */
  bandToleranceBps: number;
  /** Ask for the keeper protection grant after opening (Simple: always on). */
  keeperProtection: boolean;
  /**
   * The user ticked the acknowledgment on Review — the sentence that names the forecast, the
   * borrow cost and the drawdown to liquidation for THIS position (BUILD-PLAN-2026-09-12 D4/D5).
   * Reset whenever the collateral, amount, setting or strategy changes.
   */
  acknowledged: boolean;
}

export const WIZARD_STEPS = ["Deposit", "Borrow", "Use", "Review", "Sign"] as const;

export function defaultWizardState(collateral: CollateralSymbol = "cbBTC"): WizardState {
  return {
    collateral,
    amount: collateral === "cbBTC" ? "0.5" : "5",
    // The Sheltered mark; the page clamps it up to the asset's offered minimum when that is higher.
    entryHf: SHELTERED_MARK.hf,
    hfAcknowledged: false,
    lowHfAcknowledged: false,
    strategy: null,
    customWidthBps: null,
    customDelayHours: null,
    bandToleranceBps: DEFAULT_BAND_TOLERANCE_BPS,
    keeperProtection: true,
    acknowledged: false,
  };
}

export function amountNumber(s: string): number {
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export interface HfMark {
  id: "sheltered" | "expert";
  hf: number;
  label: string;
  /** False when the mark sits under the lowest HF offered on this asset today; `why` says which cap. */
  offered: boolean;
  why: string | null;
}

/** The slider's bounds on one asset, from the LIVE reserve and the registry floor. */
export interface HfBounds {
  /** The lowest entry HF offered — the slider's right-hand stop — and the cap that put it there. */
  minHf: number;
  binding: LtvBindingCap;
  /** LTV at `minHf`, whole bps. */
  maxLtvBps: number;
  /** The registry's entry floor (read from the deployment; the shared constant in demo mode). */
  floor: number;
  ltBps: number;
  venueLtvBps: number;
  marks: HfMark[];
}

/**
 * A health factor for a sentence: two decimals when that is exact, else up to four (Next up 89). At the 1.13 floor
 * the slider's stop on cbBTC is 1.1301 (LT 7800 ÷ the largest whole-bps LTV, 6902), and two decimals would print a
 * refusal of 1.13 as "1.13 is under 1.13".
 */
export function hfText(hf: number): string {
  const two = hf.toFixed(2);
  if (Math.abs(Number(two) - hf) < 1e-9) return two;
  return hf.toFixed(4).replace(/0+$/, "");
}

/** Under this entry HF the second acknowledgment is asked (Next up 89): the floor the product ran before 2026-11-28. */
export const LOW_HF_TICK_BELOW = 1.25;

export function needsLowHfAcknowledgment(entryHf: number): boolean {
  return Number.isFinite(entryHf) && entryHf < LOW_HF_TICK_BELOW - 1e-9;
}

const FALLS = ZEC_FALLS_24H as { from: string; to: string; rows: { fallPct: number; sharePct: number }[] };
const dayMonth = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const FALLS_PERIOD = `${dayMonth(FALLS.from)} to ${dayMonth(FALLS.to)} ${new Date(FALLS.to).getUTCFullYear()}`;

/**
 * The second tick's sentence (Next up 89). Every figure comes from the entry HF or from web/lib/zec-falls-24h.json
 * (scripts/gen-zec-falls.mjs over the stored Chainlink ZEC/USD rounds, VERIFIED-BASE-FACTS Addendum 32). A fall
 * between two rows of the table quotes the smaller row — its share is the larger, so the more cautious one.
 */
export function lowHfAcknowledgmentText(i: { entryHf: number; collateral: string; wholePosition?: boolean }): string {
  const fall = (1 - 1 / i.entryHf) * 100;
  const fallText = fall.toFixed(1);
  const row = [...FALLS.rows].reverse().find((r) => r.fallPct <= fall + 1e-9) ?? FALLS.rows[0]!;
  const article = /^(8|11|18)(\.|$)/.test(fallText) ? "an" : "a";
  return (
    (i.wholePosition
      ? `With the ${i.collateral} position this account already holds, the whole position opens at a health factor of ${hfText(i.entryHf)}: ${article} ${fallText}% fall in ${i.collateral} from today's price liquidates it. `
      : `I chose a health factor of ${hfText(i.entryHf)}: ${article} ${fallText}% fall in ${i.collateral} from today's price liquidates this position. `) +
    `In ZEC's price on Base from ${FALLS_PERIOD} — one period, not a forecast — ZEC fell ${row.fallPct}% or more within 24 hours in ${row.sharePct}% of 24-hour windows. ` +
    (i.collateral === "cbZEC" ? "" : `That history is ZEC's; ${i.collateral}'s own price moves were not measured. `) +
    `While the borrowed USDC stays in my Oilskin account and my keeper permission is live, the keeper repays from it as the health factor falls; once that USDC is spent, swapped or moved out, or with protection off, nothing repays the loan, the keeper can only warn me, and a fall that size is liquidated by the lending venue.`
  );
}

/** The cushion under the stop for cbBTC / WETH borrows (defined in plan.ts, where the signed minimum HF uses it too). */
export { AAVE_LIKE_CUSHION_BPS };

/** What stops the slider, in words. */
export function bindingPlain(binding: LtvBindingCap, floor: number): string {
  switch (binding) {
    case "entry_hf_floor":
      return `the registry's entry floor of ${floor.toFixed(2)}`;
    case "venue_max_ltv":
      return "Aave's own maximum LTV for this asset";
  }
}

/**
 * Bounds for the chosen asset from the LIVE liquidation threshold, the venue's own max LTV and the
 * registry floor — the only two limits since the 50 % product cap was removed (2026-09-12); null when
 * the reserve is unreadable, unusable, or offers nothing (an Aave LTV→0
 * deprecation takes the offer to zero instead of advertising a setting under which every open reverts —
 * the registry's own `maxOfferedLtvBps` is the same min, so what is shown is what the chain accepts).
 */
export function hfBoundsFor(market: MarketRead, collateral: CollateralSymbol, floor: number = ENTRY_HF_FLOOR): HfBounds | null {
  const r = market.reserves[collateral];
  if (!r || !r.usageAsCollateralEnabled || !r.isActive || r.isFrozen) return null;
  if (!Number.isFinite(r.liquidationThresholdBps) || r.liquidationThresholdBps <= 0) return null;
  const venueLtvBps = Number.isFinite(r.ltvBps) ? r.ltvBps : 0;
  const b = offeredLtvBounds(r.liquidationThresholdBps, venueLtvBps, floor);
  if (b.maxLtvBps <= 0 || !Number.isFinite(b.minHf)) return null;
  const marks: HfMark[] = HF_MARKS.map((m) => {
    const offered = m.hf >= b.minHf - 1e-9;
    return {
      id: m.id,
      hf: m.hf,
      label: m.label,
      offered,
      why: offered ? null : `${m.label} (${hfText(m.hf)}) is under the lowest health factor offered for ${collateral} today, ${hfText(b.minHf)} — ${bindingPlain(b.binding, floor)}.`,
    };
  });
  return { minHf: b.minHf, binding: b.binding, maxLtvBps: b.maxLtvBps, floor, ltBps: r.liquidationThresholdBps, venueLtvBps, marks };
}

/** A chosen HF pulled up to the offered minimum; +∞ (borrow nothing) passes through. */
export function clampEntryHf(hf: number, b: HfBounds): number {
  if (!Number.isFinite(hf)) return hf;
  return hf < b.minHf ? b.minHf : hf;
}

/** The HF that a typed borrow means, from the identity HF = collateral × LT ÷ debt; +∞ for no borrow. */
export function entryHfForBorrow(borrowUsdc: number, collateralUsd: number, ltBps: number): number {
  if (!(borrowUsdc > 0) || !(collateralUsd > 0)) return Number.POSITIVE_INFINITY;
  return (collateralUsd * ltBps) / 10_000 / borrowUsdc;
}

export function needsHfAcknowledgment(entryHf: number): boolean {
  return Number.isFinite(entryHf) && entryHf < SHELTERED_MARK.hf - 1e-9;
}

/** The sentence the user ticks under the slider when the HF is below the Sheltered mark (§2b). */
export function hfAcknowledgmentText(i: { entryHf: number; collateral: string; drawdownPct: number; rungs: readonly HfRung[] }): string {
  const first = i.rungs[0]!;
  const last = i.rungs[i.rungs.length - 1]!;
  return (
    `I chose an entry health factor of ${i.entryHf.toFixed(2)}, under the Sheltered mark of ${SHELTERED_MARK.hf.toFixed(2)}. ` +
    `A ${i.drawdownPct.toFixed(1)}% fall in ${i.collateral} from today's price liquidates this position. ` +
    `The keeper's first step, a message, comes at HF ${first.hf.toFixed(2)} and its last, closing the position, at ${last.hf.toFixed(2)} — and only while the permission I grant it is live. ` +
    `Nothing here is advice or a promise.`
  );
}

export interface ReviewDerivation {
  asset: (typeof COLLATERAL_ASSETS)[CollateralSymbol];
  amount: number;
  priceUsd: number;
  liquidationThresholdBps: number;
  supplyAprPct: number;
  /** The slider's bounds on this asset (the floor, the binding cap, the marks). */
  bounds: HfBounds;
  loan: LoanPlan;
  borrowAprPct: number;
  /** The verdict the review is priced on (re-fetched from the current gate view). */
  verdict: GateEntry | null;
  lpParams: LpParams | null;
  yieldPlan: YieldPlan | null;
  /**
   * Informational since 2026-09-12: the chosen cell clears the borrow on BOTH models (re-derived
   * from the served numbers). Never a problem — the forecast is shown and acknowledged, not gated.
   */
  gateOk: boolean;
  /** The forecast cell the chosen LP entry came from, when the forecast view carries it. */
  cell: ForecastCell | null;
  /** Hold / spot: cost of carrying the borrow with nothing deployed, USD per year. */
  holdCostUsdPerYear: number;
  /** True when Advanced overrides moved the width away from the verdict's — the model priced the preset width, not this one. */
  customWidth: boolean;
  /**
   * cbZEC only: the borrow in USDC base units, sized with the venue's arithmetic (`cbZecBorrowAtomic`); `loan` is
   * re-derived from it, so what the screen shows is what is signed. Absent for cbBTC / WETH.
   */
  borrowAtomic?: bigint;
  /** cbZEC only: the whole market position's health factor after this borrow, as the venue will compute it. */
  hfAfter?: number;
  /**
   * cbZEC top-up only (the account already holds collateral or debt on the market): `hfAfter`, the HF the whole
   * position opens at — what the Borrow step's acknowledgment names. Absent on a first open, where `hfAfter` differs
   * from the slider only by Morpho's round-ups (second review of the P4 fixes, A).
   */
  positionHf?: number;
  /**
   * Next up 132: the account already owes on ANOTHER book at a lower health factor than this position opens at. Since
   * 3c02784 the router records the account's worst book across every venue and the keeper runs one ladder from it, so
   * this position is protected by THAT ladder; `rungs` are its HFs, priced for this position. `unreadable`: another book
   * could not be read, so the ladder may start lower than the one shown. Absent when this position is the lowest.
   */
  recorded?:
    | { unreadable: false; hf: number; assets: string[]; rungs: { rung: LoanPlan["rungs"][number]["rung"]; priceUsd: number; dropPct: number }[]; text: string }
    | { unreadable: true; text: string };
  /**
   * cbBTC / WETH: the borrow was cut to 99 % of the most the floor (or the venue's own LTV) allows, as Aave's own app
   * cuts a max borrow (Next up 89, founder 2026-11-28). False when the chosen HF sits further above the stop.
   */
  cushioned: boolean;
  problems: string[];
}

/** What the Review step needs to know about the cbZEC lane (MASTER-PLAN Next up 1). */
export interface CbZecReviewInput {
  lane: CbZecLane | null;
  /** `registry.isEnabled(cbZEC)`, as read with the deployment. */
  registryEnabled: boolean | undefined;
  /** The B20 probes for this open (wallet and account), or null while they run. */
  b20: readonly B20ProbeVerdict[] | null;
  /** The registry's entry floor, WAD, exactly as read. */
  floorWad: bigint | undefined;
}

/** Next up 132: the account's lowest book on another venue than the one this open adds to (see `recorded`). */
export interface OtherBooks {
  worstHf: number;
  assets: string[];
  unreadable: boolean;
}

/**
 * The lowest health factor among the account's OTHER books — every venue but the one the registry points `collateral`
 * at NOW (`currentFor`, per asset: a venue that is current for WETH and only previous for cbBTC is another book for a
 * cbBTC open), carrying more than dust and not a second read of a book already counted (`sameBookAs`). A previous venue
 * still owing is another book. `unreadable` when such a venue could not be read or its price is disputed. `null` with
 * no account read, or no other book owing.
 */
export function otherBooksFor(venues: VenueHealth | null | undefined, collateral: string): OtherBooks | null {
  if (!venues) return null;
  // RT-20261203-13: a venue read that failed returns an EMPTY list with a reason (`readVenueHealth`). Treating that as
  // "no other book" dropped the /new review's lower-loan sentence over a live loan; it is unreadable, not absent.
  if (venues.venues.length === 0 && venues.unreadableReason) return { worstHf: Number.NaN, assets: [], unreadable: true };
  let worst: { hf: number; assets: string[] } | null = null;
  let unreadable = false;
  for (const v of venues.venues) {
    if ((v.currentFor as string[]).includes(collateral)) continue; // the book this open adds to
    if (v.sameBookAs) continue;
    if (!v.readable || v.priceDisagreement || v.healthFactor === null) {
      unreadable = true;
      continue;
    }
    if (v.debtIsDust || !Number.isFinite(v.healthFactor)) continue;
    if (!worst || v.healthFactor < worst.hf) worst = { hf: v.healthFactor, assets: [...v.assets] };
  }
  if (unreadable) return { worstHf: Number.NaN, assets: [], unreadable: true };
  return worst ? { worstHf: worst.hf, assets: worst.assets, unreadable: false } : null;
}

export function deriveReview(
  state: WizardState,
  market: MarketRead,
  gate: GateView,
  forecast: ForecastView | null = null,
  /** The registry's entry floor as read from the deployment; the shared constant when unknown (demo). */
  floor: number = ENTRY_HF_FLOOR,
  /** The venue's entry guard refusal for this collateral (`entryRefusal(useEntryCheck(...))`), or null. */
  entryRefusal: string | null = null,
  /** Required for cbZEC: the lane, the registry switch, the B20 probes, the exact floor. Absent = cbZEC refused. */
  cbZec: CbZecReviewInput | null = null,
  /** D26: the deployment's switch over new liquidity positions; null = open (demo, or before the read). */
  lpEntries: { closed: boolean; reason: number } | null = null,
  /** Next up 132: the account's lowest book elsewhere (`otherBooksFor`); null = none, or no account read. */
  otherBooks: OtherBooks | null = null,
): ReviewDerivation | null {
  const r = market.reserves[state.collateral];
  const bounds = hfBoundsFor(market, state.collateral, floor);
  if (!r || !bounds) return null;
  const amount = amountNumber(state.amount);
  const problems: string[] = [];
  if (entryRefusal) problems.push(entryRefusal);
  if (amount <= 0) problems.push("Enter a collateral amount.");
  if (!(typeof state.entryHf === "number") || Number.isNaN(state.entryHf) || state.entryHf < 1) {
    problems.push("The health factor is not a readable number.");
  } else if (!Number.isFinite(state.entryHf)) {
    problems.push("Borrow nothing is the far end of the slider: with no loan there is nothing to deploy. Move it to borrow, or leave without opening a position.");
  } else if (state.entryHf < bounds.minHf - 1e-9) {
    problems.push(`A health factor of ${hfText(state.entryHf)} is under the lowest offered for ${state.collateral} today, ${hfText(bounds.minHf)} (${bindingPlain(bounds.binding, floor)}).`);
  }
  if (needsLowHfAcknowledgment(state.entryHf) && !state.lowHfAcknowledged) {
    problems.push(`Tick the second acknowledgment under the slider: a health factor under ${LOW_HF_TICK_BELOW.toFixed(2)} needs it.`);
  }
  if (needsHfAcknowledgment(state.entryHf) && !state.hfAcknowledged) {
    problems.push(`Tick the acknowledgment under the slider: you chose a health factor under the Sheltered mark of ${SHELTERED_MARK.hf.toFixed(2)}.`);
  }
  if (!Number.isFinite(r.priceUsd) || r.priceUsd <= 0) problems.push("Collateral price unreadable — refusing to size the borrow.");
  if (!Number.isFinite(market.usdcBorrowAprPct)) problems.push("USDC borrow rate unreadable.");
  if (!state.strategy) problems.push("Choose a strategy.");
  if (state.strategy?.kind === "lp" && lpEntries?.closed) problems.push(lpEntriesClosedLine(lpEntries.reason));
  if (!Number.isInteger(state.bandToleranceBps) || state.bandToleranceBps < 1 || state.bandToleranceBps > MAX_BAND_TOLERANCE_BPS) {
    problems.push(`Price tolerance must be between 0.01% and ${MAX_BAND_TOLERANCE_BPS / 100}%.`);
  }

  let loan = planLoan({
    collateralAmount: amount,
    collateralPriceUsd: r.priceUsd,
    liquidationThresholdBps: r.liquidationThresholdBps,
    entryHf: Number.isFinite(state.entryHf) && state.entryHf >= 1 ? state.entryHf : Number.POSITIVE_INFINITY,
    borrowAprPct: market.usdcBorrowAprPct,
  });
  // cbBTC / WETH (Next up 89): never more than 99 % of what the stop allows. A float sized right at the stop sits on the
  // chain's rounding boundary, and a price tick between the read and the block refuses it; Aave's app keeps the same 1 %.
  let cushioned = false;
  if (state.collateral !== "cbZEC" && loan.borrowUsdc > 0) {
    const cap = ((loan.collateralUsd * bounds.maxLtvBps) / 10_000) * (1 - AAVE_LIKE_CUSHION_BPS / 10_000);
    if (loan.borrowUsdc > cap) {
      cushioned = true;
      loan = planLoan({
        collateralAmount: amount,
        collateralPriceUsd: r.priceUsd,
        liquidationThresholdBps: r.liquidationThresholdBps,
        entryHf: entryHfForBorrow(cap, loan.collateralUsd, r.liquidationThresholdBps),
        borrowAprPct: market.usdcBorrowAprPct,
      });
      loan = { ...loan, borrowUsdc: cap, borrowCostUsdPerYear: (cap * market.usdcBorrowAprPct) / 100 };
    }
  }
  // cbZEC (MASTER-PLAN Next up 1): the gates, then the borrow sized in base units with the venue's own arithmetic
  // (answer b). The float loan above is replaced by the one the chain will see.
  let borrowAtomic: bigint | undefined;
  let hfAfter: number | undefined;
  let positionHf: number | undefined;
  const isCbZec = state.collateral === "cbZEC";
  if (isCbZec) {
    if (!cbZec) problems.push("Oilskin's cbZEC lending venue has not been read, so a cbZEC loan cannot be opened here.");
    else problems.push(...cbZecOpenProblems({ lane: cbZec.lane, registryEnabled: cbZec.registryEnabled, b20: cbZec.b20, strategy: state.strategy?.kind ?? null }));
    const lane = cbZec?.lane;
    let depositAtomic: bigint | null = null;
    try {
      depositAtomic = toAtomic(state.amount, COLLATERAL_ASSETS.cbZEC.decimals);
    } catch {
      depositAtomic = null;
    }
    if (lane?.status === "open" && cbZec?.floorWad !== undefined && depositAtomic !== null && amount > 0 && Number.isFinite(state.entryHf) && state.entryHf >= 1) {
      const sized = cbZecBorrowAtomic({
        depositAtomic,
        // Up to the micro-unit, so the HF signed for is never under the one chosen.
        targetHfWad: BigInt(Math.ceil(state.entryHf * 1e6)) * 10n ** 12n,
        floorWad: cbZec.floorWad,
        oraclePrice1e36: lane.oraclePrice1e36,
        lltvWad: lane.lltvWad,
        totalBorrowAssets: lane.totalBorrowAssets,
        totalBorrowShares: lane.totalBorrowShares,
        liquidityAtomic: lane.liquidityAtomic,
        borrowShares: lane.borrowShares,
        collateralAtomic: lane.collateralAtomic,
        healthFactorWad: lane.healthFactorWad,
      });
      if (!sized.ok) {
        problems.push(sized.reason);
      } else {
        borrowAtomic = sized.borrowAtomic;
        hfAfter = Number(sized.hfAfterWad) / 1e18;
        const borrowUsdc = Number(sized.borrowAtomic) / 1e6;
        loan = planLoan({
          collateralAmount: amount,
          collateralPriceUsd: r.priceUsd,
          liquidationThresholdBps: r.liquidationThresholdBps,
          entryHf: entryHfForBorrow(borrowUsdc, amount * r.priceUsd, r.liquidationThresholdBps),
          borrowAprPct: market.usdcBorrowAprPct,
        });
        // A top-up merges into the account's one Morpho position (review of b9c207c, S1): the health factor,
        // liquidation drop and rungs shown are the WHOLE position's, as the venue computes it after this borrow.
        if (lane.collateralAtomic > 0n || lane.borrowShares > 0n) {
          positionHf = hfAfter;
          loan = planLoan({
            collateralAmount: Number(lane.collateralAtomic + depositAtomic) / 10 ** COLLATERAL_ASSETS.cbZEC.decimals,
            collateralPriceUsd: r.priceUsd,
            liquidationThresholdBps: r.liquidationThresholdBps,
            entryHf: hfAfter,
            borrowAprPct: market.usdcBorrowAprPct,
          });
          // The second tick too (review of 3cb6ef4): the Borrow step asked it on min(slider, whole position); the review
          // must not let a whole position under 1.25 through when the slider sat above it.
          if (needsLowHfAcknowledgment(hfAfter) && !needsLowHfAcknowledgment(state.entryHf) && !state.lowHfAcknowledged) {
            problems.push(`With the cbZEC position this account already holds, the whole position opens at a health factor of ${hfText(hfAfter)}, under ${LOW_HF_TICK_BELOW.toFixed(2)}. Tick the second acknowledgment on the Borrow step.`);
          }
          if (needsHfAcknowledgment(hfAfter) && !needsHfAcknowledgment(state.entryHf) && !state.hfAcknowledged) {
            problems.push(`With the cbZEC position this account already holds, the whole position opens at a health factor of ${hfAfter.toFixed(2)}, under the Sheltered mark of ${SHELTERED_MARK.hf.toFixed(2)}. Tick the acknowledgment on the Borrow step, which names the whole position.`);
          }
        }
        loan = { ...loan, borrowUsdc, borrowCostUsdPerYear: (borrowUsdc * market.usdcBorrowAprPct) / 100 };
      }
    } else if (lane?.status === "open" && cbZec?.floorWad === undefined) {
      problems.push("The registry's entry floor was not read exactly, so a cbZEC borrow cannot be sized.");
    }
  }
  const supplyInterest = (loan.collateralUsd * r.supplyAprPct) / 100;
  const holdCostUsdPerYear = loan.borrowCostUsdPerYear - supplyInterest;
  // The liquidity hard-refusal (BUILD-PLAN-2026-09-12 §2 item 2): a borrow the pool cannot fund is
  // refused by name, from the same getReserveData words the rate came from.
  const usdc = market.reserves.USDC;
  // cbZEC's liquidity is checked in base units by cbZecBorrowAtomic, by name; this float check is Aave's.
  if (!isCbZec && usdc?.availableUnits !== undefined && loan.borrowUsdc > usdc.availableUnits) {
    problems.push(`The Aave USDC pool cannot fund this borrow right now: it holds ${fmtUsd(usdc.availableUnits, 0)} USDC to lend and this position would borrow ${fmtUsd(loan.borrowUsdc, 0)}.`);
  }

  let verdict: GateEntry | null = null;
  let cell: ForecastCell | null = null;
  let lpParams: LpParams | null = null;
  let yieldPlan: YieldPlan | null = null;
  let gateOk = true;
  if (state.strategy?.kind === "lp") {
    const chosen = state.strategy.entry;
    // The chosen entry is priced from the forecast cell when the view carries it (live or demo), else
    // from the gate verdict, else from the entry the user picked — never blocked for not clearing.
    cell = forecast ? (findCell(forecast, { ...chosen, collateral: state.collateral }) ?? null) : null;
    const live = findVerdict(gate, { ...chosen, collateral: state.collateral }) ?? (chosen.collateral === state.collateral ? chosen : null);
    verdict = live;
    gateOk = !!live && live.qualifies;
    if (!live) problems.push("The chosen pool has no forecast for this collateral.");
    // The forecast's SAFETY refusals are problems; its verdict on profitability is not.
    for (const refusal of cell?.refusals ?? []) problems.push(refusalPlain(refusal));
    if (live) {
      lpParams = { ...presetToLpParams(live.preset, live.pool.pairClass), rangeWidthBps: live.rangeWidthBps, rebalanceDelayHours: live.rebalanceDelayHours || presetToLpParams(live.preset).rebalanceDelayHours };
      if (state.customWidthBps !== null) lpParams.rangeWidthBps = state.customWidthBps;
      if (state.customDelayHours !== null) lpParams.rebalanceDelayHours = state.customDelayHours;
      for (const err of validateLpParams(lpParams)) problems.push(err);
      if (live.emissionsGrossPct !== null && live.emissionsNetPct !== null && live.emissionsRealizedPct !== null && live.dragPct !== null && live.lpNetPct !== null) {
        yieldPlan = planYield({
          borrowUsdc: loan.borrowUsdc,
          collateralUsd: loan.collateralUsd,
          borrowAprPct: market.usdcBorrowAprPct,
          supplyAprPct: r.supplyAprPct,
          emissionsGrossPct: live.emissionsGrossPct,
          emissionsNetPct: live.emissionsNetPct,
          emissionsRealizedPct: live.emissionsRealizedPct,
          dragPct: live.dragPct,
          lpNetPct: live.lpNetPct,
          engineFeeBps: gate.engineFeeBps,
        });
      }
    }
  }

  // Next up 132: the ladder the chain will record when another book is lower than this position.
  let recorded: ReviewDerivation["recorded"];
  const thisHf = positionHf ?? loan.entryHf;
  const keeperClause = state.keeperProtection ? "While its permission is live, the keeper protects" : "With no keeper permission, nobody acts; a keeper would protect";
  if (otherBooks?.unreadable) {
    recorded = {
      unreadable: true,
      text: `A loan on this account could not be read. ${keeperClause} the whole account with one ladder taken from its lowest loan, so that ladder may start lower than the one shown here.`,
    };
  } else if (otherBooks && Number.isFinite(thisHf) && otherBooks.worstHf < thisHf - 1e-6) {
    // The keeper's own rule (`resolveLadder` → `ladderForRecorded`): never throws, and gives the floor's ladder for a
    // record under the ladder minimum — a loan already under HF 1 included (review of feb23e0).
    const ladder = ladderForRecorded(otherBooks.worstHf).ladder;
    const own = ladderForRecorded(thisHf).ladder;
    // Only the rungs that ACT matter: above the 2.0 cap the ladders differ in the warn message alone (review of feb23e0).
    const acting = (l: readonly { hf: number; action: string }[]) => l.filter((x) => x.action !== "notify").map((x) => x.hf);
    const same = JSON.stringify(acting(ladder)) === JSON.stringify(acting(own));
    if (!same) {
      const rungs = ladder.map((rung) => ({ rung, priceUsd: r.priceUsd * (rung.hf / thisHf), dropPct: 100 * (1 - rung.hf / thisHf) }));
      const first = rungs[0]!;
      const last = rungs[rungs.length - 1]!;
      const who = otherBooks.assets.join(" / ");
      const lowHf = otherBooks.worstHf;
      const under = lowHf < MIN_LADDER_ENTRY_HF;
      const passed = ladder.filter((x) => lowHf < x.hf);
      recorded = {
        unreadable: false,
        hf: lowHf,
        assets: otherBooks.assets,
        rungs,
        text:
          `This account's ${who} loan is at a health factor of ${lowHf.toFixed(2)}, lower than this position's ${thisHf.toFixed(2)}. ` +
          `${keeperClause} the whole account with one ladder taken from its lowest loan` +
          (under ? `, which is already under ${MIN_LADDER_ENTRY_HF.toFixed(2)}, so it is the floor's ladder` : `, so this position gets the ladder for ${lowHf.toFixed(2)}`) +
          (passed.length ? `, and that loan is already past ${passed.length === ladder.length ? "every step" : `its ${passed.map((x) => x.label.toLowerCase()).join(", ")} step${passed.length === 1 ? "" : "s"}`}` : "") +
          `. For this position alone its first step comes at HF ${first.rung.hf.toFixed(2)} (${state.collateral} −${first.dropPct.toFixed(1)}%) and its last at ${last.rung.hf.toFixed(2)} (−${last.dropPct.toFixed(1)}%), later than its own ladder would act.`,
      };
    }
  }

  return {
    asset: COLLATERAL_ASSETS[state.collateral],
    amount,
    priceUsd: r.priceUsd,
    liquidationThresholdBps: r.liquidationThresholdBps,
    supplyAprPct: r.supplyAprPct,
    bounds,
    loan,
    borrowAprPct: market.usdcBorrowAprPct,
    verdict,
    cell,
    lpParams,
    yieldPlan,
    gateOk,
    holdCostUsdPerYear,
    customWidth: !!verdict && !!lpParams && lpParams.rangeWidthBps !== verdict.rangeWidthBps,
    cushioned,
    ...(borrowAtomic !== undefined ? { borrowAtomic } : {}),
    ...(hfAfter !== undefined ? { hfAfter } : {}),
    ...(positionHf !== undefined ? { positionHf } : {}),
    ...(recorded ? { recorded } : {}),
    problems,
  };
}
