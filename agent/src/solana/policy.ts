/**
 * Sizing a `keeper_protect` — the twin of `dispatch/policy.ts`. Pure: no I/O, no clock.
 *
 * Given an OK valuation, the rung that fired, the grant's remaining budgets and the keeper's own USDC, decide
 * the one instruction the keeper sends:
 *   • repay-only  — the Account's idle USDC covers what lifts HF to the rung's disarm level (plus a safety
 *                   margin so rounding cannot land a hair under it, which the program refuses as ineffective);
 *   • sale        — it does not: the keeper pays the remainder in (its own USDC), the program repays it and
 *                   releases the ZEC that payment covers at the Scope price less `saleDiscountBps`
 *                   (0 = the keeper pays fair value; the grant's allowance is headroom, never profit by
 *                   default), sized so that afterwards HF ≥ disarm AND Kamino's LTV cap lets the withdraw
 *                   happen at all (`SOLANA-ARCHITECTURE.md` §3);
 *   • repay-only, short — no sale can be made (keeper capital short, no sale allowed, too little collateral) but the
 *                   Account holds idle USDC: ALL of it is repaid (or the repay budget's remainder), which the program
 *                   accepts though HF stays under the disarm level (RT-20261127-5: the cross-chain reserve is sized
 *                   to the rung exactly, so this is how it is ever used). Where the sale only WAITS (a klend price
 *                   check clear, Kamino's withdrawal cap, the sell budget's period) the idle is repaid only when it
 *                   lifts HF out of the rung or exhausts the repay budget; otherwise the rung waits and the sale (idle
 *                   first) goes when the wait ends — a dust donation cannot turn a wait into a confirmed rung;
 *   • refused     — a bound the keeper cannot move binds (no live grant, the rung not allowed, keeper capital
 *                   short of what a sale needs, with no idle USDC), or a sale is needed while a klend price check is clear on the ZEC
 *                   reserve or the obligation (`saleAllowed` false: a ZEC or USDC TWAP lagging spot — RT-20261126-21,
 *                   Next up 133; a wait, not permanent). A grant budget that binds is NOT a refusal: the program
 *                   accepts an action that exhausts a budget, so the plan clamps to it and says so.
 */
import type { SolanaValuation } from "./valuation.js";

export interface RungTarget {
  id: number;
  /** disarm level, e.g. 1.40 for repay */
  disarmHf: number;
  /**
   * The level the rung fires under (HF < fireHf), on the ladder the program judges this Account by. Read by the
   * wait-type refusals only: a partial repay from idle USDC while a sale merely waits must lift HF out of the rung
   * (review of RT-20261127-5). Absent → such a repay is never planned; the rung waits with the idle kept.
   */
  fireHf?: number;
}

export interface GrantBounds {
  live: boolean;
  allowedRungs: number;
  repayLeft: bigint;
  sellLeft: bigint;
  /** False when the grant's per-period sell budget is ZERO — the owner chose repay-only (Advanced mode), which is not an exhausted budget and does not roll over. */
  sellAllowed: boolean;
  /**
   * Why no sale is allowed when it is not the grant (RT-20261126-35 seventh triage, cosmetic): a lost Base burn's hold,
   * say. Absent = the grant's own repay-only choice.
   */
  noSaleWhy?: string;
  maxSellSlippageBps: number;
}

export interface PlanInput {
  valuation: Extract<SolanaValuation, { kind: "OK" }>;
  rung: RungTarget;
  grant: GrantBounds;
  /** USDC (base units) the keeper is willing and able to pay in for a sale. */
  keeperUsdc: bigint;
  /** Discount off the Scope price the keeper pays on a sale, bps; must be ≤ the grant's allowance. */
  saleDiscountBps: number;
  /** Fraction of margin above the disarm level to aim for, bps (rounding safety). */
  marginBps: number;
  /**
   * D29 (founder 2026-11-29): a small gap, on a record's first attempt. The repay-only check is made at the BARE
   * disarm level, and the repay is all the idle USDC the margined target could use, so HF lands as far above disarm
   * as the reserve allows. Never a sale: if idle cannot reach the bare level this returns `refused` and the caller
   * keeps today's route.
   */
  marginless?: boolean;
  /**
   * With `marginless`: the factor by which the keeper's own C·P·LT/D sits above Kamino's HF (≥ 1). The bare target is
   * `disarmHf × hfOverstate`, so the repay reaches disarm by the program's count. Default 1.
   */
  hfOverstate?: number;
}

