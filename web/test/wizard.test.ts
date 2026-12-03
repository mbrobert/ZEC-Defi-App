import { test } from "node:test";
import assert from "node:assert/strict";
import { ENTRY_HF_FLOOR, ladderFor, maxOfferedLtvBps } from "@zyo/shared";
import { BANNED_WORDS } from "../lib/copy";
import { DEMO_MARKET, demoForecast, demoGate } from "../lib/demo";
import { findCell } from "../lib/forecast";
import { planLoan } from "../lib/math";
import type { MarketRead } from "../lib/reads";
import { bindingPlain, hfText, clampEntryHf, defaultWizardState, deriveReview, entryHfForBorrow, hfAcknowledgmentText, hfBoundsFor, needsHfAcknowledgment, otherBooksFor } from "../lib/wizard";
import type { VenueHealth, VenueHealthRead } from "../lib/reads";

test("hfBoundsFor: the slider's stop on each asset is the smaller of the 1.13 floor and Aave's max LTV, named — the floor binds on both Base assets (cbBTC 69.02 %, WETH 73.45 %; 62.40 % and 66.40 % at the old 1.25 floor) and both marks are offered", () => {
  const btc = hfBoundsFor(DEMO_MARKET, "cbBTC")!;
  assert.equal(btc.floor, ENTRY_HF_FLOOR);
  assert.equal(btc.floor, 1.13);
  assert.equal(btc.maxLtvBps, 6902, "floor(7800 × 10000 / 11300); Aave's 7300 sits above it");
  assert.equal(btc.binding, "entry_hf_floor");
  assert.equal(btc.minHf, 1.1301, "7800 / 6902 floored to four decimals: the HF at the whole-bps LTV sits a hair above the 1.13 floor");
  assert.equal(btc.maxLtvBps, maxOfferedLtvBps(7800));
  assert.deepEqual(btc.marks.map((m) => [m.id, m.hf, m.offered]), [["sheltered", 1.55, true], ["expert", 1.3, true]]);
  assert.equal(btc.marks[1]!.why, null);
  const weth = hfBoundsFor(DEMO_MARKET, "WETH")!;
  assert.equal(weth.maxLtvBps, 7345, "floor(8300 × 10000 / 11300); Aave's 8000 sits above it");
  assert.equal(weth.minHf, 1.13, "8300 / 7345 = 1.13002…, floored to four decimals");
  assert.equal(weth.binding, "entry_hf_floor");
  // The same rule at the old 1.25 floor, passed explicitly: 62.40 % and 66.40 %, both exactly on the floor.
  const btc125 = hfBoundsFor(DEMO_MARKET, "cbBTC", 1.25)!;
  assert.equal(btc125.maxLtvBps, 6240, "floor(7800 × 100 / 125); Aave's 7300 sits above it");
  assert.equal(btc125.binding, "entry_hf_floor");
  assert.equal(btc125.minHf, 1.25);
  assert.equal(btc125.maxLtvBps, maxOfferedLtvBps(7800, 1.25));
  assert.deepEqual(btc125.marks.map((m) => [m.id, m.hf, m.offered]), [["sheltered", 1.55, true], ["expert", 1.3, true]]);
  const weth125 = hfBoundsFor(DEMO_MARKET, "WETH", 1.25)!;
  assert.equal(weth125.maxLtvBps, 6640);
  assert.equal(weth125.minHf, 1.25);
  assert.equal(weth125.binding, "entry_hf_floor");
  assert.equal(bindingPlain("entry_hf_floor", 1.25), "the registry's entry floor of 1.25");
  assert.equal(bindingPlain("entry_hf_floor", ENTRY_HF_FLOOR), "the registry's entry floor of 1.13");
  assert.equal(bindingPlain("venue_max_ltv", 1.25), "Aave's own maximum LTV for this asset");
});

