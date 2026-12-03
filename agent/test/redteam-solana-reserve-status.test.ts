/**
 * RED TEAM — RT-20261126-38 (Low). Passing = the attack fails.
 *
 * Attacker: the ZCASH market's owner/curator, or Kamino in the ordinary course, flipping a reserve's
 * `config.status` (Reserve byte 4856) from Active (0) to Obsolete (1, the wind-down state) or Hidden (2, the
 * UI-only state; klend-sdk 12.0.0 `defaultReserveConfig` says init_reserve's default is Hidden, and
 * `getReservesActive` (market.ts) uses status only to filter what a UI lists).
 *
 * The attack: `evaluateSolana` S2 (agent/src/solana/valuation.ts:90-91) returns UNKNOWN for any account whose
 * ZEC or USDC reserve status is not 0, and the monitor (monitor.ts:365-370) dispatches nothing on UNKNOWN. So one
 * status flip switches the Solana keeper off for every account in the market, at exactly the moment a wind-down
 * (LT/limit changes that push positions toward liquidation) makes protection matter.
 *
 * Why the refusal has no on-chain basis (read, not run — there is no Solana toolchain here):
 *  - keeper_protect.rs:166-190 checks the grant, the rung, the budgets, `price_status` and Kamino's HF; it never
 *    reads `status` (kamino.rs decodes it at RS_CFG_STATUS and nothing uses it).
 *  - klend-sdk 12.0.0 IDL: the only status errors are ReserveObsolete (6082) and ObligationInObsoleteReserve
 *    (6084). The SDK's mirror of klend's checks applies obsolete reserves only to borrows/rollovers
 *    (obligation.ts `check_borrow_possible`: ObligationHasObsoleteReserves; `isReserveInactiveForRollover`).
 *    No SDK path gates repay, withdraw or liquidation on status, and there is no error for Hidden at all.
 *
 * This file is pure: it builds the same Kamino-shaped snapshot FakeWorld builds in solana-monitor.test.ts, runs
 * the real `evaluateSolana` and the real `stepLadder` on the keeper's floor ladder (the path evaluateOne takes),
 * and asserts the SAFE outcome: a reserve status flip changes nothing — same OK, same HF, same repay rung.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { rungById, KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { INITIAL_LADDER_STATE, stepLadder } from "../src/engine/ladder.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
// Setup typing only (founder's standing permission, 2026-12-02): the reserve fields RT-20261127-2 added, and the Scope feed
// read from shared's market constants (PK.scopePrices is gone). No assertion changed.
import { NULL_ORACLE, PK, SF_ONE, type ObligationView, type ReserveView, type ScopeEntry } from "../src/solana/layouts.js";
import { evaluateSolana, type SolanaSnapshot, type SolanaValuationParams } from "../src/solana/valuation.js";

const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const R = { repay: rungById("repay"), derisk: rungById("derisk") };
/** Inside the floor ladder's repay band: under repay (1.16), above de-risk (1.09). */
const HF_TARGET = (R.repay.hf + R.derisk.hf) / 2;
const COLLATERAL = 10n * ONE_ZEC;
const DEBT = 3_990n * ONE_USDC;
/** The price that puts 10 ZEC against 3,990 USDC at HF_TARGET (same arithmetic as solana-monitor.test.ts). */
const ZEC_USD = (HF_TARGET * 3_990) / (10 * LT);
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;

const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false };

