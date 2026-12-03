/**
 * Red-team proof for RT-20261126-37: the Solana keeper ignores the USDC reserve's borrow factor.
 *
 * Attacker: the ZCASH market's owner / curator on Kamino (no timelock), making a routine risk change, whether honest or
 * hostile: it raises the USDC reserve's borrowFactorPct from 100 to 120. klend's refreshed obligation then carries
 * borrowFactorAdjustedDebtValueSf = 1.2 × debt, so Kamino's HF (health factor), the one liquidation and keeper_protect
 * use, drops by 1/1.2. The keeper decodes borrowFactorPct (layouts.ts:279) and never reads it:
 *   A. S5 recomputes HF as collateral × price × LT / debt with no factor (valuation.ts:120-130). Every account with
 *      debt goes UNKNOWN, so no rung fires while the position sits under the de-risk rung.
 *   B. Even if it were OK, planProtect / usdcNeededFor (policy.ts:57-69, 81-138) size the repay with no factor, so the
 *      repay they plan leaves Kamino's HF under the disarm level and the program rejects it as ineffective.
 *
 * Passing = the attack fails: at a borrow factor of 120 the keeper values the position at Kamino's HF and plans a repay
 * that lifts Kamino's HF to the disarm level. Today both assertions fail. The harness is copied from solana-monitor.test.ts
 * and solana-policy.test.ts. It uses no store, no disk writes and no network.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HF_LADDER, rungById, KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { Keypair, PublicKey } from "@solana/web3.js";
// Setup typing only (founder's standing permission, 2026-12-02): the reserve fields RT-20261127-2 added, and the Scope feed
// read from shared's market constants (PK.scopePrices is gone). No assertion changed.
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry } from "../src/solana/layouts.js";
import { planProtect, usdcNeededFor, type PlanInput } from "../src/solana/policy.js";
import { evaluateSolana, type SolanaSnapshot, type SolanaValuation, type SolanaValuationParams } from "../src/solana/valuation.js";

type Ok = Extract<SolanaValuation, { kind: "OK" }>;
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };
/** USD → Kamino scaled fraction (2^60). */
const show = (x: unknown) => JSON.stringify(x, (_k, y) => (typeof y === "bigint" ? y.toString() : y));
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;

/** A one-pair ZCASH market whose refreshed numbers follow klend's: the debt value is weighted by the USDC borrow factor. */
class FakeWorld {
  slot = 447_000_000n;
  nowS = 1_789_000_000n;
  zecUsd = 1000;
  /** The USDC reserve's borrow factor, percent (100 on mainnet today, VERIFIED-SOLANA-FACTS). The market owner's lever. */
  usdcBorrowFactorPct = 100n;
  private reserve(zec: boolean): ReserveView {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return {
      slot: this.slot,
      stale: false,
      priceStatus: 63,
      status: 0,
      loanToValuePct: 40,
      liquidationThresholdPct: 65,
      borrowFactorPct: zec ? 150n : this.usdcBorrowFactorPct,
      liquidityMint: zec ? PK.zecMint : PK.usdcMint,
      liquidityAvailable: supply,
      liquidityBorrowedSf: 0n,
      marketPriceSf: usdSf(zec ? this.zecUsd : 1),
      mintDecimals: zec ? 8 : 6,
      collateralTotalSupply: supply,
      maxAgePriceSeconds: 180n,
      scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices),
      scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE,
      farmCollateral: PublicKey.default,
      farmDebt: PublicKey.default,
    };
  }
  snapshot(collateralZec: bigint, debtUsdc: bigint, idleUsdc: bigint): SolanaSnapshot {
    const collateralUsd = (Number(collateralZec) / 1e8) * this.zecUsd;
    const debtUsd = Number(debtUsdc) / 1e6;
    const bf = Number(this.usdcBorrowFactorPct) / 100;
    const obligation: ObligationView = {
      slot: this.slot,
      stale: false,
      priceStatus: 63,
      owner: Keypair.generate().publicKey,
      lendingMarket: PK.market,
      depositReserves: [PK.zecReserve],
      borrowReserves: [PK.usdcReserve],
      zecDepositedCtokens: collateralZec,
      usdcBorrowedAmountSf: debtUsdc * SF_ONE,
      depositedValueSf: usdSf(collateralUsd),
      // klend: borrow_factor_adjusted_debt_value = market value × borrow factor (no elevation groups on this market)
      borrowFactorAdjustedDebtValueSf: usdSf(debtUsd * bf),
      borrowedAssetsMarketValueSf: usdSf(debtUsd),
      allowedBorrowValueSf: usdSf(collateralUsd * 0.4),
      unhealthyBorrowValueSf: usdSf(collateralUsd * LT),
      hasDebt: true,
    };
    const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: this.slot, unixTimestamp: this.nowS, priceUsd });
    return { slot: this.slot, nowS: this.nowS, obligation, zecReserve: this.reserve(true), usdcReserve: this.reserve(false), scopeZec: scope(430, this.zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: idleUsdc, accountZec: 0n };
  }
}

/** Kamino's own HF after a change: unhealthy borrow value / (debt × borrow factor). What keeper_protect and liquidation judge. */
const kaminoHf = (collateralZec: number, zecUsd: number, debtUsd: number, bf: number) => (collateralZec * zecUsd * LT) / (debtUsd * bf);

