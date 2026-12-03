/**
 * The Solana open, planned in the browser from the yield service's view of Kamino (lib/solana/yield.ts) and the
 * shared identity (BUILD-PLAN-2026-09-12 §2b): debt = collateral × LT ÷ HF. Kamino's own 40 % LTV cap binds every
 * position at HF ≥ LT ÷ LTV = 1.625, above the registry floor, so the slider's lowest offered HF is the cap's and the
 * screen says so. Pure: no wallet, no RPC.
 */
import { ENTRY_HF_FLOOR, HF_MARKS, ladderFor, MIN_LADDER_ENTRY_HF, type HfRung } from "@zyo/shared";
import type { SolanaBorrowView } from "./yield";
import type { SolanaPosition } from "./reads";
import type { Mode } from "../mode";
import { needsHfAcknowledgment, SHELTERED_MARK } from "../wizard";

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

/**
 * The whole account after an open (Next up 19): Kamino liquidates, and `borrow.rs` checks the entry floor against, the
 * COMBINED obligation — what the account already holds plus this open — not the slice the slider sized. Kamino's own
 * health: collateral × price × liquidation threshold ÷ debt. `null` for a first open or an empty account, where the
 * slice IS the account and the slice's numbers say it all.
 */
export interface AccountAfterOpen {
  hf: number;
  liquidationPriceUsd: number | null;
  /** How far ZEC may fall before liquidation; ≤ 0 when the loan can already be liquidated. */
  drawdownPct: number;
  /** Debt over collateral value, what `borrow.rs` holds to the offered loan-to-value cap. */
  ltvBps: number;
  /** The keeper's ladder for this loan: `borrow.rs` records the WHOLE loan's HF as the entry the rungs derive from. */
  rungs: readonly HfRung[] | null;
}
export function accountAfterOpen(
  plan: Pick<SolanaOpenPlan, "collateralZec" | "borrowUsdc" | "zecPriceUsd" | "ltBps">,
  existing: Pick<SolanaExistingPosition, "debtUsdcUnits" | "collateralZecUnits"> | undefined,
  usdcPriceUsd = 1
): AccountAfterOpen | null {
  if (!existing || (existing.debtUsdcUnits === 0n && existing.collateralZecUnits === 0n)) return null;
  const coll = fromUnits(existing.collateralZecUnits, 8) + plan.collateralZec;
  const debtUsd = (fromUnits(existing.debtUsdcUnits, 6) + plan.borrowUsdc) * usdcPriceUsd;
  if (!(debtUsd > 0)) return { hf: Number.POSITIVE_INFINITY, liquidationPriceUsd: null, drawdownPct: 100, ltvBps: 0, rungs: null };
  const weighted = (coll * plan.ltBps) / 10_000;
  const hf = (weighted * plan.zecPriceUsd) / debtUsd;
  const collUsd = coll * plan.zecPriceUsd;
  return {
    hf,
    liquidationPriceUsd: weighted > 0 ? debtUsd / weighted : null,
    drawdownPct: 100 * (1 - 1 / hf),
    ltvBps: collUsd > 0 ? Math.round((debtUsd / collUsd) * 10_000) : Number.POSITIVE_INFINITY,
    rungs: ladderFor(Math.max(hf, MIN_LADDER_ENTRY_HF)),
  };
}
/** The health factor the "under Sheltered" acknowledgment is asked about: the lower of this open's and the whole loan's. */
export function hfForAcknowledgment(entryHf: number, account: AccountAfterOpen | null | undefined): number {
  return account ? Math.min(entryHf, account.hf) : entryHf;
}
/**
 * The "under Sheltered" tick, re-checked at the review (backfill review of afca338, M-1): the whole loan can first be
 * known there — a position read that failed at the health-factor step and was retried, or the "review again" bounce —
 * and a loan under Sheltered must not reach signing unticked. Null when no tick is needed or it was given.
 */
export function hfAcknowledgmentProblem(entryHf: number, account: AccountAfterOpen | null | undefined, acknowledged: boolean): string | null {
  if (acknowledged || !needsHfAcknowledgment(hfForAcknowledgment(entryHf, account))) return null;
  return `Counting what you already owe, your whole loan would be under the Sheltered health factor of ${SHELTERED_MARK.hf.toFixed(2)}. Go back to the health factor step and tick that you accept the risk before you sign.`;
}
/**
 * The borrow the program will refuse, said before anything is signed (review of Next up 19): `borrow.rs` checks the
 * WHOLE loan after the borrow against the entry floor (`EntryHfTooLow`) and the offered loan-to-value cap
 * (`LtvAboveOffer`). Signed anyway, the init, deposit and grant would land and the borrow would not.
 */
