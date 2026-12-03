/**
 * Red team 2026-11-29 — RT-20261124-9 reopened (narrowed), against 4756149 and 3250c8b (item 106): a donation, named by the pool, of an untracked Aave reserve
 * just under the 1 % tolerance is not marked untracked, but still moves the pool's health factor enough for the
 * two-sided recomputed-HF check (G4) to fail — the account goes UNKNOWN and no rung fires. Needs a donated reserve whose
 * liquidation threshold is above the victim's. Passing = the attack fails: the donation is valued (untracked) or
 * ignored, never a reason to stop protecting. Controls: 0.5 % and 1.5 % donations stay OK.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateSnapshot, type AccountSnapshot, type ValuationParams } from "../src/engine/valuation.js";

const NOW = 1_800_000_000n;
const cl = (p8: bigint) => ({ roundId: 10n, answer: p8, updatedAt: NOW - 60n, answeredInRound: 10n, decimals: 8 });
const params: ValuationParams = { nowS: NOW, priceMaxAgeS: 3600, oracleDeviationBps: 300, hfToleranceBps: 100 } as ValuationParams;
const WAD = 10n ** 18n;

// Victim: 1 cbBTC at $100,000 (LT = trackedLt), 60,000 USDC debt. Donation: `dBase` (8-dec USD) of an
// untracked reserve with LT `donLt`, as Aave's getUserAccountData would report it.
function snap(trackedLt: bigint, dBase: bigint, donLt: bigint): AccountSnapshot {
  const V = 100_000n * 10n ** 8n, D = 60_000n * 10n ** 8n;
  const total = V + dBase;
  const avgLt = (V * trackedLt + dBase * donLt) / total;
  const hf = (total * avgLt * WAD) / (D * 10_000n);
  return {
    account: "0x00000000000000000000000000000000000000aa",
    totalCollateralBase: total, totalDebtBase: D, currentLiquidationThresholdBps: avgLt, healthFactorWad: hf,
    reserves: [
      { asset: "0x0000000000000000000000000000000000000001", symbol: "cbBTC", decimals: 8, liquidationThresholdBps: trackedLt, aTokenBalance: 10n ** 8n, debt: 0n, usingAsCollateral: true, aavePrice: 100_000n * 10n ** 8n, chainlink: cl(100_000n * 10n ** 8n) },
      { asset: "0x0000000000000000000000000000000000000002", symbol: "USDC", decimals: 6, liquidationThresholdBps: 7800n, aTokenBalance: 0n, debt: 60_000n * 10n ** 6n, usingAsCollateral: false, aavePrice: 10n ** 8n, chainlink: cl(10n ** 8n) },
    ],
    unreadableReserves: [], blockNumber: 1n,
    // as 3250c8b reads a real pool: the donated reserve named from its user configuration, with its LT and value
    untrackedCollateral: dBase > 0n ? [{ asset: "0x0000000000000000000000000000000000000003", liquidationThresholdBps: donLt, valueBase: dBase }] : [],
  } as AccountSnapshot;
}

for (const [tLt, dLt] of [[7800n, 8400n], [8400n, 8600n]] as const) {
  test(`tracked LT ${tLt}, donated LT ${dLt}: a donation just under 1 % of collateral`, () => {
    const usd = (x: bigint) => x * 10n ** 8n;
    const below = evaluateSnapshot(snap(tLt, usd(500n), dLt), params);       // 0.5 %
    const window = evaluateSnapshot(snap(tLt, usd(1_000n), dLt), params);    // 1.0 %  (≤ V/99 = 1.0101 %)
    const above = evaluateSnapshot(snap(tLt, usd(1_500n), dLt), params);     // 1.5 %
    assert.equal(below.kind, "OK");
    assert.equal(above.kind, "OK");
    assert.notEqual(window.kind, "UNKNOWN", `a donation inside the tolerance window switches protection off: ${window.kind === "UNKNOWN" ? window.reasons.join("; ") : ""}`);
  });
}
