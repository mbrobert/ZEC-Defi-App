/**
 * Next up 106 (review of 4756149): the reader names the reserves OUTSIDE the tracked list that the pool's own user
 * configuration marks as collateral (VERIFIED-BASE-FACTS Addendum 34), so a collateral gap is counted as untracked
 * only when the pool names one — and a failed read of that configuration fails closed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { ACCOUNT_A, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";

const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };

function donate(chain: ReturnType<typeof newMockChain>) {
  const [coll, debt, , lt] = chain.accountData(ACCOUNT_A);
  const donated = (coll * 2n) / 100n;
  const total = coll + donated;
  const poolLt = (coll * lt + donated * 7900n) / total;
  chain.overrides.set(ACCOUNT_A.toLowerCase(), { totalCollateralBase: total, currentLiquidationThreshold: poolLt, healthFactor: (total * poolLt * 10n ** 18n) / (debt * 10_000n) });
}

test("the reader names the untracked collateral reserve from the pool's bitmap, with its LT; a tracked-only account names none", async () => {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.5));
  const reader = new AaveReader(chain.publicClient(), aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await reader.readReserveContexts();
  const plain = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
  assert.deepEqual(plain.untrackedCollateral, [], "cbBTC is tracked: nothing named");
  donate(chain);
  const s = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
  assert.equal(s.untrackedCollateral?.length, 1);
  assert.equal(s.untrackedCollateral![0]!.asset.toLowerCase(), chain.untrackedReserve.asset.toLowerCase());
  assert.equal(s.untrackedCollateral![0]!.liquidationThresholdBps, 7900n);
  const v = evaluateSnapshot(s, { nowS: chain.nowS, ...PARAMS });
  assert.equal(v.kind, "OK", "a named donation is counted as zero");
});

test("a pool configuration that cannot be read fails closed: a gap with debt is then a fault, never counted as untracked", async () => {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.5));
  donate(chain);
  chain.faults.set(`getUserConfiguration(${ACCOUNT_A.toLowerCase()})`, { kind: "revert", message: "rate limited" });
  const reader = new AaveReader(chain.publicClient(), aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await reader.readReserveContexts();
  const s = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
  assert.ok(s.untrackedUnreadable, "the failed read is reported, not swallowed");
  const v = evaluateSnapshot(s, { nowS: chain.nowS, ...PARAMS });
  assert.equal(v.kind, "UNKNOWN");
  if (v.kind === "UNKNOWN") assert.match(v.reasons.join(" | "), /could not be read \(fail closed\)/);
});

test("review: a named reserve whose price cannot be read fails closed (it must be valued to account for the gap)", async () => {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.5));
  donate(chain);
  chain.faults.set(`getAssetPrice(${chain.untrackedReserve.asset.toLowerCase()})`, { kind: "revert", message: "oracle down" });
  const reader = new AaveReader(chain.publicClient(), aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await reader.readReserveContexts();
  const s = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
  assert.ok(s.untrackedUnreadable);
  assert.equal(evaluateSnapshot(s, { nowS: chain.nowS, ...PARAMS }).kind, "UNKNOWN");
});