export function accountOpenProblem(account: AccountAfterOpen | null | undefined, view: Pick<SolanaBorrowView, "entryHfFloor" | "ltvCapBps">, borrows: boolean): string | null {
  if (!account || !borrows) return null;
  // `borrow.rs` enforces the shared floor (generated `ENTRY_HF_FLOOR_BPS`): a lower floor from the service must never
  // pass a borrow the program refuses (backfill review of afca338, L-3).
  const floor = Math.max(view.entryHfFloor || 0, ENTRY_HF_FLOOR);
  if (account.hf <= 1) return "Your loan on Solana can already be liquidated at today's price, so Oilskin will not add to it. Repay some of it or add ZEC first, from the Solana page.";
  if (account.hf < floor) return `Counting what you already owe, your whole loan would be at a health factor of ${account.hf.toFixed(2)}, under the ${floor.toFixed(2)} entry floor, and the program would refuse the borrow. Borrow less, or deposit without borrowing.`;
  const cap = view.ltvCapBps;
  if (cap !== null && cap > 0 && account.ltvBps > cap) return `Counting what you already owe, your whole loan would be ${(account.ltvBps / 100).toFixed(1)} % of your collateral's value, over the ${(cap / 100).toFixed(1)} % Kamino offers, and the program would refuse the borrow. Borrow less, or deposit without borrowing.`;
  return null;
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
/**
 * How far below the loan a live grant's repay budget may sit before the dashboard offers to re-size it: debt grows by
 * its interest every second, so a grant sized at the open falls a little short at once; the tolerance keeps ordinary
 * interest growth from prompting a new signature, and a real shortfall (a top-up without a grant, a lost grant step)
 * from going unsaid. A UI threshold, not a market fact: the program checks every keeper action against the signed
 * budgets whatever this says.
 */
export const GRANT_SHORT_TOLERANCE_BPS = 100n;
/**
 * Whether the keeper's permission falls short of the whole position (Next up 18, the dashboard's "Resize protection"):
 * a loan with no live grant, or a live grant whose per-period repay budget is under the loan by more than the
 * tolerance, or (when it may sell) whose sell budget is under the collateral by more than it.
 */
export function protectionShort(p: Pick<SolanaPosition, "exists" | "user" | "grant" | "debtUsdcAccruedUnits" | "collateralZecUnits">, nowS: number): boolean {
  if (!p.exists || p.debtUsdcAccruedUnits === 0n) return false;
  // A grant the owner revoked with revoke-all (its epoch is behind the account's) is their decision, not a shortfall.
  if (p.grant && p.user && p.grant.version !== 0 && p.grant.epoch < p.user.grantEpoch) return false;
  if (!existingFromPosition(p, nowS)?.liveGrant) return true;
  const g = p.grant!;
  const under = (budget: bigint, whole: bigint) => budget * 10_000n < whole * (10_000n - GRANT_SHORT_TOLERANCE_BPS);
  return under(g.repayUsdcPerPeriod, p.debtUsdcAccruedUnits) || (g.sellZecPerPeriod > 0n && under(g.sellZecPerPeriod, p.collateralZecUnits));
}
/**
 * Whether the keeper may sell, for a grant the owner is about to sign (Next up 18b: one rule for the open wizard and the
 * dashboard's "Resize protection"). Advanced mode is the owner's explicit choice; Simple mode keeps an earlier "no
 * selling" and otherwise takes Oilskin's default (selling allowed) — a choice made in Advanced and then switched away
 * from is not carried into Simple.
 */
/**
 * The owner's earlier "no selling" (RT-20261128-11: one reading for every page): a grant record that was signed
 * (`version` not 0) with a zero sell budget, live or lapsed. A "no" holds after its grant lapsed — a resize or a
 * top-up never turns selling on by itself; the owner turns it on in Advanced mode.
 */
/**
 * RT-20261128-2: the most debt the owner signs for after a borrow — the debt read at signing, the borrow, and a slack for
 * the interest that accrues before it lands. The founder's numbers (2026-11-29): 0.1 % of the debt read (the accrual
 * tolerance `positionMoved` already uses), at least 1 USDC, and always strictly under the borrow itself (review: a
 * duplicate smaller than the slack would otherwise still land) — so the debt after two of them always exceeds the
 * bound. The program refuses a borrow that leaves more (`DebtAboveExpected`), so a duplicate fails on chain whatever
 * the page's RPC said; a dust borrow on a very large loan may be refused for interest (a refusal, never a loss).
 */
export const BORROW_BOUND_SLACK_BPS = 10n;
export const BORROW_BOUND_SLACK_FLOOR_UNITS = 1_000_000n;
export function borrowDebtBound(debtBeforeUnits: bigint, borrowUnits: bigint): bigint {
  const pct = (debtBeforeUnits * BORROW_BOUND_SLACK_BPS + 9_999n) / 10_000n;
  const wanted = pct > BORROW_BOUND_SLACK_FLOOR_UNITS ? pct : BORROW_BOUND_SLACK_FLOOR_UNITS;
  const cap = borrowUnits > 0n ? borrowUnits - 1n : 0n;
  return debtBeforeUnits + borrowUnits + (wanted < cap ? wanted : cap);
}

export function priorNoSellOf(p: { grant?: { version: number; sellZecPerPeriod: bigint } | null } | null | undefined): boolean {
  const g = p?.grant;
  return !!g && g.version !== 0 && g.sellZecPerPeriod === 0n;
}

export function keeperMaySellFor(o: { productMode: Mode; chosen: boolean; priorNoSell: boolean }): boolean {
  return o.productMode === "advanced" ? o.chosen : !o.priorNoSell;
}

/**
 * The dashboard's grant-only offer (Next up 18 / 18b): null when the permission already covers the loan; otherwise the
 * sentence the card shows and the choice and position the grant signs, all from one call, so what is shown is what is
 * signed. `keeperMaySell` comes from `keeperMaySellFor`.
 */
export function resizeOffer(
  p: Pick<SolanaPosition, "exists" | "user" | "grant" | "debtUsdcAccruedUnits" | "collateralZecUnits">,
  nowS: number,
  keeperMaySell: boolean
): { sentence: string; keeperMaySell: boolean; existing: SolanaExistingPosition } | null {
  const existing = p.exists ? existingFromPosition(p, nowS) : undefined;
  if (!existing || !protectionShort(p, nowS)) return null;
  return { sentence: grantStep(NOTHING_ADDED, { accountExists: true, existing, keeperMaySell, now: true }).sentence, keeperMaySell, existing };
}

/**
 * A refusal before anything of the open was sent, after which the owner must look at the numbers again (second
 * review of Next up 18): the page clears the open and returns to the review with this message, rather than leaving the
 * owner on the sign step with no way back.
 */
export class SolanaReviewAgainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaReviewAgainError";
  }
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
/** What an open still adds to the position: the plan's two amounts, or what is left of them on a resume. */
export type OpenAmounts = Pick<SolanaOpenPlan, "collateralUnits" | "borrowUnits">;
/** Nothing added: the grant-only action sizes the keeper's permission from the position as it stands. */
export const NOTHING_ADDED: OpenAmounts = { collateralUnits: 0n, borrowUnits: 0n };
/**
 * What is left of an open once some of its steps landed (Next up 18): a landed deposit adds no more collateral, a
 * landed borrow no more debt. With the position read AFTER those steps as `existing`, `grantParamsFor` then sizes the
 * grant for the whole position, and never counts a landed step twice.
 */