/** A copy of FakeWorld.reserve() / snapshot() with the reserve status made a parameter. */
function snapshot(zecStatus: number, usdcStatus: number): SolanaSnapshot {
  const slot = 447_000_005n;
  const nowS = 1_789_000_002n;
  const reserve = (zec: boolean, status: number): ReserveView => {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return {
      slot,
      stale: false,
      priceStatus: 63,
      status,
      loanToValuePct: 40,
      liquidationThresholdPct: 65,
      borrowFactorPct: 100n,
      liquidityMint: zec ? PK.zecMint : PK.usdcMint,
      liquidityAvailable: supply,
      liquidityBorrowedSf: 0n,
      marketPriceSf: usdSf(zec ? ZEC_USD : 1),
      mintDecimals: zec ? 8 : 6,
      collateralTotalSupply: supply,
      maxAgePriceSeconds: 180n,
      scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices),
      scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE,
      farmCollateral: PublicKey.default,
      farmDebt: PublicKey.default,
    };
  };
  const collateralUsd = (Number(COLLATERAL) / 1e8) * ZEC_USD;
  const debtUsd = Number(DEBT) / 1e6;
  const obligation: ObligationView = {
    slot,
    stale: false,
    priceStatus: 63,
    owner: Keypair.generate().publicKey,
    lendingMarket: PK.market,
    depositReserves: [PK.zecReserve],
    borrowReserves: [PK.usdcReserve],
    zecDepositedCtokens: COLLATERAL,
    usdcBorrowedAmountSf: DEBT * SF_ONE,
    depositedValueSf: usdSf(collateralUsd),
    borrowFactorAdjustedDebtValueSf: usdSf(debtUsd),
    borrowedAssetsMarketValueSf: usdSf(debtUsd),
    allowedBorrowValueSf: usdSf(collateralUsd * 0.4),
    unhealthyBorrowValueSf: usdSf(collateralUsd * LT),
    hasDebt: true,
  };
  const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: slot, unixTimestamp: nowS, priceUsd });
  return { slot, nowS, obligation, zecReserve: reserve(true, zecStatus), usdcReserve: reserve(false, usdcStatus), scopeZec: scope(430, ZEC_USD), scopeUsdc: scope(13, 1), independent: null, accountUsdc: 0n, accountZec: 0n };
}

/** What evaluateOne does after the read: UNKNOWN → nothing; otherwise the ladder from a clear state. */
function keeperDecision(zecStatus: number, usdcStatus: number) {
  const v = evaluateSolana(snapshot(zecStatus, usdcStatus), PARAMS);
  if (v.kind === "UNKNOWN") return { valuation: v.kind, hf: null as number | null, fired: null as string | null, reasons: v.reasons };
  const hf = v.kind === "OK" ? v.hf : Number.POSITIVE_INFINITY;
  const step = stepLadder(SOLANA_LADDER, INITIAL_LADDER_STATE, hf);
  return { valuation: v.kind, hf, fired: step.fire?.id ?? null, reasons: [] as string[] };
}

const STATUS_NAME: Record<number, string> = { 0: "Active", 1: "Obsolete", 2: "Hidden" };

describe("RT-20261126-38: a Kamino reserve status flip switches the Solana keeper off", () => {
  it("control: both reserves Active, HF inside the repay band → OK and the repay rung fires", () => {
    const d = keeperDecision(0, 0);
    assert.equal(d.valuation, "OK", `control must value cleanly: ${d.reasons.join("; ")}`);
    assert.ok(d.hf! < R.repay.hf && d.hf! > R.derisk.hf, `control hf ${d.hf} must sit in the repay band`);
    assert.equal(d.fired, "repay", "control: the keeper must fire repay");
  });

  const control = keeperDecision(0, 0);
  const cases: [string, number, number][] = [
    ["USDC reserve", 0, 2],
    ["USDC reserve", 0, 1],
    ["ZEC reserve", 2, 0],
    ["ZEC reserve", 1, 0],
  ];
  for (const [which, zs, us] of cases) {
    const status = which.startsWith("ZEC") ? zs : us;
    it(`${which} set to ${STATUS_NAME[status]} (${status}) — repay, withdraw and liquidation still run on chain, so the keeper must still protect`, () => {
      const d = keeperDecision(zs, us);
      assert.equal(
        d.valuation,
        "OK",
        `ATTACK WORKS: flipping the ${which}'s status to ${STATUS_NAME[status]} made the keeper value the account UNKNOWN ` +
          `(${d.reasons.join("; ")}) — fail closed, no repay dispatched, while keeper_protect and liquidators are unaffected`,
      );
      assert.equal(d.hf, control.hf, `ATTACK WORKS: the ${which} status flip changed the HF the keeper acts on (${d.hf} vs ${control.hf})`);
      assert.equal(d.fired, "repay", `ATTACK WORKS: the ${which} status flip stopped the repay rung firing (fired: ${d.fired}) — protection off fleet-wide`);
    });
  }
});