export type ProtectPlan =
  /**
   * `repayAll`: the instruction carries `REPAY_ALL_IDLE`, so the program repays the Account's whole balance at run time
   * (inside the repay budget) and a donation after this read cannot leave a remainder; `repayUsdc` is what this read
   * expects that to be.
   */
  | { kind: "repay-only"; rungId: number; repayUsdc: bigint; keeperUsdcIn: 0n; sellZec: 0n; expectedHf: number; note?: string; repayAll?: true }
  | { kind: "sale"; rungId: number; repayUsdc: bigint; keeperUsdcIn: bigint; sellZec: bigint; expectedHf: number; note?: string }
  | { kind: "refused"; reason: string; permanent: boolean; waiting?: boolean };

const ZEC_UNIT = 1e8;
const USDC_UNIT = 1e6;

const minBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));

/** Kamino's HF: C·P·LT ÷ (D × the USDC borrow factor) — klend weights debt by its reserve's borrow factor (RT-20261126-37). */
function hfAfter(collateralZec: number, priceUsd: number, ltBps: number, debtUsdc: number, bf: number): number {
  return debtUsdc <= 0 ? Number.POSITIVE_INFINITY : (collateralZec * priceUsd * ltBps) / 10_000 / (debtUsdc * bf);
}

/** The valuation's USDC borrow factor as a multiplier; 1 for a fixture that predates it (RT-20261126-37). */
const borrowFactorOf = (v: Extract<SolanaValuation, { kind: "OK" }>): number => v.debtBorrowFactor ?? 1;

/**
 * USDC (base units) that must reach the debt to lift HF to `targetHf` with no collateral change:
 * D − C·P·LT ÷ (T × bf), rounded up (bf = the USDC reserve's borrow factor: a repay of R lowers klend's weighted debt by
 * R × bf — RT-20261126-37); 0 when the position is already there. The same arithmetic `planProtect` sizes a
 * repay with; exported so the bridge route (a Base burn for a paired account, A5.2) asks for the same amount.
 */
export function usdcNeededFor(v: Extract<SolanaValuation, { kind: "OK" }>, targetHf: number): bigint {
  const C = Number(v.collateralZec) / ZEC_UNIT;
  const D = Number(v.debtUsdc) / USDC_UNIT;
  const need = Math.max(0, D - (C * v.zecUsd * (v.liquidationThresholdBps / 10_000)) / (targetHf * borrowFactorOf(v)));
  return BigInt(Math.ceil(need * USDC_UNIT));
}

