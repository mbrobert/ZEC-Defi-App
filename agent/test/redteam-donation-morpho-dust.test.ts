import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { readTickContexts, valueAccount } from "../src/services/accountValuer.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { VenueReader } from "../src/services/venues.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, ACCOUNT_B, WETH, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";

/**
 * Red-team proof, finding RT-20261124-10 — a donated dust supplyCollateral on Morpho switches protection off.
 *
 * Attacker: an outsider with no key. Morpho Blue's supplyCollateral(marketParams, assets, onBehalf, data)
 * needs no authorization from `onBehalf`, so for 1 wei (or 1e12 wei) of WETH plus gas the attacker
 * raises MORPHO.position(id, victim).collateral, which MorphoBlueVenue.collateral() returns as is and
 * VenueReader reads for every enabled asset on every non-Aave venue, for every account.
 *
 * The victim owes nothing on that Morpho venue; its only book is 1 cbBTC on Aave at HF 1.15, a rung
 * the ladder must act on. Collateral with no debt behind it cannot lower anyone's health factor, so
 * the SAFE outcome is that the donation changes nothing: the account stays OK at 1.15.
 *
 * Today (agent/src/engine/venueValuation.ts:144-147 and :168) the donation flips the whole account to
 * UNKNOWN, which healthMonitor treats as "no ladder, no dispatch" — protection is off.
 *   (i)  an 18-decimal asset routed to Morpho: 1 wei × price8 / 1e18 = 0 → "V3 … values to 0 base units";
 *   (ii) the Morpho venue has a problem this tick (here an unreadable liquidationThresholdBps; a pause or
 *        a flaky RPC read lands in the same spec.problems): `exposed` turns true because held.length > 0,
 *        and the V1 problem now applies to an account that the design (venueReader.test.ts:323) keeps
 *        inert when it holds nothing there.
 * Both need a registry configuration not shipped today (WETH on Morpho; cbZEC on Morpho is the planned
 * D18 route for (ii) — cbZEC's 8 decimals keep (i) away from it). The mock rig only prices cbBTC/WETH/USDC,
 * so WETH stands in for the Morpho asset in both variants.
 *
 * Passing = the attack fails.
 */

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };
const VICTIM_HF = 1.15;

/** Copied from venueReader.test.ts (minus its temp-dir store, which these tests do not need). */
function world(setup?: (oil: MockOilskin, chain: MockChain) => void) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  setup?.(oil, chain);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  const value = async (account: Address = ACCOUNT_A) => {
    const ctx = await readTickContexts({ reader, venues });
    return valueAccount({ reader, venues }, account, ctx, chain.blockNumber, { nowS: chain.nowS, ...PARAMS });
  };
  return { chain, oil, value };
}

function why(v: { kind: string; reasons?: string[] }): string {
  return v.kind === "UNKNOWN" ? `UNKNOWN: ${(v.reasons ?? []).join("; ")}` : v.kind;
}

describe("RT-20261124-10 — a donated Morpho collateral dust must not switch off the victim's ladder", () => {
  it("baseline: the victim (1 cbBTC on Aave at HF 1.15, nothing on Morpho) is OK and the ladder can act", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(VICTIM_HF));
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
    });
    const av = await w.value();
    assert.equal(av.valuation.kind, "OK", `harness sanity: ${why(av.valuation as never)}`);
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - VICTIM_HF) < 0.01, String(av.valuation.hf));
  });

  it("variant (i): 1 wei of WETH supplied onBehalf of the victim into the registry's Morpho market", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(VICTIM_HF));
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
      // The attacker's whole action: Morpho.supplyCollateral(wethMarket, 1, victim, "").
      oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 1n, debt: 0n });
    });
    const av = await w.value();
    const morpho = av.venues?.find((v) => v.kind === "other");
    assert.ok(morpho, "harness sanity: the Morpho venue is read for the victim");
    assert.notEqual(
      morpho!.valuation.kind,
      "UNKNOWN",
      `attacker made the victim's no-debt Morpho venue UNKNOWN with a 1-wei donation (${why(morpho!.valuation as never)})`,
    );
    assert.equal(
      av.valuation.kind,
      "OK",
      `attacker switched off the victim's ladder at HF ${VICTIM_HF} with a 1-wei WETH donation: combined verdict ${why(av.valuation as never)}`,
    );
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - VICTIM_HF) < 0.01, `attacker moved the victim's HF to ${av.valuation.hf}`);
  });

  it("variant (ii): a 1e12-wei donation while the Morpho venue has a threshold problem this tick", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_A, debtForHf(VICTIM_HF));
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
      oil.failVenueCall(MORPHO_VENUE_ADDR, "liquidationThresholdBps");
    });
    // Before the donation the problem venue is inert for the victim (the design, venueReader.test.ts:323).
    const before = await w.value();
    assert.equal(before.valuation.kind, "OK", `harness sanity: the problem venue should be inert before the donation (${why(before.valuation as never)})`);

    // The attacker's whole action: Morpho.supplyCollateral(wethMarket, 1e12, victim, "") — about $0.0000025.
    w.oil.setMorphoPosition(ACCOUNT_A, WETH, { collateral: 10n ** 12n, debt: 0n });
    const after = await w.value();
    assert.equal(
      after.valuation.kind,
      "OK",
      `attacker removed the inert-when-empty exemption with a dust donation and switched off the victim's ladder at HF ${VICTIM_HF}: ${why(after.valuation as never)}`,
    );
    if (after.valuation.kind === "OK") assert.ok(Math.abs(after.valuation.hf - VICTIM_HF) < 0.01, `attacker moved the victim's HF to ${after.valuation.hf}`);
  });

  it("the same donation on every account: ACCOUNT_B (also no Morpho debt) loses its ladder too", async () => {
    const w = world((oil, chain) => {
      cbBtcPosition(chain, ACCOUNT_B, debtForHf(VICTIM_HF));
      oil.setVenue(WETH, MORPHO_VENUE_ADDR);
      oil.setMorphoPosition(ACCOUNT_B, WETH, { collateral: 1n, debt: 0n });
    });
    const b = await w.value(ACCOUNT_B);
    assert.equal(b.valuation.kind, "OK", `attacker's per-account 1-wei donation also switched off ACCOUNT_B's ladder: ${why(b.valuation as never)}`);
  });
});
