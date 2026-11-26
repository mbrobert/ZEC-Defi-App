/**
 * The Solana open, planned in the browser from the yield service's view of Kamino (lib/solana/yield.ts) and the
 * shared identity (BUILD-PLAN-2026-09-12 §2b): debt = collateral × LT ÷ HF. Kamino's own 40 % LTV cap binds every
 * position at HF ≥ LT ÷ LTV = 1.625, above the registry floor, so the slider's lowest offered HF is the cap's and the
 * screen says so. Pure: no wallet, no RPC.
 */
import { ENTRY_HF_FLOOR, HF_MARKS, ladderFor, MIN_LADDER_ENTRY_HF, type HfRung } from "@zyo/shared";
import type { SolanaBorrowView } from "./yield";
import type { SolanaPosition } from "./reads";

/** The five screens (SOLANA-ARCHITECTURE.md §8): one decision each. */
export const SOLANA_WIZARD_STEPS = ["ZEC", "Amount", "Health factor", "USDC", "Review", "Sign"] as const;

export type SolanaBinding = "venue_max_ltv" | "entry_hf_floor";
export interface SolanaHfMark {
  id: "sheltered" | "expert";
  hf: number;
  label: string;
  offered: boolean;
  why: string | null;
}
export interface SolanaHfBounds {
  /** The lowest entry HF offered — the slider's right-hand stop — and what put it there. */
  minHf: number;
  binding: SolanaBinding;
  ltBps: number;
  ltvCapBps: number;
  floor: number;
  marks: SolanaHfMark[];
}

export function solanaBindingWords(b: SolanaBinding, floor: number): string {
  return b === "venue_max_ltv" ? "Kamino's own 40 % loan-to-value cap for ZEC" : `the entry floor of ${floor.toFixed(2)}`;
}

/** Bounds from the LIVE reserve numbers the view carries; null when it carries none (unreadable, refused). */
/**
 * How far under Kamino's LTV cap the lowest offered health factor sits, in basis points of HF. Found on localnet
 * 2026-09-20 by the signed-path test (`web/test/localnet/open.test.ts`): a borrow planned at EXACTLY the cap's HF
 * (LT ÷ cap = 1.625) is refused by Kamino itself — klend's `BorrowTooLarge` — because its allowed borrow value is
 * computed from the obligation's own valuation (cTokens × the reserve's exchange rate, at its oracle prices) and
 * lands a hair under the plan's. A quarter of a percent clears it, and is what the localnet specs have always
 * borrowed at ("Kamino's 40 % cap → HF 1.629"). The slider's "most Kamino allows" is therefore 1.629, not 1.625.
 */
export const VENUE_CAP_MARGIN_BPS = 25;
export function solanaHfBounds(view: Pick<SolanaBorrowView, "liquidationThresholdBps" | "ltvCapBps" | "entryHfFloor">, floor: number = view.entryHfFloor || ENTRY_HF_FLOOR): SolanaHfBounds | null {
  const lt = view.liquidationThresholdBps;
  const cap = view.ltvCapBps;
  if (lt === null || cap === null || !(lt > 0) || !(cap > 0)) return null;
  const hfAtCap = Math.round((lt / cap) * (1 + VENUE_CAP_MARGIN_BPS / 10_000) * 1000) / 1000;
  const binding: SolanaBinding = hfAtCap > floor ? "venue_max_ltv" : "entry_hf_floor";
  const minHf = Math.max(hfAtCap, floor);
  const marks: SolanaHfMark[] = HF_MARKS.map((m) => {
    const offered = m.hf >= minHf - 1e-9;
    return { id: m.id, hf: m.hf, label: m.label, offered, why: offered ? null : `${m.label} (${m.hf.toFixed(2)}) is under the lowest health factor offered for ZEC on Kamino, ${minHf.toFixed(3)} — ${solanaBindingWords(binding, floor)}.` };
  });
  return { minHf, binding, ltBps: lt, ltvCapBps: cap, floor, marks };
}

