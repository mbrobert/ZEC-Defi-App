/**
 * RT-20261127-16 (Suspected): the Hyperliquid margin table id was decoded and never checked. The keeper derives the
 * maintenance rate from `maxLeverage` as tier 0 of the market's margin table (`maintenanceMarginRateBps`; ZEC's table
 * 52, "tiered 10x (2)", docs/VERIFIED-PERPS-FACTS-2026-09-14.md §6). If Hyperliquid re-tiers ZEC — moves it to another
 * table and keeps `maxLeverage` — P1 compared only szDecimals, maxLeverage and onlyIsolated, so the valuation stayed OK
 * on a maintenance rate that may no longer apply, overstating the distance to liquidation. Now the table id read at
 * startup is part of the venue parameters, P1 compares it on every valuation (UNKNOWN when it moved), and on chain 999
 * the startup cross-check holds it to the shared facts.
 *
 * The keeper side only: the venue's own `_live` has the same gap, and `contracts/src/venues/HyperliquidPerpVenue.sol`
 * is held by another builder (Next up 56).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HYPERLIQUID } from "@zyo/shared";
import { checkVenueAgainstFacts } from "../src/perps/keeper.js";
import { PerpsReader } from "../src/perps/reader.js";
import { evaluatePerps, type PerpsValuationParams } from "../src/perps/valuation.js";
import { FakeHyperEvm, PARAMS, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE, sceneSnapshot } from "./perpsFixtures.js";

const P: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };

describe("RT-20261127-16: the margin table id is checked", () => {
  it("control: the scene at the deployed table is OK", () => {
    assert.equal(evaluatePerps(sceneSnapshot(), P).kind, "OK");
  });

  it("a snapshot whose margin table moved, same leverage, is UNKNOWN by name", () => {
    const v = evaluatePerps(sceneSnapshot({ assetInfo: { marginTableId: 53 } }), P);
    assert.equal(v.kind, "UNKNOWN");
    if (v.kind === "UNKNOWN") assert.match(v.reasons.join(";"), /P1 .*margin table 53.*52/);
  });

  it("end to end: FakeHyperEvm answering perpAssetInfo with another marginTableId and the same leverage reads UNKNOWN", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, null);
    const reader = new PerpsReader(evm.chain.publicClient(), VENUE, { deadlineMs: 2_000, independent: null });
    const params = await reader.venueParams(); // startup: table 52
    assert.equal(params.marginTableId, 52, "the startup read records the table");
    const head = { number: evm.chain.blockNumber, timestamp: evm.nowS };
    assert.equal(evaluatePerps(await reader.snapshot(PERP_ACCOUNT_A, head), P).kind, "OK", "control at table 52");
    evm.assetInfo.marginTableId = 53; // Hyperliquid re-tiers ZEC, leverage unchanged
    const v = evaluatePerps(await reader.snapshot(PERP_ACCOUNT_A, head), P);
    assert.equal(v.kind, "UNKNOWN");
  });

  it("on chain 999 the startup cross-check holds the table to the shared facts", () => {
    assert.equal(HYPERLIQUID.zec.marginTableId, 52);
    const ok = { ...PARAMS, usdcWeiDecimals: HYPERLIQUID.usdc.weiDecimals, usdcEvmDecimals: HYPERLIQUID.usdc.evmDecimals, usdcTokenIndex: HYPERLIQUID.usdc.tokenIndex };
    assert.deepEqual(checkVenueAgainstFacts({ ...ok, marginTableId: 52 }, 999), []);
    assert.match(checkVenueAgainstFacts({ ...ok, marginTableId: 53 }, 999).join(";"), /margin table 53 ≠ 52/);
  });
});
