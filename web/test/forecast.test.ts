import { test } from "node:test";
import assert from "node:assert/strict";
import { ENTRY_HF_FLOOR, reserveFractionFor } from "@zyo/shared";
import { DEMO_FORECAST_RAW, DEMO_MARKET, DEMO_SNAPSHOT_BLOCK, demoForecast } from "../lib/demo";
import {
  acknowledgmentText,
  bestPerPool,
  cellsFor,
  AERODROME_REWARDS_ENDED,
  DISCLOSURE_TEXT,
  emissionsHistoryNote,
  entryFromCell,
  findCell,
  forecastPath,
  KNOWN_REFUSALS,
  KNOWN_UNPRICED,
  normalizeForecast,
  refusalPlain,
  unpricedPlain,
  userNetAtLtv,
} from "../lib/forecast";

/** The service's unions (services/yield/src/types.ts) — pinned here so the words never lag the numbers. */
const SERVICE_REFUSALS = ["entry_hf_below_floor", "collateral_disabled", "rates_unavailable", "rates_stale", "collateral_not_active", "collateral_paused", "borrow_paused", "venue_ltv_exceeded", "pool_cannot_fund"];
const SERVICE_UNPRICED = ["rates_unavailable", "rates_stale", "emissions_unavailable", "emissions_stale", "no_emissions", "staked_liquidity_outlier", "insufficient_samples", "no_staked_liquidity", "emissions_implausible", "no_volatility_input", "net_out_of_bounds"];
const SERVICE_DISCLOSURES = ["forecast_not_advice", "model_uncertainty", "no_forecast", "emissions_dilutable", "borrow_rate_moves", "liquidation_at_chosen_hf", "impermanent_loss"];

test("demo forecast = evaluateForecast on the 2026-09-13 recording: 81 cells at the floor, 27 priced, 54 allowed, none beats the borrow on both models — and every number the wizard shows is there", () => {
  const f = demoForecast();
  assert.equal(f.source, "demo");
  assert.equal(f.entryHf, ENTRY_HF_FLOOR);
  assert.equal(f.entryHfFloor, ENTRY_HF_FLOOR);
  assert.equal(f.borrowAprPct, DEMO_MARKET.usdcBorrowAprPct, "the forecast and the market snapshot are one read");
  assert.equal(f.engineFeeBps, 1500);
  assert.equal(f.stale, false);
  assert.equal(f.cells.length, 81);
  assert.equal(f.cells.filter((c) => c.lpPriced).length, 27);
  assert.equal(f.cells.filter((c) => c.allowed).length, 54);
  assert.equal(f.cells.filter((c) => c.clearsBorrow.both === true).length, 0);
  const best = findCell(f, { poolId: "aero-cbbtc-usdc", setting: "sheltered", collateral: "cbBTC" })!;
  // The best cell as MODEL-NUMBERS-2026-09-13 publishes it (literal pins, the mutation guard).
  assert.equal(best.lpNetPct, -3.75);
  assert.equal(best.mcLpNetPct, -3.68);
  assert.equal(best.modelGapPts, -0.07, "lpNet − mcLpNet from the unrounded forms, rounded once");
  assert.equal(best.dragPct, -15.25);
  assert.equal(best.breakEvenEmissionsMultiple, 1.72);
  assert.equal(best.ltvAtEntryBps, 6902, "LT 78 % ÷ the 1.13 floor, floored to a basis point");
  assert.equal(best.drawdownToLiquidationPct, 11.5, "1 − 1/1.13 = 11.50 %");
  assert.equal(best.userNetBorrowBasis, "now");
  assert.equal(best.borrowAprAfterPct, null, "the recording has no deposit size, so no post-borrow rate");
  assert.equal(Math.round(best.poolAvailableUsd!), Math.round(DEMO_MARKET.reserves.USDC!.availableUnits!), "the liquidity picture is the snapshot's own USDC reserve read");
  assert.deepEqual(best.refusals, []);
  assert.ok(best.allowed);
  assert.deepEqual([...best.disclosures].sort(), ["borrow_rate_moves", "emissions_dilutable", "forecast_not_advice", "impermanent_loss", "liquidation_at_chosen_hf", "model_uncertainty"]);
  // The raw file is the same recording the service's own test pins.
  assert.equal((DEMO_FORECAST_RAW as { usdcReserveBlock: number }).usdcReserveBlock, DEMO_SNAPSHOT_BLOCK, "the reserve read is the snapshot's block since 2026-09-13 (one read)");
});