export function clampSolanaHf(hf: number, b: SolanaHfBounds): number {
  if (!Number.isFinite(hf)) return hf;
  return hf < b.minHf ? b.minHf : hf;
}
/** The HF a typed borrow means; +∞ for no borrow. */
export function solanaHfForBorrow(borrowUsdc: number, collateralUsd: number, ltBps: number, usdcPriceUsd: number = 1): number {
  if (!(borrowUsdc > 0) || !(collateralUsd > 0)) return Number.POSITIVE_INFINITY;
  return (collateralUsd * ltBps) / 10_000 / (borrowUsdc * usdcPriceUsd);
}

export const toUnits = (x: number, decimals: number): bigint => BigInt(Math.round(x * 10 ** decimals));
export const fromUnits = (u: bigint, decimals: number): number => Number(u) / 10 ** decimals;

export interface SolanaOpenPlan {
  collateralZec: number;
  collateralUnits: bigint;
  collateralUsd: number;
  entryHf: number;
  /** USDC to borrow (0 when the HF is +∞). */
  borrowUsdc: number;
  borrowUnits: bigint;
  ltvBps: number;
  liquidationPriceUsd: number | null;
  drawdownPct: number | null;
  rungs: readonly HfRung[];
  ladderOk: boolean;
  /** Whether the pool can lend this much right now (the view's maxFundable). */
  fundable: boolean;
  zecPriceUsd: number;
  ltBps: number;
}

/** The plan at a chosen HF. Null when the view carries no price or threshold (nothing can be planned from nothing). */
export function planSolanaOpen(i: { collateralZec: number; entryHf: number; view: SolanaBorrowView }): SolanaOpenPlan | null {
  const { view } = i;
  if (view.zecPriceUsd === null || view.liquidationThresholdBps === null || !(i.collateralZec > 0)) return null;
  const price = view.zecPriceUsd;
  const usdcPrice = view.usdcPriceUsd ?? 1;
  const collateralUsd = i.collateralZec * price;
  const finite = Number.isFinite(i.entryHf) && i.entryHf >= 1;
  const debtUsd = finite ? (collateralUsd * view.liquidationThresholdBps) / 10_000 / i.entryHf : 0;
  const borrowUsdc = finite ? Math.floor((debtUsd / usdcPrice) * 100) / 100 : 0;
  const rungs = finite ? ladderFor(Math.max(i.entryHf, MIN_LADDER_ENTRY_HF)) : ladderFor(MIN_LADDER_ENTRY_HF);
  return {
    collateralZec: i.collateralZec,
    collateralUnits: toUnits(i.collateralZec, 8),
    collateralUsd,
    entryHf: i.entryHf,
    borrowUsdc,
    borrowUnits: toUnits(borrowUsdc, 6),
    ltvBps: borrowUsdc > 0 ? Math.round(((borrowUsdc * usdcPrice) / collateralUsd) * 10_000) : 0,
    liquidationPriceUsd: borrowUsdc > 0 ? (borrowUsdc * usdcPrice) / ((i.collateralZec * view.liquidationThresholdBps) / 10_000) : null,
    drawdownPct: finite ? 100 * (1 - 1 / i.entryHf) : null,
    rungs,
    ladderOk: finite && i.entryHf >= MIN_LADDER_ENTRY_HF,
    fundable: view.maxFundableUsdc === null ? false : borrowUsdc <= view.maxFundableUsdc + 1e-9,
    zecPriceUsd: price,
    ltBps: view.liquidationThresholdBps,
  };
}

/**
 * The keeper grant the wizard proposes: 30 days, per-day budgets sized to THIS position (the whole debt may be
 * repaid, the whole collateral may be sold in an emergency — the founder's decision 1), a 2 % allowance under the
 * Scope-priced floor for a sale, every rung. Oilskin's defaults, shown before signing and revocable at any time.
 */
export const SOLANA_GRANT = { expiryDays: 30, periodSecs: 86_400n, maxSellSlippageBps: 200, allowedRungs: 0b1111 } as const;
export interface SolanaGrantPlan {
  expiryTs: bigint;
  periodSecs: bigint;
  repayUsdcPerPeriod: bigint;
  sellZecPerPeriod: bigint;
  maxSellSlippageBps: number;
  allowedRungs: number;
}
/**
 * The one choice the owner has inside the grant. Founder's decision 1 (2026-09-12): the keeper MAY sell collateral,
 * on by default. Advanced mode may turn it off, which sets the grant's sell budget to zero — the program then refuses
 * any sale on chain (`sell_zec > 0` with `sell_zec_per_period == 0`), and rungs 3 and 4 cannot act beyond idle USDC.
 */