export function planProtect(i: PlanInput): ProtectPlan {
  const v = i.valuation;
  if (!i.grant.live) return { kind: "refused", reason: "no live grant for this keeper", permanent: true };
  if ((i.grant.allowedRungs & (1 << i.rung.id)) === 0) return { kind: "refused", reason: `rung ${i.rung.id} not allowed by the grant`, permanent: true };
  if (i.saleDiscountBps > i.grant.maxSellSlippageBps) return { kind: "refused", reason: `keeper sale discount ${i.saleDiscountBps} bps exceeds the grant's allowance ${i.grant.maxSellSlippageBps} bps`, permanent: true };
  if (!(v.hf < i.rung.disarmHf)) return { kind: "refused", reason: `HF ${v.hf} already at or above the disarm level ${i.rung.disarmHf}`, permanent: false };

  const C = Number(v.collateralZec) / ZEC_UNIT;
  const D = Number(v.debtUsdc) / USDC_UNIT;
  const P = v.zecUsd;
  const LT = v.liquidationThresholdBps;
  const T = i.rung.disarmHf * (1 + i.marginBps / 10_000);
  // RT-20261126-37: klend's HF is C·P·LT ÷ (D × BF), so every target below is reached at T × BF on the unweighted debt.
  const BF = borrowFactorOf(v);
  if (i.marginless) {
    const Tbare = i.rung.disarmHf * Math.max(1, i.hfOverstate ?? 1);
    const bareNeed = Math.max(0, D - (C * P * (LT / 10_000)) / (Tbare * BF));
    const marginNeed = Math.max(0, D - (C * P * (LT / 10_000)) / (T * BF));
    const idleNow = Number(v.idleUsdc) / USDC_UNIT;
    // RT-20261203-15: the grant's budget resets when its period rolls (`grantRemaining`), so this is a wait — the same
    // RT-20261203-2 treatment. Counted, a de-risk rung was ABANDONED at 5 x 30 s and lost for the rest of the period.
    if (Number(i.grant.repayLeft) <= 0) return { kind: "refused", reason: "repay budget for this period is exhausted", permanent: false, waiting: true };
    if (idleNow < bareNeed) return { kind: "refused", reason: `marginless: idle ${idleNow.toFixed(2)} USDC does not reach the bare disarm level (${bareNeed.toFixed(2)} needed)`, permanent: false };
    const repayUsdc = minBig(v.idleUsdc, BigInt(Math.ceil(marginNeed * USDC_UNIT)), i.grant.repayLeft);
    const repaid = Number(repayUsdc) / USDC_UNIT;
    return { kind: "repay-only", rungId: i.rung.id, repayUsdc, keeperUsdcIn: 0n, sellZec: 0n, expectedHf: hfAfter(C, P, LT, D - repaid, BF), note: `D29 small gap: ${repaid.toFixed(2)} of ${marginNeed.toFixed(2)} USDC with the margin, ${bareNeed.toFixed(2)} without — repaid on Solana, not crossed or sold for the margin` };
  }
  // Repay needed with no collateral change: (D − R) × BF × T ≤ C × P × LT
  const needUsd = Math.max(0, D - (C * P * (LT / 10_000)) / (T * BF));
  const idle = Number(v.idleUsdc) / USDC_UNIT;
  const repayLeft = Number(i.grant.repayLeft) / USDC_UNIT;
  // RT-20261203-15: as above (the marginless path) — a period-reset budget is a wait, not a failed attempt.
  if (repayLeft <= 0) return { kind: "refused", reason: "repay budget for this period is exhausted", permanent: false, waiting: true };

  // ---- repay-only from the Account's idle USDC
  if (idle >= needUsd) {
    const repay = Math.min(needUsd, repayLeft);
    // The clamps are applied in base units (AUDIT 2026-11-16 M-1): `Number(x) / 1e6 * 1e6` overshoots by one unit
    // for ~1 % of amounts, and one unit over the idle balance or the budget is a revert every tick.
    const repayUsdc = minBig(BigInt(Math.ceil(repay * USDC_UNIT)), v.idleUsdc, i.grant.repayLeft);
    const note = repay < needUsd ? `repay budget binds: ${repay.toFixed(2)} of ${needUsd.toFixed(2)} USDC needed (the program accepts an exhausted budget)` : undefined;
    return { kind: "repay-only", rungId: i.rung.id, repayUsdc, keeperUsdcIn: 0n, sellZec: 0n, expectedHf: hfAfter(C, P, LT, D - repay, BF), note };
  }

  // ---- RT-20261127-5: idle USDC short of the need is still repaid — ALL of it (or the repay budget's remainder, when
  //      that is smaller). The program accepts a plain repay that leaves the Account with no USDC, or exhausts the repay
  //      budget, though HF stays under the disarm level (`protection_effective`). The cross-chain reserve is sized to
  //      lift HF from exactly the repay rung, which fires only below it, so without this it never answered the rung it
  //      exists for: the plan fell through to a sale the default keeper capital of 0 cannot fund, and was abandoned.
  //      Used wherever a sale is not planned; the rest of the fall is the next rung's (the de-risk rung crosses a chain
  //      for a linked pair, or sells).
  //      Review of RT-20261127-5 (M): where the sale only WAITS — a klend price check clear, Kamino's withdrawal cap, the
  //      sell budget's period — a partial repay is not planned unless it lifts HF out of the rung (`rung.fireHf`) or
  //      exhausts the repay budget. A CONFIRMED partial repay ends the record with HF still under the rung, so the rung
  //      came back only through the monitor's counted re-arm; anyone can send the Account 1 unit of USDC, and three such
  //      donations used up the re-arms while the sale (or, for a linked pair, the Base burn) waited for its check. Kept
  //      as a wait, the rung's sale (idle first) or crossing goes when the check returns.
  const spendAllIdle = (why: string, wait: boolean): ProtectPlan | null => {
    if (v.idleUsdc <= 0n || i.grant.repayLeft <= 0n) return null;
    const repayUsdc = minBig(v.idleUsdc, i.grant.repayLeft);
    const repaid = Number(repayUsdc) / USDC_UNIT;
    const expectedHf = hfAfter(C, P, LT, D - repaid, BF);
    const exhausts = repayUsdc === i.grant.repayLeft;
    if (wait && !exhausts && !(i.rung.fireHf !== undefined && expectedHf >= i.rung.fireHf)) return null;
    const bound = repayUsdc === v.idleUsdc ? "all the Account's idle USDC" : "the repay budget binds: its remainder";
    return { kind: "repay-only", rungId: i.rung.id, repayUsdc, keeperUsdcIn: 0n, sellZec: 0n, expectedHf, repayAll: true, note: `${why}; ${bound} repaid: ${repaid.toFixed(2)} of ${needUsd.toFixed(2)} USDC needed for the disarm level (RT-20261127-5)` };
  };
  const refuseOrSpendIdle = (reason: string): ProtectPlan => spendAllIdle(reason, false) ?? { kind: "refused", reason, permanent: false };
  // A refusal that only state or time clears — a klend price check, Kamino's withdrawal cap, the sell budget's period —
  // is marked `waiting`. The dispatcher carries that to the monitor, which neither charges it an attempt nor abandons
  // the record: the rung is held, and the same record acts once the state clears (RT-20261203-2). `refuseOrSpendIdle`
  // stays a counted failure: a refusal nothing in this list clears (an Obsolete USDC reserve, a grant that allows no
  // sale) is still charged, so a genuinely failing rung is abandoned at the attempt budget.
  const waitOrSpendIdle = (reason: string): ProtectPlan =>
    spendAllIdle(reason, true) ?? { kind: "refused", reason: v.idleUsdc > 0n ? `${reason}; the Account's idle USDC ${idle.toFixed(2)} is kept for the sale — it does not lift HF out of the rung` : reason, permanent: false, waiting: true };

  // ---- no sale while a klend price check is clear (RT-20261126-21, Next up 37): the program refuses a sale unless all
  //      six bits are set. Idle USDC short of the need is repaid in full (above); with none, the rung waits for every
  //      check, not counted as a failure.
  if (!v.saleAllowed) {
    return waitOrSpendIdle(`a sale needs every klend price check, and the ZEC reserve's or the obligation's price status (the USDC reserve's, which it carries) lacks a TWAP or heuristic bit; idle USDC ${idle.toFixed(2)} does not reach the disarm level (${needUsd.toFixed(2)} needed) — waiting for the checks`);
  }

  // ---- RT-20261126-38: klend refuses the sale's ZEC withdraw whatever its size (an Obsolete USDC reserve beside an Active
  //      ZEC one). Not a wait: Kamino's wind-down does not clear by itself. The idle USDC is repaid, else the rung is
  //      refused and counted, so a person hears it at the attempt cap (the last resort keeps retrying).
  if (v.saleRefusal) return refuseOrSpendIdle(`no sale can be made: ${v.saleRefusal}; idle USDC ${idle.toFixed(2)} does not reach the disarm level (${needUsd.toFixed(2)} needed)`);

  // ---- RT-20261127-15: the program refuses a DISCOUNTED sale (the keeper paying under the Scope price) while the
  //      Account's own idle USDC reaches the disarm level by Kamino's count (SaleNotNeeded) — the margined need above
  //      can sit just over it. Repay all the idle instead (accepted: it reaches the disarm level or empties the Account).
  if (i.saleDiscountBps > 0) {
    const needKamino = D * (1 - v.hf / i.rung.disarmHf);
    if (idle + 1 / USDC_UNIT >= needKamino) return refuseOrSpendIdle(`a discounted sale is not needed: idle USDC ${idle.toFixed(2)} reaches the disarm level by Kamino's count (${needKamino.toFixed(2)} needed)`);
  }

  // ---- sale: idle first, then the keeper pays X for Y ZEC at P × (1 − d)
  const r1 = Math.min(idle, repayLeft);
  const Dp = D - r1;
  const d = i.saleDiscountBps / 10_000;
  const ltvCap = v.ltvCapBps / 10_000;
  // klend weights the debt by BF (RT-20261126-37), so T × BF stands where T did and BF × debt where debt did:
  // HF target after the sale:   (C − Y) P LT ≥ T BF (Dp − Y P (1 − d))  → Y ≥ (T BF Dp − C P LT) / (P (T BF (1 − d) − LT))
  const TB = T * BF;
  const yHf = (TB * Dp - C * P * (LT / 10_000)) / (P * (TB * (1 - d) - LT / 10_000));
  // Kamino must allow the withdraw: BF (Dp − Y P (1 − d)) ≤ (C − Y) P ltvCap → Y ≥ (BF Dp − C P ltvCap) / (P (BF (1 − d) − ltvCap))
  const yLtv = (BF * Dp - C * P * ltvCap) / (P * (BF * (1 - d) - ltvCap));
  let Y = Math.max(yHf, yLtv, 0) * (1 + i.marginBps / 10_000);
  if (!(Y > 0)) Y = 0;
  const sellLeft = Number(i.grant.sellLeft) / ZEC_UNIT;
  const keeperCash = Number(i.keeperUsdc) / USDC_UNIT;
  let note: string | undefined;
  if (Y > C) return refuseOrSpendIdle(`a sale of ${Y.toFixed(4)} ZEC exceeds the ${C.toFixed(4)} ZEC of collateral — the position cannot reach the disarm level`);
  if (!i.grant.sellAllowed) return refuseOrSpendIdle(i.grant.noSaleWhy ? `no sale now — ${i.grant.noSaleWhy} — and idle USDC cannot reach the disarm level` : "the grant allows no sale — the owner chose repay-only — and idle USDC cannot reach the disarm level; only the owner can add USDC, repay or close");
  if (sellLeft <= 0) return waitOrSpendIdle("sell budget for this period is exhausted and idle USDC cannot reach the disarm level");
  if (Y > sellLeft) {
    note = `sell budget binds: ${sellLeft.toFixed(4)} of ${Y.toFixed(4)} ZEC (the program accepts an exhausted budget)`;
    Y = sellLeft;
  }
  let X = Y * P * (1 - d);
  const repayRoom = repayLeft - r1;
  if (X > repayRoom) {
    note = `${note ? note + "; " : ""}repay budget binds the sale: ${repayRoom.toFixed(2)} of ${X.toFixed(2)} USDC`;
    X = Math.max(0, repayRoom);
    Y = X / (P * (1 - d));
  }
  if (X > keeperCash) return refuseOrSpendIdle(`keeper capital short: the sale needs ${X.toFixed(2)} USDC, the keeper has ${keeperCash.toFixed(2)}`);
  if (!(Y > 0) || !(X > 0)) return refuseOrSpendIdle("nothing to sell after the bounds");
  const sellZec = BigInt(Math.floor(Y * ZEC_UNIT));
  // RT-20261127-3: Kamino's per-interval ZEC withdrawal cap binds every redeeming withdraw — this sale's included, klend's
  // liquidation not. A sale over what is left would only fail `WithdrawalCapReached`; a smaller one may not reach the
  // disarm level or Kamino's LTV cap. Repay the idle USDC instead, and wait for the interval (not permanent).
  if (v.zecWithdrawRoom !== undefined && v.zecWithdrawRoom !== null && sellZec > v.zecWithdrawRoom) {
    return waitOrSpendIdle(`Kamino's ZEC withdrawal cap leaves ${(Number(v.zecWithdrawRoom) / ZEC_UNIT).toFixed(4)} ZEC this interval and the sale needs ${(Number(sellZec) / ZEC_UNIT).toFixed(4)}: no sale until the interval resets (klend's liquidation is not capped)`);
  }
  // In base units (M-1): the idle part is never more than the Account holds nor the budget allows, and the
  // keeper's part never more than the budget's remainder nor the keeper's own USDC.
  const r1Units = minBig(v.idleUsdc, i.grant.repayLeft);
  const keeperUsdcIn = minBig(BigInt(Math.ceil(X * USDC_UNIT)), i.grant.repayLeft - r1Units, i.keeperUsdc);
  if (keeperUsdcIn <= 0n) return refuseOrSpendIdle("nothing to sell after the bounds");
  const repayUsdc = r1Units + keeperUsdcIn;
  return { kind: "sale", rungId: i.rung.id, repayUsdc, keeperUsdcIn, sellZec, expectedHf: hfAfter(C - Y, P, LT, Dp - X, BF), note };
}