test("user net at the chosen LTV is the identity supply + LTV × (lpNet − borrow), reproducing the model's ladder", () => {
  const f = demoForecast();
  const best = findCell(f, { poolId: "aero-cbbtc-usdc", setting: "sheltered", collateral: "cbBTC" })!;
  // MODEL-NUMBERS-2026-09-13: −2.47 / −3.30 / −5.69 at 30 / 40 / 69.02 % (the top at the 1.13 floor). The
  // model's ladder is computed from the unrounded lpNet; the site's identity runs on the served two-decimal
  // lpNet, so the two agree to a hundredth of a point (−3.294 here against the doc's −3.30), never further.
  for (const [ltv, doc] of [[3000, -2.47], [4000, -3.3], [6902, -5.69]] as const) {
    assert.ok(Math.abs(userNetAtLtv(best, ltv)! - doc) < 0.011, `${ltv}: ${userNetAtLtv(best, ltv)} vs the doc's ${doc}`);
  }
  assert.equal(userNetAtLtv({ ...best, lpNetPct: null }, 4000), null);
  // Y-A (AUDIT-2026-11-16): the same cell funded by a Kamino loan keeps the rung-2 reserve idle on Solana, so
  // the pool's net is earned on (1 − R) of the loan while the borrow rate is paid on all of it.
  const R = reserveFractionFor(best.entryHf);
  const crossCell = { ...best, borrowVenue: "kamino" as const, lpNetPct: 20 };
  const borrowRate = (best.borrowAprAfterPct ?? best.borrowAprNowPct)!;
  assert.ok(Math.abs(userNetAtLtv(crossCell, 4000)! - (best.collateralSupplyAprPct! + 0.4 * ((1 - R) * 20 - borrowRate))) < 1e-9);
  assert.ok(Math.abs(userNetAtLtv({ ...crossCell, borrowVenue: "aave" }, 4000)! - userNetAtLtv(crossCell, 4000)! - 0.4 * R * 20) < 1e-9, "the old number was high by LTV × R × lpNet");
  // An unpriced cell has no user net, and sorts last.
  const cells = cellsFor(f, "cbBTC", 4000);
  assert.equal(cells.length, 27);
  assert.equal(cells[0]!.poolId, "aero-cbbtc-usdc");
  assert.equal(cells[0]!.setting, "sheltered");
  assert.ok(cells.slice(-18).every((c) => !c.lpPriced), "the 6 σ-less pools × 3 settings come last");
  const perPool = bestPerPool(cells, 4000);
  assert.equal(perPool.length, 9);
  assert.equal(perPool[0]!.poolId, "aero-cbbtc-usdc");
  assert.ok(new Set(perPool.map((c) => c.poolId)).size === 9);
});

test("entryFromCell: the wizard's entry shape — qualifies means beats-the-borrow-on-both, reason names why not or why unpriced, the LTV ladder is re-priced", () => {
  const f = demoForecast();
  const best = findCell(f, { poolId: "aero-cbbtc-usdc", setting: "sheltered", collateral: "cbBTC" })!;
  const e = entryFromCell(best);
  assert.equal(e.qualifies, false);
  assert.equal(e.reason, "net_below_borrow");
  assert.equal(e.lpNetPct, best.lpNetPct);
  assert.equal(e.borrowAprPct, DEMO_MARKET.usdcBorrowAprPct);
  assert.deepEqual(e.userNet.map((u) => u.ltvBps), [3000, 4000, 6902], "the registry presets: 30 / 40 / top = LT ÷ 1.13");
  assert.ok(Math.abs(e.userNet[1]!.userNetPct - -3.3) < 0.011, `${e.userNet[1]!.userNetPct} vs the doc's −3.30 at 40 %`);
  const unpriced = findCell(f, { poolId: "aero-aero-weth", setting: "sheltered", collateral: "cbBTC" })!;
  assert.equal(unpriced.lpPriced, false);
  assert.equal(entryFromCell(unpriced).reason, unpriced.lpUnpricedReason);
  const clearing = entryFromCell({ ...best, clearsBorrow: { closedForm: true, monteCarlo: true, both: true } });
  assert.equal(clearing.qualifies, true);
  assert.equal(clearing.reason, null);
  const uncertain = entryFromCell({ ...best, clearsBorrow: { closedForm: true, monteCarlo: false, both: false } });
  assert.equal(uncertain.reason, "within_model_uncertainty");
  const stale = entryFromCell({ ...best, stale: true, clearsBorrow: { closedForm: true, monteCarlo: true, both: true } });
  assert.equal(stale.qualifies, false, "stale never qualifies");
});