export interface SolanaGrantChoice {
  keeperMaySell: boolean;
}
export const DEFAULT_GRANT_CHOICE: SolanaGrantChoice = { keeperMaySell: true };
/**
 * The position an EXISTING account already holds, read on chain before the open (`readSolanaPosition`: the accrued
 * debt and the deposited collateral). A grant REPLACES the keeper's budgets (`grant.rs`, init_if_needed), so a
 * returning account's grant must be sized from this plus the open, never from the open alone (RT-20261124-21; the
 * same rule as Base's AUDIT-2026-11-22 FS-4: the new sizing wins, an outdated larger line is not re-signed).
 */
export interface SolanaExistingPosition {
  debtUsdcUnits: bigint;
  collateralZecUnits: bigint;
  /**
   * The keeper's grant that is live now, if any (`existingFromPosition`). A re-grant inside the live grant's period
   * CARRIES its spent counters forward (`grant.rs`), and the keeper may only use per-period − spent, so the new
   * budgets add what was already spent; without that, a top-up on a day the keeper already acted leaves it almost
   * nothing for the rest of the day (fresh-eyes review of RT-20261124-21, High).
   */
  liveGrant?: { repaySpentUnits: bigint; sellSpentUnits: bigint; sellZecPerPeriod: bigint } | null;
}
/**
 * What an existing account holds, from its on-chain read, at chain time `nowS`. The live grant is the one `grant.rs`
 * would carry: same epoch as the account, not expired, period not rolled. Its spent counts only while it carries.
 */
export function existingFromPosition(
  p: Pick<SolanaPosition, "exists" | "user" | "grant" | "debtUsdcAccruedUnits" | "collateralZecUnits">,
  nowS: number
): SolanaExistingPosition | undefined {
  if (!p.exists) return undefined;
  const g = p.grant;
  const now = BigInt(Math.floor(nowS));
  const live = !!g && !!p.user && g.version !== 0 && g.epoch === p.user.grantEpoch && g.expiryTs > now;
  const carries = live && now < g!.periodStartTs + g!.periodSecs;
  return {
    debtUsdcUnits: p.debtUsdcAccruedUnits,
    collateralZecUnits: p.collateralZecUnits,
    liveGrant: live
      ? { repaySpentUnits: carries ? g!.repayUsdcSpent : 0n, sellSpentUnits: carries ? g!.sellZecSpent : 0n, sellZecPerPeriod: g!.sellZecPerPeriod }
      : null,
  };
}
/** A returning account's open would sign a grant, but the position it already holds was not read. */
export class SolanaGrantUnsizedError extends Error {
  constructor() {
    super(GRANT_UNSIZED_WORDS);
    this.name = "SolanaGrantUnsizedError";
  }
}
const GRANT_UNSIZED_WORDS =
  "Oilskin could not read your current position, so it cannot size the keeper's permission for the whole loan, and a permission sized for this deposit alone would replace the one protecting what you already hold. Nothing was signed. Try again in a minute.";
/** The whole position after the open: what the grant's budgets cover. `existing` absent = a first open. */
function afterOpen(plan: SolanaOpenPlan, existing?: SolanaExistingPosition): { debtUnits: bigint; collateralUnits: bigint; repaySpent: bigint; sellSpent: bigint } {
  return {
    debtUnits: (existing?.debtUsdcUnits ?? 0n) + plan.borrowUnits,
    collateralUnits: (existing?.collateralZecUnits ?? 0n) + plan.collateralUnits,
    repaySpent: existing?.liveGrant?.repaySpentUnits ?? 0n,
    sellSpent: existing?.liveGrant?.sellSpentUnits ?? 0n,
  };
}
export function grantParamsFor(
  plan: SolanaOpenPlan,
  nowS: number,
  choice: SolanaGrantChoice = DEFAULT_GRANT_CHOICE,
  existing?: SolanaExistingPosition
): SolanaGrantPlan {
  const after = afterOpen(plan, existing);
  return {
    expiryTs: BigInt(nowS + SOLANA_GRANT.expiryDays * 86_400),
    periodSecs: SOLANA_GRANT.periodSecs,
    // the whole position after the open, plus what the carried period has already spent (so the REMAINING room is the whole position)
    repayUsdcPerPeriod: after.debtUnits + after.repaySpent,
    sellZecPerPeriod: choice.keeperMaySell ? after.collateralUnits + after.sellSpent : 0n,
    maxSellSlippageBps: SOLANA_GRANT.maxSellSlippageBps,
    allowedRungs: SOLANA_GRANT.allowedRungs,
  };
}