export function remainingPlan(plan: OpenAmounts, landed: ReadonlySet<OpenStepId>): OpenAmounts {
  return { collateralUnits: landed.has("deposit") ? 0n : plan.collateralUnits, borrowUnits: landed.has("borrow") ? 0n : plan.borrowUnits };
}
/**
 * The position a resume expects to find: what the review was sized from, plus what this open's landed steps added
 * (Next up 18). The page compares the fresh read with this — not with a re-read the last refusal left behind — so a
 * position that moved some other way (a keeper action, another tab) is still refused before any prompt.
 */
export function expectedAfterLanded(baseline: SolanaExistingPosition | undefined, plan: OpenAmounts, landed: ReadonlySet<OpenStepId>): SolanaExistingPosition | undefined {
  if (landed.size === 0) return baseline;
  return {
    debtUsdcUnits: (baseline?.debtUsdcUnits ?? 0n) + (landed.has("borrow") ? plan.borrowUnits : 0n),
    collateralZecUnits: (baseline?.collateralZecUnits ?? 0n) + (landed.has("deposit") ? plan.collateralUnits : 0n),
    liveGrant: baseline?.liveGrant ?? null,
  };
}
/**
 * True when the position read at signing differs from the one the review showed in a way that changes the grant: the
 * account appearing or going, collateral or a live grant changing, the carried spend changing, or the debt moving by
 * more than 0.1 % (accrued interest alone moves it a little every slot).
 */