test("hfBoundsFor: at the old 1.55 floor the derived top was 50.32 % (no cap clipping it any more); on a 60 % threshold the 1.13 floor gives 53.09 % (48 % at the old 1.25); Aave's LTV binds when it is the smaller, and then the marks under it say why", () => {
  const at155 = hfBoundsFor(DEMO_MARKET, "cbBTC", 1.55)!;
  assert.equal(at155.maxLtvBps, 5032);
  assert.equal(at155.minHf, 1.55);
  assert.equal(at155.binding, "entry_hf_floor");
  assert.deepEqual(at155.marks.map((x) => x.offered), [true, false], "Expert 1.30 sits under a 1.55 floor");
  assert.match(at155.marks[1]!.why!, /Expert \(1\.30\) is under the lowest health factor offered for cbBTC today, 1\.55 — the registry's entry floor of 1\.55/);
  const m: MarketRead = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, WETH: { ...DEMO_MARKET.reserves.WETH!, liquidationThresholdBps: 6000 } } };
  const low = hfBoundsFor(m, "WETH")!;
  assert.equal(low.maxLtvBps, 5309, "floor(6000 × 10000 / 11300)");
  assert.equal(low.binding, "entry_hf_floor");
  assert.equal(low.minHf, 1.1301, "6000 / 5309 floored to four decimals");
  const low125 = hfBoundsFor(m, "WETH", 1.25)!;
  assert.equal(low125.maxLtvBps, 4800, "floor(6000 × 100 / 125)");
  assert.equal(low125.binding, "entry_hf_floor");
  assert.equal(low125.minHf, 1.25);
  const venue = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, cbBTC: { ...DEMO_MARKET.reserves.cbBTC!, ltvBps: 6000 } } };
  const v = hfBoundsFor(venue, "cbBTC")!;
  assert.equal(v.binding, "venue_max_ltv");
  assert.equal(v.maxLtvBps, 6000);
  assert.equal(v.minHf, 1.3, "0.78 / 0.60: Aave's 60 % stops the slider at 1.30, above the 1.13 floor");
  assert.deepEqual(v.marks.map((x) => x.offered), [true, true], "1.30 is exactly reachable");
});

test("hfBoundsFor: an LTV→0 deprecation offers nothing (null), as do a frozen reserve and an unlisted asset", () => {
  const zero = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, cbBTC: { ...DEMO_MARKET.reserves.cbBTC!, ltvBps: 0 } } };
  assert.equal(hfBoundsFor(zero, "cbBTC"), null);
  const frozen: MarketRead = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, cbBTC: { ...DEMO_MARKET.reserves.cbBTC!, isFrozen: true } } };
  assert.equal(hfBoundsFor(frozen, "cbBTC"), null);
  assert.equal(hfBoundsFor(DEMO_MARKET, "cbZEC"), null);
});

test("the identity both ways: a typed borrow gives the HF, the HF gives the borrow back to the cent; the clamp pulls a low HF up to the 1.13 floor's stop (1.25 when that floor is passed) and lets +∞ (borrow nothing) through", () => {
  const b = hfBoundsFor(DEMO_MARKET, "cbBTC")!;
  const collateralUsd = 0.5 * DEMO_MARKET.reserves.cbBTC!.priceUsd;
  // The borrow HF 1.95 allows on 0.5 cbBTC at the snapshot price (debt = collateral × LT ÷ HF), to the cent —
  // derived from the snapshot, never typed (15,428.17 at the 2026-09-12 price, 15,434.66 at the 2026-09-13 one).
  const borrowAt195 = Math.round((collateralUsd * 0.78 / 1.95) * 100) / 100;
  const hf = entryHfForBorrow(borrowAt195, collateralUsd, 7800);
  assert.ok(Math.abs(hf - 1.95) < 1e-6, `${hf}`);
  const loan = planLoan({ collateralAmount: 0.5, collateralPriceUsd: DEMO_MARKET.reserves.cbBTC!.priceUsd, liquidationThresholdBps: 7800, entryHf: hf, borrowAprPct: DEMO_MARKET.usdcBorrowAprPct });
  assert.equal(loan.borrowUsdc.toFixed(2), borrowAt195.toFixed(2));
  assert.equal(entryHfForBorrow(0, collateralUsd, 7800), Number.POSITIVE_INFINITY);
  assert.equal(clampEntryHf(1.1, b), 1.1301, "up to 7800 / 6902, the HF at the floor's whole-bps LTV");
  assert.equal(clampEntryHf(1.2, b), 1.2, "1.20 is above the 1.13 floor now");
  assert.equal(clampEntryHf(1.2, hfBoundsFor(DEMO_MARKET, "cbBTC", 1.25)!), 1.25);
  assert.equal(clampEntryHf(1.3, b), 1.3, "the Expert mark is reachable now");
  assert.equal(clampEntryHf(1.95, b), 1.95);
  assert.equal(clampEntryHf(Number.POSITIVE_INFINITY, b), Number.POSITIVE_INFINITY);
  assert.equal(needsHfAcknowledgment(1.549), true);
  assert.equal(needsHfAcknowledgment(1.55), false);
  assert.equal(needsHfAcknowledgment(Number.POSITIVE_INFINITY), false);
});