test("the words cover the service's unions, none is a bare code, and the acknowledgment names the position's numbers", () => {
  assert.deepEqual([...KNOWN_REFUSALS].sort(), [...SERVICE_REFUSALS].sort());
  assert.deepEqual([...KNOWN_UNPRICED].sort(), [...SERVICE_UNPRICED].sort());
  assert.deepEqual(Object.keys(DISCLOSURE_TEXT).sort(), [...SERVICE_DISCLOSURES].sort());
  for (const r of SERVICE_REFUSALS) assert.ok(refusalPlain(r).length > 30 && !refusalPlain(r).includes("_"), r);
  for (const u of SERVICE_UNPRICED) assert.ok(unpricedPlain(u).length > 30 && !unpricedPlain(u).includes("_"), u);
  for (const d of Object.values(DISCLOSURE_TEXT)) assert.ok(d.length > 40 && !/\bguarantee|risk-free|no risk\b/i.test(d));
  assert.ok(refusalPlain("something_new").length > 30, "an unknown refusal still gets a sentence");
  const f = demoForecast();
  const best = findCell(f, { poolId: "aero-cbbtc-usdc", setting: "sheltered", collateral: "cbBTC" })!;
  const lp = acknowledgmentText({ strategy: "lp", collateral: "cbBTC", cell: best, borrowAprPct: 4.828, drawdownToLiquidationPct: 48.7 });
  assert.match(lp, /USDC\/cbBTC/);
  // The sentence names THIS cell's numbers — derived from the cell, never typed.
  assert.match(lp, new RegExp(`−${Math.abs(best.lpNetPct!).toFixed(2)}%`));
  assert.match(lp, new RegExp(`stricter model says −${Math.abs(best.mcLpNetPct!).toFixed(2)}%`));
  assert.match(lp, /4\.83% a year today and that rate moves/);
  assert.match(lp, /48\.7% fall in cbBTC would liquidate/);
  assert.match(lp, /nothing here is advice or a promise/);
  assert.ok(!lp.includes("_"));
  const unpriced = findCell(f, { poolId: "aero-aero-weth", setting: "sheltered", collateral: "cbBTC" })!;
  assert.match(acknowledgmentText({ strategy: "lp", collateral: "cbBTC", cell: unpriced, borrowAprPct: 4.828, drawdownToLiquidationPct: 48.7 }), /could not price WETH\/AERO today, so I am opening it without a forecast/);
  const hold = acknowledgmentText({ strategy: "hold", collateral: "WETH", cell: null, borrowAprPct: 4.5174, drawdownToLiquidationPct: 51.8 });
  assert.match(hold, /4\.52% a year today/);
  assert.match(hold, /51\.8% fall in WETH/);
  assert.ok(!/forecast:/.test(hold));
});