export function positionMoved(shown: SolanaExistingPosition | undefined, now: SolanaExistingPosition | undefined): boolean {
  if (!shown || !now) return !!shown !== !!now;
  if (shown.collateralZecUnits !== now.collateralZecUnits) return true;
  const a = shown.liveGrant ?? null;
  const b = now.liveGrant ?? null;
  if (!a !== !b) return true;
  if (a && b && (a.repaySpentUnits !== b.repaySpentUnits || a.sellSpentUnits !== b.sellSpentUnits || a.sellZecPerPeriod !== b.sellZecPerPeriod)) return true;
  const d = shown.debtUsdcUnits > now.debtUsdcUnits ? shown.debtUsdcUnits - now.debtUsdcUnits : now.debtUsdcUnits - shown.debtUsdcUnits;
  return d * 1000n > (shown.debtUsdcUnits > 0n ? shown.debtUsdcUnits : 1n);
}
/**
 * What a resume continues from, once the position is read (RT-20261128-2). `maybeSent` is the step whose send threw
 * and can no longer land (its blockhash ran out); it has no signature, so the position is the only evidence. The rule
 * is one-sided on purpose (second fresh-eyes review): the step counts as NOT landed only when the position is exactly
 * what the steps that landed leave — a borrow's debt compared strictly, since `positionMoved` lets 0.1 % through for
 * accrual and a small borrow on a large loan hides in that — and anything else refuses (null). A position never
 * proves a step DID land: interest, a keeper repay or a grant period rolling over can all look like one, and calling
 * a step landed that did not would skip it (a borrow never made, a grant never re-sized) while the page says done.
 * A grant that did land and reads as not landed is signed again — a replace with the same parameters, harmless.
 * With no such step it is the plain check: the position as expected, or null.
 */
export function decideAfterExpiry(
  baseline: SolanaExistingPosition | undefined,
  plan: OpenAmounts,
  landed: ReadonlySet<OpenStepId>,
  maybeSent: OpenStepId | null,
  fresh: SolanaExistingPosition | undefined
): Set<OpenStepId> | null {
  const without = expectedAfterLanded(baseline, plan, landed);
  if (positionMoved(without, fresh)) return null;
  if (maybeSent === "borrow" && plan.borrowUnits > 0n) {
    const debtUp = (fresh?.debtUsdcUnits ?? 0n) - (without?.debtUsdcUnits ?? 0n);
    if (debtUp * 2n >= plan.borrowUnits) return null;
  }
  return new Set(landed);
}

/**
 * Whether a resumed open may still send its borrow (fresh-eyes review of Next up 18): the borrow was sized at the
 * review's price, so if ZEC fell since, the same borrow opens below the health factor the owner chose. The plan for
 * the same deposit and health factor at today's price must borrow at least what was reviewed; otherwise nothing more
 * is signed. `current` null = today's price cannot be read.
 */