test("the sub-mark acknowledgment names the HF, the drawdown and the first and last rungs of THAT ladder, in plain words", () => {
  const text = hfAcknowledgmentText({ entryHf: 1.3, collateral: "cbBTC", drawdownPct: 100 * (1 - 1 / 1.3), rungs: ladderFor(1.3) });
  assert.match(text, /entry health factor of 1\.30, under the Sheltered mark of 1\.55/);
  assert.match(text, /A 23\.1% fall in cbBTC/);
  assert.match(text, /a message, comes at HF 1\.27 and its last, closing the position, at 1\.05/);
  assert.match(text, /Nothing here is advice or a promise/);
  for (const w of BANNED_WORDS) assert.ok(!new RegExp(`\\b${w}\\b`, "i").test(text), `banned word ${w}`);
});

test("deriveReview (hold): every number derived; problems empty for a valid selection", () => {
  const gate = demoGate();
  const st = { ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "hold" as const } };
  const d = deriveReview(st, DEMO_MARKET, gate)!;
  assert.deepEqual(d.problems, []);
  assert.equal(d.loan.ltvBps, 4000, "LTV at entry = LT ÷ HF");
  assert.equal(d.bounds.minHf, 1.1301, "7800 / 6902: the 1.13 floor's stop on cbBTC");
  assert.equal(d.liquidationThresholdBps, 7800);
  assert.ok(Math.abs(d.loan.entryHf - 1.95) < 1e-9);
  assert.deepEqual(d.loan.rungs.map((x) => x.rung.hf), ladderFor(1.95).map((r) => r.hf), "the ladder is this entry HF's, not the floor's");
  assert.equal(d.verdict, null);
  assert.equal(d.yieldPlan, null);
  // carry = borrow cost − supply interest
  assert.ok(Math.abs(d.holdCostUsdPerYear - (d.loan.borrowCostUsdPerYear - (d.loan.collateralUsd * DEMO_MARKET.reserves.cbBTC!.supplyAprPct) / 100)) < 1e-9);
});

test("deriveReview (lp): a pool the model forecasts at a loss is priced, flagged as not beating the borrow, and NOT a problem (D4: shown, acknowledged, allowed)", () => {
  const gate = demoGate();
  const forecast = demoForecast();
  const entry = gate.verdicts.find((e) => e.poolId === "aero-cbbtc-usdc" && e.setting === "sheltered" && e.collateral === "cbBTC")!;
  const st = { ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "lp" as const, entry } };
  const d = deriveReview(st, DEMO_MARKET, gate, forecast)!;
  assert.equal(d.gateOk, false, "informational: it does not beat the borrow");
  assert.deepEqual(d.problems, [], "a negative forecast is not a problem");
  assert.equal(d.cell?.poolId, "aero-cbbtc-usdc");
  assert.equal(d.cell?.lpNetPct, entry.lpNetPct, "the review shows the gate entry's own cell");
  assert.equal(d.cell?.allowed, true);
  assert.equal(d.verdict?.lpNetPct, entry.lpNetPct);
  assert.equal(d.lpParams?.rangeWidthBps, 4500);
  assert.equal(d.lpParams?.rebalanceDelayHours, 48);
  assert.ok(d.yieldPlan && d.yieldPlan.totalUsd < 0);
  // The review's user net is the market snapshot's borrow and supply (the pinned ledger read the demo
  // is taken at) applied to the gate's lpNet (the same block): supply + 0.4 × (lpNet − borrow).
  // Computed here from the same two inputs, never typed as a result.
  const expected = DEMO_MARKET.reserves.cbBTC!.supplyAprPct + 0.4 * (entry.lpNetPct! - DEMO_MARKET.usdcBorrowAprPct);
  assert.ok(Math.abs(d.yieldPlan!.userNetPct - expected) < 0.01, `${d.yieldPlan!.userNetPct} vs ${expected}`);
});

test("deriveReview (D26): an LP choice is refused while new liquidity positions are closed, with the fixed sentence for the owner's reason code; hold is not", () => {
  const gate = demoGate();
  const forecast = demoForecast();
  const entry = gate.verdicts.find((e) => e.poolId === "aero-cbbtc-usdc" && e.setting === "sheltered" && e.collateral === "cbBTC")!;
  const lp = { ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "lp" as const, entry } };
  const closed = deriveReview(lp, DEMO_MARKET, gate, forecast, undefined, null, null, { closed: true, reason: 1 })!;
  assert.ok(closed.problems.some((p) => /closed by the registry owner: the pools' rewards stopped paying\. Holding, spot, closing and every exit are unaffected/.test(p)));
  assert.deepEqual(deriveReview(lp, DEMO_MARKET, gate, forecast, undefined, null, null, { closed: false, reason: 0 })!.problems, []);
  const hold = { ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "hold" as const } };
  assert.deepEqual(deriveReview(hold, DEMO_MARKET, gate, null, undefined, null, null, { closed: true, reason: 0 })!.problems, []);
});