test("normalizeForecast: unreadable cells are dropped, `allowed` is re-derived from the refusals and a stale payload allows nothing; the query path carries only what was given", () => {
  const raw = DEMO_FORECAST_RAW as { cells: unknown[] };
  const good = normalizeForecast(raw, "live");
  assert.equal(good.cells.length, 81);
  const withJunk = normalizeForecast({ ...raw, cells: [...raw.cells, { poolId: "nope" }, { poolId: "aero-cbbtc-usdc", setting: "sheltered", preset: "CONSERVATIVE", collateral: "cbBTC" }] }, "live");
  assert.equal(withJunk.cells.length, 81, "an unknown pool and a cell without its geometry are dropped");
  const flagLies = normalizeForecast({ ...raw, cells: raw.cells.map((c) => ({ ...(c as object), allowed: true, refusals: ["borrow_paused"] })) }, "live");
  assert.ok(flagLies.cells.every((c) => c.allowed === false), "the flag is never trusted over the list");
  const stale = normalizeForecast({ ...raw, stale: true }, "live");
  assert.ok(stale.stale && stale.cells.every((c) => !c.allowed && c.stale));
  assert.equal(forecastPath({}), "/v1/forecast");
  assert.equal(forecastPath({ collateral: "cbBTC", entryHf: 1.55, depositUsd: 39815.445 }), "/v1/forecast?collateral=cbBTC&entryHf=1.55&deposit=39815.445");
  assert.equal(forecastPath({ collateral: "WETH", depositUsd: 0, pool: "acbbtc", setting: "steady" }), "/v1/forecast?collateral=WETH&pool=acbbtc&setting=steady");
});

test("the refusal words name WHOSE rule stopped you: the entry floor is Oilskin's and says so with the numbers; the venue-dependent ones follow the cell's borrow venue", () => {
  // Oilskin's floor (1.13 since Next up 89) binds before Aave's own 81 % cap on cbBTC (Addendum 31), so this is the
  // refusal ordinary drift produces — and the words must not blame the venue for it. 8400 ÷ 1.13 = 74.33 % → 74.3 %.
  const floor = refusalPlain("entry_hf_below_floor");
  assert.match(floor, /Oilskin's own limit, not the lending venue's/);
  assert.match(floor, /floor of 1\.13/);
  assert.match(floor, /74\.3%/);
  assert.match(floor, /81%/);
  assert.match(floor, /read on 2026-11-27/);
  assert.match(floor, /Borrow less, or add collateral/);
  // The same code, a different lender, different words.
  assert.match(refusalPlain("borrow_paused", "aave"), /^Aave has paused/);
  assert.match(refusalPlain("borrow_paused", "kamino"), /^Kamino has paused/);
  assert.match(refusalPlain("pool_cannot_fund", "kamino"), /^Kamino's pool does not hold enough USDC/);
  assert.match(refusalPlain("collateral_not_active", "aave"), /^Aave is not accepting/);
  // Without a venue the sentence is still true of either, and never leaves a placeholder behind.
  for (const r of SERVICE_REFUSALS) {
    for (const venue of [undefined, null, "aave", "kamino", "something-else"]) {
      const text = refusalPlain(r, venue as string | null | undefined);
      assert.ok(!text.includes("{venue}"), `${r}/${venue}: placeholder left in the copy`);
      assert.ok(text.length > 30 && !text.includes("_"), `${r}/${venue}`);
    }
  }
  assert.match(refusalPlain("pool_cannot_fund"), /^The lending venue's pool/);
  // venue_ltv_exceeded is the venue's ceiling and says it is a different limit from Oilskin's floor
  assert.match(refusalPlain("venue_ltv_exceeded", "kamino"), /Kamino itself allows/);
  assert.match(refusalPlain("venue_ltv_exceeded", "kamino"), /different limit from Oilskin's floor/);
});

// D19 / AERO-MIGRATION §1: every Aerodrome gauge stopped paying at 2026-10-22 00:00 UTC. A forecast
// sampled before that shows rewards that no longer exist and must say so; one sampled after must not.
test("a forecast sampled before Aerodrome's rewards ended is labelled as history", () => {
  assert.equal(AERODROME_REWARDS_ENDED, "2026-10-22");
  assert.match(emissionsHistoryNote("2026-09-13T15:00:00Z"), /history, not as today/);
  assert.match(emissionsHistoryNote("2026-10-21T23:59:59Z"), /2026-10-22/);
  assert.equal(emissionsHistoryNote("2026-10-22T00:00:00Z"), "");
  assert.equal(emissionsHistoryNote("2026-11-22T12:00:00Z"), "");
  assert.equal(emissionsHistoryNote(null), "");
  assert.equal(emissionsHistoryNote(undefined), "");
  // The demo snapshot predates the end, so the demo wizard carries the note.
  assert.ok(demoForecast().emissionsSampledAt, "demo forecast has a sample time");
  assert.notEqual(emissionsHistoryNote(demoForecast().emissionsSampledAt), "");
});