export function resumeBorrowProblem(reviewed: Pick<SolanaOpenPlan, "borrowUnits">, current: Pick<SolanaOpenPlan, "borrowUnits"> | null): string | null {
  if (current === null) return "Oilskin cannot read ZEC's price right now, so it cannot check the borrow you reviewed is still at the health factor you chose. Nothing more was signed. Try again in a minute.";
  if (current.borrowUnits < reviewed.borrowUnits)
    return "ZEC's price fell since you reviewed this open, so the borrow you reviewed would now open below the health factor you chose. Nothing more was signed; what already went through stays as it is. Check your position on the Solana page before borrowing.";
  return null;
}
/** The whole position after the open: what the grant's budgets cover. `existing` absent = a first open. */
function afterOpen(plan: OpenAmounts, existing?: SolanaExistingPosition): { debtUnits: bigint; collateralUnits: bigint; repaySpent: bigint; sellSpent: bigint } {
  return {
    debtUnits: (existing?.debtUsdcUnits ?? 0n) + plan.borrowUnits,
    collateralUnits: (existing?.collateralZecUnits ?? 0n) + plan.collateralUnits,
    repaySpent: existing?.liveGrant?.repaySpentUnits ?? 0n,
    sellSpent: existing?.liveGrant?.sellSpentUnits ?? 0n,
  };
}
export function grantParamsFor(
  plan: OpenAmounts,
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
/**
 * The grant step's title and sentence (Next up 18: shared by the open, its resume and the dashboard's grant-only
 * action, so all three say the limits the same way). `plan` is what the open still adds (`NOTHING_ADDED` for the
 * grant-only action, which says "as they stand now").
 */
export function grantStep(plan: OpenAmounts, o: { accountExists: boolean; existing?: SolanaExistingPosition; keeperMaySell: boolean; now?: boolean }): OpenStep {
  const after = afterOpen(plan, o.existing);
  const repay = fromUnits(after.debtUnits, 6).toFixed(2);
  const sell = fromUnits(after.collateralUnits, 8);
  const live = o.existing?.liveGrant ?? null;
  const used = after.repaySpent > 0n || after.sellSpent > 0n
    ? ` What the keeper already used today (${fromUnits(after.repaySpent, 6).toFixed(2)} USDC, ${fromUnits(after.sellSpent, 8)} ZEC) stays counted until today's period ends, so the signed daily limit is that much higher and the room left is the whole position.`
    : "";
  const replaces = live
    ? ` This replaces your current keeper permission: its budgets cover your whole loan and collateral ${o.now ? "as they stand now" : "after this deposit, not this deposit alone"}.${used}`
    : o.accountExists
      ? ` You have no keeper permission in force now; this creates one for your whole loan and collateral ${o.now ? "as they stand now" : "after this deposit"}.`
      : "";
  const sellTurnsOn = live && live.sellZecPerPeriod === 0n && o.keeperMaySell ? " Your current permission does not let the keeper sell your ZEC; this one does." : "";
  return {
    id: "grant",
    title: "Allow the keeper to protect this position",
    sentence: o.keeperMaySell
      ? `Lets the Oilskin keeper repay up to ${repay} USDC and, if liquidation threatens, sell up to ${sell} ZEC per day at no worse than 2 % under Kamino's oracle price, for 30 days. You can revoke it at any time; the program checks every action against these limits.${replaces}${sellTurnsOn}`
      : `Lets the Oilskin keeper repay up to ${repay} USDC per day from your account's idle USDC, for 30 days, and nothing else: its sell budget is zero, so it may not sell your ZEC and the program refuses any sale. A fall that idle USDC cannot answer is yours to answer. You can revoke or change it at any time.${replaces}`,
  };
}

/** One wallet prompt per step; each introduced by one plain sentence. Separate transactions: together they exceed Solana's size limit. */
export function openSteps(
  plan: SolanaOpenPlan,
  o: { accountExists: boolean; keeperConfigured: boolean; keeperMaySell?: boolean; existing?: SolanaExistingPosition; account?: AccountAfterOpen | null }
): OpenStep[] {
  const maySell = o.keeperMaySell ?? DEFAULT_GRANT_CHOICE.keeperMaySell;
  const steps: OpenStep[] = [];
  if (!o.accountExists) steps.push({ id: "init", title: "Create your Oilskin account", sentence: "Creates an account on Solana that only your wallet controls, with its own ZEC and USDC token accounts and a Kamino borrowing position owned by that account. One-time, refundable rent only." });
  steps.push({ id: "deposit", title: `Deposit ${plan.collateralZec} ZEC`, sentence: `Moves ${plan.collateralZec} ZEC from your wallet into your Oilskin account and on into Kamino as collateral.` });
  if (plan.borrowUsdc > 0)
    steps.push({
      id: "borrow",
      title: `Borrow ${plan.borrowUsdc.toFixed(2)} USDC`,
      // Next up 19: on a returning account the health that counts is the whole loan's, which is what Kamino and the
      // program's entry-floor check use; this open's own figure is said beside it.
      sentence: o.account
        ? `Borrows ${plan.borrowUsdc.toFixed(2)} USDC from Kamino into your Oilskin account. This open alone is at a health factor of ${plan.entryHf.toFixed(2)}; your whole loan after it is at ${o.account.hf.toFixed(2)}, counting what you already hold and owe. The program checks the whole loan and refuses if it would be under the entry floor.`
        : `Borrows ${plan.borrowUsdc.toFixed(2)} USDC from Kamino into your Oilskin account at a health factor of ${plan.entryHf.toFixed(2)}. The program refuses if the result would be under the entry floor.`,
    });
  if (o.keeperConfigured && plan.borrowUsdc > 0) {
    // RT-20261124-21: on a returning account the grant replaces the live one, so its budgets are the whole position
    // after this open, and without the position read there is nothing honest to show (the open refuses too).
    if (o.accountExists && !o.existing) {
      steps.push({ id: "grant", title: "Allow the keeper to protect this position", sentence: GRANT_UNSIZED_WORDS });
      return steps;
    }
    steps.push(grantStep(plan, { accountExists: o.accountExists, existing: o.existing, keeperMaySell: maySell }));
  }
  return steps;
}