test("deriveReview: the acknowledgment starts un-ticked, and the liquidity hard-refusal names the pool's balance", () => {
  assert.equal(defaultWizardState("cbBTC").acknowledged, false);
  const gate = demoGate();
  // The demo USDC pool holds 24,768,504 USDC (Addendum 13); a 0.5 cbBTC borrow at 40 % is ~$15.9 K — funded.
  const ok = deriveReview({ ...defaultWizardState("cbBTC"), strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.ok(!ok.problems.some((p) => /cannot fund/.test(p)));
  // A pool that holds less than the borrow refuses by name — the same words for every strategy kind.
  const thin: MarketRead = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, USDC: { ...DEMO_MARKET.reserves.USDC!, availableUnits: 10_000 } } };
  for (const strategy of [{ kind: "hold" as const }, { kind: "spot" as const }]) {
    const d = deriveReview({ ...defaultWizardState("cbBTC"), strategy }, thin, gate)!;
    assert.ok(d.problems.some((p) => /cannot fund this borrow right now: it holds \$10,000 USDC to lend/.test(p)), d.problems.join(" | "));
  }
  // A snapshot without the field cannot refuse (it says nothing), never refuses by accident.
  const { availableUnits: _drop, ...noField } = DEMO_MARKET.reserves.USDC!;
  const blind: MarketRead = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, USDC: noField } };
  assert.ok(!deriveReview({ ...defaultWizardState("cbBTC"), strategy: { kind: "hold" } }, blind, gate)!.problems.some((p) => /cannot fund/.test(p)));
  // A forecast cell's own safety refusals become problems; its profitability never does.
  const forecast = demoForecast();
  const cell = findCell(forecast, { poolId: "aero-cbbtc-usdc", setting: "sheltered", collateral: "cbBTC" })!;
  const refusing = { ...forecast, cells: forecast.cells.map((c) => (c === cell ? { ...c, refusals: ["borrow_paused" as const], allowed: false } : c)) };
  const entry = gate.verdicts.find((e) => e.poolId === "aero-cbbtc-usdc" && e.setting === "sheltered" && e.collateral === "cbBTC")!;
  const d = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "lp", entry } }, DEMO_MARKET, gate, refusing)!;
  assert.ok(d.problems.some((p) => /paused USDC borrowing/.test(p)));
});

test("deriveReview (lp): a clearing verdict yields a positive plan and no gate problem", () => {
  const gate = demoGate();
  const base = gate.verdicts.find((e) => e.poolId === "aero-cbbtc-usdc" && e.setting === "sheltered" && e.collateral === "cbBTC")!;
  const clearing = { ...base, qualifies: true, reason: null, lpNetPct: 12, emissionsRealizedPct: 27.25, dragPct: -15.25 };
  const view = { ...gate, verdicts: gate.verdicts.map((v) => (v === base ? clearing : v)) };
  const d = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "lp", entry: clearing } }, DEMO_MARKET, view)!;
  assert.equal(d.gateOk, true);
  assert.deepEqual(d.problems, []);
  assert.ok(d.yieldPlan!.totalUsd > 0);
});

test("deriveReview (lp): a verdict for a different collateral than chosen is refused", () => {
  const gate = demoGate();
  const entry = gate.verdicts.find((e) => e.collateral === "WETH")!;
  const d = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "lp", entry } }, DEMO_MARKET, gate)!;
  // the WETH verdict for the same pool × setting exists for cbBTC too, so it is re-fetched for cbBTC
  assert.equal(d.verdict?.collateral, "cbBTC");
});