const rung = (id: "repay" | "derisk" | "emergency") => ({ id: HF_LADDER.findIndex((r) => r.id === id), disarmHf: rungById(id).disarmHf });
const grant = (): PlanInput["grant"] => ({ live: true, allowedRungs: 0b1111, repayLeft: 1_000_000n * ONE_USDC, sellLeft: 10n * ONE_ZEC, sellAllowed: true, maxSellSlippageBps: 200 });

// The position: 10 ZEC at $1,000, 5,000 USDC of debt, the borrowed USDC still idle in the Account. HF 1.30 at bf 100.
const COLLATERAL = 10n * ONE_ZEC;
const DEBT = 5_000n * ONE_USDC;
const IDLE = 5_000n * ONE_USDC;

describe("RT-20261126-37: the market owner raises the USDC borrow factor 100 → 120", () => {
  it("control: at borrow factor 100 the keeper values the position OK at HF 1.30", () => {
    const w = new FakeWorld();
    const v = evaluateSolana(w.snapshot(COLLATERAL, DEBT, IDLE), PARAMS);
    assert.equal(v.kind, "OK", `control should be OK: ${show(v)}`);
    assert.ok(Math.abs((v as Ok).hf - 1.3) < 0.001, `hf ${(v as Ok).hf}`);
  });

  it("A: at borrow factor 120 the keeper values the position at Kamino's HF (≈1.0833, under the de-risk rung), not UNKNOWN", () => {
    const w = new FakeWorld();
    // Setup (founder's standing permission, 2026-12-02): 125 rather than 120. Since the 1.13 floor (Next up 89) the
    // de-risk rung is 1.07, so 120 (HF ≈ 1.083) no longer sits under it; 125 (HF 1.04) does. No assertion changed.
    w.usdcBorrowFactorPct = 125n;
    const expected = kaminoHf(10, 1000, 5000, 1.25);
    assert.ok(expected < rungById("derisk").hf, `fixture: Kamino HF ${expected} sits under the de-risk rung ${rungById("derisk").hf}`);
    const v = evaluateSolana(w.snapshot(COLLATERAL, DEBT, IDLE), PARAMS);
    assert.equal(
      v.kind,
      "OK",
      `ATTACK WORKS: one borrow-factor change by the market owner blinds the keeper. Every account with debt is UNKNOWN, so no rung fires while Kamino's HF is ${expected.toFixed(4)}: ${v.kind === "UNKNOWN" ? v.reasons.join("; ") : ""}`,
    );
    assert.ok(Math.abs((v as Ok).hf - expected) < 0.001, `hf ${(v as Ok).hf} vs Kamino's ${expected}`);
  });

  it("B: the repay the keeper plans at borrow factor 120 lifts Kamino's HF to the de-risk rung's disarm level", () => {
    const w = new FakeWorld();
    w.usdcBorrowFactorPct = 120n;
    const bf = 1.2;
    const evaluated = evaluateSolana(w.snapshot(COLLATERAL, DEBT, IDLE), PARAMS);
    // Today S5 refuses. A fixed keeper would hand the policy an OK verdict at Kamino's HF; build the one today's code
    // would produce with S5 relaxed (valuation.ts takes hf and LTV from Kamino's bf-adjusted fields).
    const hf = kaminoHf(10, 1000, 5000, bf);
    const v: Ok =
      evaluated.kind === "OK"
        ? evaluated
        : { kind: "OK", hf, debtUsdc: DEBT, collateralZec: COLLATERAL, collateralCtokens: COLLATERAL, zecUsd: 1000, liquidationThresholdBps: 6500, loanToValueBps: Math.round(((5000 * bf) / 10_000) * 10_000), ltvCapBps: 4000, idleUsdc: IDLE, idleZec: 0n, independent: false, saleAllowed: true, zecChecksWhole: true };
    const r = rung("derisk");
    const plan = planProtect({ valuation: v, rung: r, grant: grant(), keeperUsdc: 100_000n * ONE_USDC, saleDiscountBps: 0, marginBps: 50 });
    assert.ok(plan.kind === "repay-only" || plan.kind === "sale", `plan should act, got ${show(plan)}`);
    const repaid = Number(plan.repayUsdc) / 1e6;
    const soldZec = Number(plan.sellZec) / 1e8;
    const after = kaminoHf(10 - soldZec, 1000, 5000 - repaid, bf);
    assert.ok(
      after >= r.disarmHf,
      `ATTACK WORKS: the keeper plans a repay of ${repaid.toFixed(2)} USDC (it expects HF ${plan.expectedHf.toFixed(4)}), which leaves Kamino's HF at ${after.toFixed(4)}, under the disarm level ${r.disarmHf}; keeper_protect rejects it as ProtectionIneffective and the position drifts toward liquidation`,
    );
    const need = Number(usdcNeededFor(v, r.disarmHf)) / 1e6;
    assert.ok(
      kaminoHf(10, 1000, 5000 - need, bf) >= r.disarmHf - 1e-9,
      `ATTACK WORKS: usdcNeededFor asks for ${need.toFixed(2)} USDC to reach ${r.disarmHf}, which leaves Kamino's HF at ${kaminoHf(10, 1000, 5000 - need, bf).toFixed(4)}; the bridge route under-asks the same way`,
    );
  });
});