export type OpenStepId = "init" | "deposit" | "borrow" | "grant";
export interface OpenStep {
  id: OpenStepId;
  title: string;
  sentence: string;
}
/** One wallet prompt per step; each introduced by one plain sentence. Separate transactions: together they exceed Solana's size limit. */
export function openSteps(
  plan: SolanaOpenPlan,
  o: { accountExists: boolean; keeperConfigured: boolean; keeperMaySell?: boolean; existing?: SolanaExistingPosition }
): OpenStep[] {
  const maySell = o.keeperMaySell ?? DEFAULT_GRANT_CHOICE.keeperMaySell;
  const steps: OpenStep[] = [];
  if (!o.accountExists) steps.push({ id: "init", title: "Create your Oilskin account", sentence: "Creates an account on Solana that only your wallet controls, with its own ZEC and USDC token accounts and a Kamino borrowing position owned by that account. One-time, refundable rent only." });
  steps.push({ id: "deposit", title: `Deposit ${plan.collateralZec} ZEC`, sentence: `Moves ${plan.collateralZec} ZEC from your wallet into your Oilskin account and on into Kamino as collateral.` });
  if (plan.borrowUsdc > 0) steps.push({ id: "borrow", title: `Borrow ${plan.borrowUsdc.toFixed(2)} USDC`, sentence: `Borrows ${plan.borrowUsdc.toFixed(2)} USDC from Kamino into your Oilskin account at a health factor of ${plan.entryHf.toFixed(2)}. The program refuses if the result would be under the entry floor.` });
  if (o.keeperConfigured && plan.borrowUsdc > 0) {
    // RT-20261124-21: on a returning account the grant replaces the live one, so its budgets are the whole position
    // after this open, and without the position read there is nothing honest to show (the open refuses too).
    if (o.accountExists && !o.existing) {
      steps.push({ id: "grant", title: "Allow the keeper to protect this position", sentence: GRANT_UNSIZED_WORDS });
      return steps;
    }
    const after = afterOpen(plan, o.existing);
    const repay = fromUnits(after.debtUnits, 6).toFixed(2);
    const sell = fromUnits(after.collateralUnits, 8);
    const live = o.existing?.liveGrant ?? null;
    const used = after.repaySpent > 0n || after.sellSpent > 0n
      ? ` What the keeper already used today (${fromUnits(after.repaySpent, 6).toFixed(2)} USDC, ${fromUnits(after.sellSpent, 8)} ZEC) stays counted until today's period ends, so the signed daily limit is that much higher and the room left is the whole position.`
      : "";
    const replaces = live
      ? ` This replaces your current keeper permission: its budgets cover your whole loan and collateral after this deposit, not this deposit alone.${used}`
      : o.accountExists
        ? " You have no keeper permission in force now; this creates one for your whole loan and collateral after this deposit."
        : "";
    const sellTurnsOn = live && live.sellZecPerPeriod === 0n && maySell ? " Your current permission does not let the keeper sell your ZEC; this one does." : "";
    steps.push({
      id: "grant",
      title: "Allow the keeper to protect this position",
      sentence: maySell
        ? `Lets the Oilskin keeper repay up to ${repay} USDC and, if liquidation threatens, sell up to ${sell} ZEC per day at no worse than 2 % under Kamino's oracle price, for 30 days. You can revoke it at any time; the program checks every action against these limits.${replaces}${sellTurnsOn}`
        : `Lets the Oilskin keeper repay up to ${repay} USDC per day from your account's idle USDC, for 30 days, and nothing else: its sell budget is zero, so it may not sell your ZEC and the program refuses any sale. A fall that idle USDC cannot answer is yours to answer. You can revoke or change it at any time.${replaces}`,
    });
  }
  return steps;
}