test("deriveReview flags: missing amount, missing strategy, an HF under the 1.13 floor (and under the 1.25 one when that is passed), borrow nothing, and the sub-mark acknowledgment — the default Sheltered mark itself is offered", () => {
  const gate = demoGate();
  const d1 = deriveReview({ ...defaultWizardState("cbBTC"), amount: "0", entryHf: 1.95 }, DEMO_MARKET, gate)!;
  assert.ok(d1.problems.some((p) => /amount/i.test(p)));
  assert.ok(d1.problems.some((p) => /strategy/i.test(p)));

  // The default state carries the Sheltered mark (1.55), offered on cbBTC at the 1.13 floor: no problem.
  const dflt = deriveReview({ ...defaultWizardState("cbBTC"), strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.deepEqual(dflt.problems, []);
  assert.equal(dflt.loan.ltvBps, 5032);

  const under = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.1, strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.ok(under.problems.some((p) => /1\.10 is under the lowest offered for cbBTC today, 1\.1301 \(the registry's entry floor of 1\.13\)/.test(p)), under.problems.join(" | "));
  const under125 = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.2, strategy: { kind: "hold" } }, DEMO_MARKET, gate, null, 1.25)!;
  assert.ok(under125.problems.some((p) => /1\.20 is under the lowest offered for cbBTC today, 1\.25 \(the registry's entry floor of 1\.25\)/.test(p)), under125.problems.join(" | "));

  const none = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: Number.POSITIVE_INFINITY, strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.ok(none.problems.some((p) => /nothing to deploy/.test(p)));
  assert.equal(none.loan.borrowUsdc, 0);

  // The Expert mark (1.30) is offered and needs the acknowledgment; its ladder is 1.27 / 1.19 / 1.11 / 1.05.
  const unticked = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.3, strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.deepEqual(unticked.problems, ["Tick the acknowledgment under the slider: you chose a health factor under the Sheltered mark of 1.55."]);
  const ticked = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.3, hfAcknowledged: true, strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.deepEqual(ticked.problems, []);
  assert.equal(ticked.bounds.binding, "entry_hf_floor");
  assert.equal(ticked.bounds.minHf, 1.1301);
  assert.equal(ticked.loan.ltvBps, 6000, "floor(7800 / 1.30)");
  assert.deepEqual(ticked.loan.rungs.map((x) => x.rung.hf), [1.27, 1.19, 1.11, 1.05]);
  // Exactly on the old 1.25 floor, passed explicitly: allowed, LTV 62.40 %, and its ladder is that floor's own (1.23 / 1.16 / 1.09 / 1.05).
  const onFloor = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.25, hfAcknowledged: true, strategy: { kind: "hold" } }, DEMO_MARKET, gate, null, 1.25)!;
  assert.deepEqual(onFloor.problems, []);
  // At the stop the borrow is cut 1 % (Next up 89, as Aave's app does): 6240 × 0.99 → LTV 6177, HF 1.2626, its own ladder.
  assert.equal(onFloor.cushioned, true);
  assert.equal(onFloor.loan.ltvBps, 6177);
  assert.deepEqual(onFloor.loan.rungs.map((x) => x.rung.hf), [1.24, 1.17, 1.09, 1.05]);
  // On the 1.13 default floor: WETH's stop is exactly 1.13 (LTV 73.45 %); cbBTC's is 1.1301, the HF at its whole-bps
  // LTV of 69.02 %. Both are allowed and both carry the floor's ladder, 1.12 / 1.09 / 1.07 / 1.05.
  const onFloorWeth = deriveReview({ ...defaultWizardState("WETH"), entryHf: 1.13, hfAcknowledged: true, lowHfAcknowledged: true, strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.deepEqual(onFloorWeth.problems, []);
  assert.equal(onFloorWeth.cushioned, true);
  assert.equal(onFloorWeth.loan.ltvBps, 7271, "7345 × 0.99");
  assert.deepEqual(onFloorWeth.loan.rungs.map((x) => x.rung.hf), [1.13, 1.09, 1.07, 1.05], "the ladder of HF 1.1414");
  const onFloorBtc = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: ticked.bounds.minHf, hfAcknowledged: true, lowHfAcknowledged: true, strategy: { kind: "hold" } }, DEMO_MARKET, gate)!;
  assert.deepEqual(onFloorBtc.problems, []);
  assert.equal(onFloorBtc.cushioned, true);
  assert.equal(onFloorBtc.loan.ltvBps, 6832, "6902 × 0.99");
  assert.deepEqual(onFloorBtc.loan.rungs.map((x) => x.rung.hf), [1.13, 1.09, 1.07, 1.05], "the ladder of HF 1.1415");
});

test("deriveReview returns null when the collateral reserve is unreadable", () => {
  assert.equal(deriveReview({ ...defaultWizardState("cbBTC"), collateral: "cbZEC" }, DEMO_MARKET, demoGate()), null);
});

test("Next up 89: at the 1.13 floor the slider's stop on cbBTC is 1.1301 (7800 ÷ 6902), and a refusal at 1.13 says so to four decimals, never '1.13 is under 1.13'", () => {
  assert.equal(hfText(1.13), "1.13");
  assert.equal(hfText(1.1301), "1.1301");
  assert.equal(hfText(1.25), "1.25");
  assert.equal(hfText(1.5503), "1.5503");
  assert.equal(hfText(1.3), "1.30");
  const d = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.13, hfAcknowledged: true, strategy: { kind: "hold" } }, DEMO_MARKET, demoGate());
  const p = d?.problems.find((x) => /under the lowest offered/.test(x)) ?? "";
  assert.match(p, /A health factor of 1\.13 is under the lowest offered for cbBTC today, 1\.1301 /, p);
});

test("Next up 89: a cbBTC/WETH borrow at the slider's stop is sized 1 % under the most the floor allows (Aave's own app does ×0.99); above the stop it is untouched", () => {
  const bounds = hfBoundsFor(DEMO_MARKET, "cbBTC")!;
  const atStop = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: bounds.minHf, hfAcknowledged: true, strategy: { kind: "hold" } }, DEMO_MARKET, demoGate())!;
  const max = (atStop.loan.collateralUsd * bounds.maxLtvBps) / 10_000;
  assert.ok(Math.abs(atStop.loan.borrowUsdc - max * 0.99) < 1e-6, `${atStop.loan.borrowUsdc} vs ${max * 0.99}`);
  assert.equal(atStop.cushioned, true);
  assert.ok(atStop.loan.entryHf > bounds.minHf && Math.abs(atStop.loan.entryHf - bounds.minHf / 0.99) < 0.0005, String(atStop.loan.entryHf));
  assert.ok(atStop.problems.every((p) => !/under the lowest offered/.test(p)), atStop.problems.join(" | "));
  // HF 1.30 sits far above the stop: nothing is cut.
  const free = deriveReview({ ...defaultWizardState("cbBTC"), entryHf: 1.3, hfAcknowledged: true, strategy: { kind: "hold" } }, DEMO_MARKET, demoGate())!;
  assert.equal(free.cushioned, false);
  assert.ok(Math.abs(free.loan.entryHf - 1.3) < 1e-9);
});

test("Next up 89: under HF 1.25 a second tick names the fall that liquidates and how often ZEC fell that much in a day (the stored sample, never a typed number); the keeper's limits on a held loan; cbBTC/WETH's own moves unmeasured", async () => {
  const { needsLowHfAcknowledgment, lowHfAcknowledgmentText, LOW_HF_TICK_BELOW } = await import("../lib/wizard");
  const table = (await import("../lib/zec-falls-24h.json")).default as { rows: { fallPct: number; sharePct: number }[]; windows: number };
  assert.equal(LOW_HF_TICK_BELOW, 1.25);
  assert.equal(needsLowHfAcknowledgment(1.13), true);
  assert.equal(needsLowHfAcknowledgment(1.2499), true);
  assert.equal(needsLowHfAcknowledgment(1.25), false);
  assert.equal(needsLowHfAcknowledgment(Number.POSITIVE_INFINITY), false);
  // HF 1.13: 1 − 1/1.13 = 11.50 % → the 11.5 % row of the table.
  const row = table.rows.find((r) => r.fallPct === 11.5)!;
  const zec = lowHfAcknowledgmentText({ entryHf: 1.13, collateral: "cbZEC" });
  assert.match(zec, /an 11\.5% fall in cbZEC/);
  assert.ok(zec.includes(`ZEC fell 11.5% or more within 24 hours in ${row.sharePct}% of`), zec);
  assert.match(zec, /2 September to 28 November 2026/);
  assert.match(zec, /not a forecast/);
  // The keeper repays from USDC left in the account (agent policy.ts planAction: NOTHING only with no LP and no idle
  // USDC); once it is gone, or with protection off, only a warning comes (review of 3cb6ef4).
  assert.match(zec, /the keeper repays from it as the health factor falls/);
  assert.match(zec, /once that USDC is spent, swapped or moved out, or with protection off, nothing repays the loan, the keeper can only warn me/);
  assert.doesNotMatch(zec, /were not measured/);
  // A fall between two rows takes the smaller one (the larger, so the more cautious, share). 1 − 1/1.2 = 16.67 % → 16.5 %.
  const btc = lowHfAcknowledgmentText({ entryHf: 1.2, collateral: "cbBTC" });
  assert.ok(btc.includes(`ZEC fell 16.5% or more within 24 hours in ${table.rows.find((r) => r.fallPct === 16.5)!.sharePct}% of`), btc);
  assert.match(btc, /cbBTC's own price moves were not measured/);
  // The review refuses until it is ticked, independently of the Sheltered tick.
  const s = { ...defaultWizardState("cbBTC"), entryHf: 1.2, hfAcknowledged: true, strategy: { kind: "hold" as const } };
  assert.ok(deriveReview(s, DEMO_MARKET, demoGate())!.problems.some((p) => /second acknowledgment/.test(p)));
  assert.deepEqual(deriveReview({ ...s, lowHfAcknowledged: true }, DEMO_MARKET, demoGate())!.problems, []);
  assert.ok(!deriveReview({ ...s, entryHf: 1.3 }, DEMO_MARKET, demoGate())!.problems.some((p) => /second acknowledgment/.test(p)));
});

test("Next up 89: web/lib/zec-falls-24h.json is what scripts/gen-zec-falls.mjs makes from the stored rounds", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const out = execFileSync(process.execPath, [`${root}scripts/gen-zec-falls.mjs`, "--check"], { encoding: "utf8" });
  assert.match(out, /matches/);
});

// Next up 132: since 3c02784 the router records the account's WORST book across every venue, and the keeper runs ONE
// ladder from that record. A second open above an existing lower book is protected by the lower book's ladder.
const venue = (o: Partial<VenueHealthRead>): VenueHealthRead => ({
  venue: "0x0000000000000000000000000000000000000a01",
  kind: "aave",
  assets: ["cbBTC", "WETH"],
  current: true,
  currentFor: ["cbBTC", "WETH"],
  healthFactor: Number.POSITIVE_INFINITY,
  debtUsdc: 0,
  debtIsDust: false,
  collateral: [],
  readable: true,
  priceDisagreement: null,
  sameBookAs: null,
  ...o,
});
const health = (venues: VenueHealthRead[], healthFactor: number | null = 1): VenueHealth => ({ registry: "0x0000000000000000000000000000000000000001", venues, healthFactor, otherDebtUsdc: 0, unreadableReason: healthFactor === null ? "a venue could not be read" : null });

test("Next up 132: otherBooksFor names the lowest book on ANOTHER venue — never the one this open adds to, a dust or debt-free one, or a second read of the same book", () => {
  const aave = venue({ healthFactor: 1.3, debtUsdc: 40_000 });
  const morpho = venue({ venue: "0x0000000000000000000000000000000000000b02", kind: "other", assets: ["cbZEC"], currentFor: ["cbZEC"], healthFactor: 1.6, debtUsdc: 900 });
  assert.deepEqual(otherBooksFor(health([aave, morpho]), "cbZEC"), { worstHf: 1.3, assets: ["cbBTC", "WETH"], unreadable: false });
  assert.deepEqual(otherBooksFor(health([aave, morpho]), "cbBTC"), { worstHf: 1.6, assets: ["cbZEC"], unreadable: false }, "the Aave pool is the book a cbBTC open adds to");
  assert.equal(otherBooksFor(health([aave, venue({ ...morpho, debtIsDust: true, healthFactor: 1.01 })]), "cbBTC"), null, "dust is no book");
  assert.equal(otherBooksFor(health([aave, venue({ ...morpho, healthFactor: Number.POSITIVE_INFINITY, debtUsdc: 0 })]), "cbBTC"), null);
  assert.equal(otherBooksFor(health([aave, venue({ ...morpho, sameBookAs: aave.venue, healthFactor: 1.01 })]), "cbBTC"), null, "a second read of a book is not another book");
  const previous = venue({ venue: "0x0000000000000000000000000000000000000c03", kind: "other", assets: ["cbZEC"], current: false, currentFor: [], healthFactor: 1.2, debtUsdc: 500 });
  assert.equal(otherBooksFor(health([aave, morpho, previous]), "cbZEC")?.worstHf, 1.2, "a previous venue still owing is another book");
  // Review of feb23e0: a venue current for WETH and only PREVIOUS for cbBTC is another book for a cbBTC open.
  const movedFrom = venue({ assets: ["cbBTC", "WETH"], currentFor: ["WETH"], healthFactor: 1.3, debtUsdc: 40_000 });
  const movedTo = venue({ venue: "0x0000000000000000000000000000000000000d04", kind: "other", assets: ["cbBTC"], currentFor: ["cbBTC"] });
  assert.deepEqual(otherBooksFor(health([movedFrom, movedTo]), "cbBTC"), { worstHf: 1.3, assets: ["cbBTC", "WETH"], unreadable: false });
  // Unreadable only when ANOTHER book is: this open's own venue unreadable says nothing here.
  assert.deepEqual(otherBooksFor(health([aave, venue({ ...morpho, readable: false, healthFactor: null })], null), "cbBTC"), { worstHf: Number.NaN, assets: [], unreadable: true });
  assert.equal(otherBooksFor(health([venue({ ...aave, readable: false, healthFactor: null }), morpho], null), "cbBTC")?.worstHf, 1.6, "this open's own book unreadable is not 'another loan'");
  assert.ok(otherBooksFor(health([aave, venue({ ...morpho, priceDisagreement: "disputed" })], null), "cbBTC")?.unreadable, "a disputed price is not a number to show");
  assert.equal(otherBooksFor(null, "cbZEC"), null, "no account read (demo): nothing to say");
});

test("Next up 132: an open above a lower book elsewhere shows the ladder the chain will record — the lower book's — and says so before the button", () => {
  const st = { ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "hold" as const } };
  const d = deriveReview(st, DEMO_MARKET, demoGate(), null, undefined, null, null, null, { worstHf: 1.3, assets: ["cbZEC"], unreadable: false })!;
  assert.deepEqual(d.problems, [], "it informs; it does not refuse");
  assert.ok(d.recorded && !d.recorded.unreadable);
  if (!d.recorded || d.recorded.unreadable) return;
  assert.equal(d.recorded.hf, 1.3);
  assert.deepEqual(d.recorded.rungs.map((x) => x.rung.hf), ladderFor(1.3).map((r) => r.hf), "the recorded entry's ladder");
  const price = DEMO_MARKET.reserves.cbBTC!.priceUsd;
  for (const x of d.recorded.rungs) assert.ok(Math.abs(x.priceUsd - price * (x.rung.hf / 1.95)) < 1e-6, "priced for THIS position's 1.95");
  assert.match(d.recorded.text, /cbZEC loan is at a health factor of 1\.30, lower than this position's 1\.95/);
  assert.match(d.recorded.text, /one ladder/);
  assert.match(d.recorded.text, /While its permission is live/, "keeper protection on in the default state");
  for (const w of BANNED_WORDS) assert.ok(!new RegExp(`\\b${w}\\b`, "i").test(d.recorded.text), `banned word ${w}`);
  // This position is the lower one: the record is its own HF, nothing to say.
  assert.equal(deriveReview(st, DEMO_MARKET, demoGate(), null, undefined, null, null, null, { worstHf: 2.4, assets: ["cbZEC"], unreadable: false })!.recorded, undefined);
  // Another book unreadable: say the ladder may start lower than shown.
  const u = deriveReview(st, DEMO_MARKET, demoGate(), null, undefined, null, null, null, { worstHf: Number.NaN, assets: [], unreadable: true })!;
  assert.ok(u.recorded?.unreadable);
  assert.match(u.recorded!.text, /could not be read/);
});

test("review of feb23e0: a lowest loan under HF 1 (liquidatable) or under the ladder minimum never throws — the floor's ladder, named as such, its passed steps said; above the 2.0 cap with identical ladders nothing is said; no keeper permission is said", () => {
  const st = { ...defaultWizardState("cbBTC"), entryHf: 1.95, strategy: { kind: "hold" as const } };
  for (const worstHf of [0.98, 0, 1.1]) {
    const d = deriveReview(st, DEMO_MARKET, demoGate(), null, undefined, null, null, null, { worstHf, assets: ["cbZEC"], unreadable: false })!;
    assert.ok(d.recorded && !d.recorded.unreadable, `worst ${worstHf}`);
    if (!d.recorded || d.recorded.unreadable) continue;
    assert.deepEqual(d.recorded.rungs.map((x) => x.rung.hf), ladderFor(1.13).map((r) => r.hf), "the floor's ladder, as the keeper runs it");
    assert.match(d.recorded.text, /already under 1\.13, so it is the floor's ladder/);
    assert.match(d.recorded.text, /already past/);
  }
  const high = { ...st, entryHf: 3 };
  assert.equal(deriveReview(high, DEMO_MARKET, demoGate(), null, undefined, null, null, null, { worstHf: 2.5, assets: ["cbZEC"], unreadable: false })!.recorded, undefined, "both capped at 2.0: the same ladder, nothing to say");
  const off = deriveReview({ ...st, keeperProtection: false }, DEMO_MARKET, demoGate(), null, undefined, null, null, null, { worstHf: 1.3, assets: ["cbZEC"], unreadable: false })!;
  assert.match(off.recorded!.text, /With no keeper permission, nobody acts/);
});
