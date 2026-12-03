/**
 * Next up 19 (review of c5e44f5, Medium): on a returning account the Solana open's review described only the new slice
 * — "at a health factor of …", "if ZEC falls about N %" — while Kamino liquidates, and `borrow.rs` (`entry_hf_bps`)
 * checks, the COMBINED obligation. The review now states the whole account after the open beside the slice, and the
 * one risk line before the button is the account's. A first open (no position yet) reads exactly as before.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { demoSolanaBorrow } from "../lib/solana/yield";
import { ladderFor, MIN_LADDER_ENTRY_HF } from "@zyo/shared";
import { accountAfterOpen, accountOpenProblem, hfAcknowledgmentProblem, hfForAcknowledgment, openSteps, planSolanaOpen } from "../lib/solana/plan";
import { needsHfAcknowledgment } from "../lib/wizard";
import { liquidationRisk } from "../components/solana/wizard/SolanaReviewStep";
import { BANNED_WORDS } from "../lib/copy";

const view = demoSolanaBorrow();
const plan = () => planSolanaOpen({ collateralZec: 1, entryHf: 1.6, view })!;

test("a first open, or an empty account, has no separate account health: the slice is the account", () => {
  assert.equal(accountAfterOpen(plan(), undefined), null);
  assert.equal(accountAfterOpen(plan(), { debtUsdcUnits: 0n, collateralZecUnits: 0n }), null);
});

test("a returning account's health after the open is the combined obligation's, by Kamino's own formula", () => {
  const p = plan();
  // already 10 ZEC against debt sized at HF 1.30 — more leveraged than this open's 1.6
  const existingDebtUsdc = (10 * p.zecPriceUsd * p.ltBps) / 10_000 / 1.3;
  const existing = { debtUsdcUnits: BigInt(Math.round(existingDebtUsdc * 1e6)), collateralZecUnits: 10n * 10n ** 8n };
  const a = accountAfterOpen(p, existing, 1)!;
  const coll = 11;
  const debt = existingDebtUsdc + p.borrowUsdc;
  const hf = (coll * p.zecPriceUsd * p.ltBps) / 10_000 / debt;
  assert.ok(Math.abs(a.hf - hf) < 1e-6, `${a.hf} vs ${hf}`);
  assert.ok(a.hf < p.entryHf && a.hf > 1.3, "between the old position's 1.30 and this open's 1.6");
  assert.ok(Math.abs(a.drawdownPct - 100 * (1 - 1 / hf)) < 1e-6);
  assert.ok(Math.abs(a.liquidationPriceUsd! - debt / ((coll * p.ltBps) / 10_000)) < 1e-6);
});

test("a deposit-only top-up raises the account's health; with no debt there is nothing to liquidate", () => {
  const topUp = planSolanaOpen({ collateralZec: 1, entryHf: Number.POSITIVE_INFINITY, view })!;
  const a = accountAfterOpen(topUp, { debtUsdcUnits: 500n * 10n ** 6n, collateralZecUnits: 2n * 10n ** 8n }, 1)!;
  assert.ok(a.hf > 0 && Number.isFinite(a.hf));
  const none = accountAfterOpen(topUp, { debtUsdcUnits: 0n, collateralZecUnits: 2n * 10n ** 8n }, 1)!;
  assert.equal(none.hf, Number.POSITIVE_INFINITY);
  assert.equal(none.liquidationPriceUsd, null);
});

test("the borrow step names both health factors on a returning account, and reads exactly as before on a first open", () => {
  const p = plan();
  const first = openSteps(p, { accountExists: false, keeperConfigured: false });
  assert.match(first.find((s) => s.id === "borrow")!.sentence, /^Borrows [\d.]+ USDC from Kamino into your Oilskin account at a health factor of 1\.60\. The program refuses if the result would be under the entry floor\.$/);
  const existing = { debtUsdcUnits: 2_000n * 10n ** 6n, collateralZecUnits: 10n * 10n ** 8n };
  const account = accountAfterOpen(p, existing, 1)!;
  const back = openSteps(p, { accountExists: true, keeperConfigured: false, existing, account });
  const t = back.find((s) => s.id === "borrow")!.sentence;
  assert.match(t, /This open alone is at a health factor of 1\.60/);
  assert.match(t, new RegExp(`your whole loan after it is at ${account.hf.toFixed(2).replace(".", "\\.")}`));
  assert.match(t, /checks the whole loan/);
});

test("the risk line before the button is the account's on a returning account", () => {
  const p = plan();
  assert.equal(liquidationRisk(p), `If ZEC falls about ${Math.round(p.drawdownPct!)} %, Kamino can liquidate part of your ZEC.`, "a first open: unchanged");
  const existing = { debtUsdcUnits: 3_000n * 10n ** 6n, collateralZecUnits: 10n * 10n ** 8n };
  const a = accountAfterOpen(p, existing, 1)!;
  const line = liquidationRisk(p, a);
  assert.match(line, new RegExp(`^If ZEC falls about ${Math.round(a.drawdownPct)} %, Kamino can liquidate part of your ZEC`));
  assert.match(line, /whole loan, including what you had already borrowed/);
  for (const w of BANNED_WORDS) assert.ok(!line.toLowerCase().includes(w.toLowerCase()), w);
});

const PAGE = readFileSync(join(__dirname, "..", "app", "solana", "new", "page.tsx"), "utf8");
const REVIEW = readFileSync(join(__dirname, "..", "components", "solana", "wizard", "SolanaReviewStep.tsx"), "utf8");
test("the page hands the account's health to the review, the health-factor step, the steps and the sign step's risk line", () => {
  assert.match(PAGE, /const account = useMemo\(\(\) => \(plan \? accountAfterOpen\(plan, existing, poolView\.usdcPriceUsd \?\? 1\) : null\), \[plan, existing, poolView\.usdcPriceUsd\]\)/);
  assert.match(PAGE, /openSteps\(plan, \{ accountExists: position\?\.exists \?\? false, keeperConfigured: s\.keeperConfigured, keeperMaySell, existing, account \}\)/);
  assert.match(PAGE, /<SolanaReviewStep [^>]*account=\{account\}/);
  assert.match(PAGE, /<HfStep [^>]*account=\{account\}/);
  assert.match(PAGE, /riskLine=\{liquidationRisk\(baseline\.current\?\.plan \?\? plan!, baseline\.current\?\.account \?\? account\)\}/);
  assert.match(REVIEW, /data-testid="sol-review-account-hf"/);
});

// ---- the fresh-eyes review of this change ----

const atHf = (hf: number, zec = 10) => ({ debtUsdcUnits: BigInt(Math.round(((zec * plan().zecPriceUsd * plan().ltBps) / 10_000 / hf) * 1e6)), collateralZecUnits: BigInt(zec) * 10n ** 8n });

test("the 'under Sheltered' acknowledgment is asked about the whole loan, not only the slice the slider can never take under it", () => {
  const p = plan(); // 1.6: never under Sheltered on its own
  assert.equal(needsHfAcknowledgment(hfForAcknowledgment(p.entryHf, null)), needsHfAcknowledgment(p.entryHf), "a first open: the slice");
  const a = accountAfterOpen(p, atHf(1.28), 1)!;
  assert.ok(a.hf < 1.55);
  assert.equal(hfForAcknowledgment(p.entryHf, a), a.hf);
  assert.equal(needsHfAcknowledgment(hfForAcknowledgment(p.entryHf, a)), true, "a risky whole loan needs the tick");
});

test("on a returning account the ladder shown is the whole loan's, which the program records as the entry", () => {
  const p = plan();
  const a = accountAfterOpen(p, atHf(1.4), 1)!;
  assert.deepEqual(a.rungs, ladderFor(Math.max(a.hf, MIN_LADDER_ENTRY_HF)));
  assert.notDeepEqual(a.rungs, p.rungs);
});

test("a borrow the program would refuse for the whole loan is said before anything is signed", () => {
  const p = plan();
  const caps = { entryHfFloor: 1.25, ltvCapBps: 4_000 };
  assert.equal(accountOpenProblem(null, caps, true), null, "a first open: the slider's own bounds hold");
  // with the demo market's 65 % threshold and 40 % offered cap, the cap binds under an HF of about 1.625: well above it, no problem
  assert.equal(accountOpenProblem(accountAfterOpen(p, atHf(2), 1), caps, true), null);
  assert.match(accountOpenProblem(accountAfterOpen(p, atHf(1.5), 1), caps, true)!, /over the 40\.0 % Kamino offers/, "above the floor, over the offered loan-to-value: still refused");
  assert.match(accountOpenProblem(accountAfterOpen(p, atHf(1.1), 1), caps, true)!, /under the 1\.25 entry floor, and the program would refuse the borrow/);
  assert.match(accountOpenProblem(accountAfterOpen(p, atHf(0.9), 1), caps, true)!, /can already be liquidated/);
  assert.equal(accountOpenProblem(accountAfterOpen(p, atHf(1.1), 1), caps, false), null, "a deposit-only top-up only helps");
  // over the offered loan-to-value while the health factor is above the floor (a cap tighter than the threshold)
  const a = accountAfterOpen(p, atHf(2), 1)!;
  assert.match(accountOpenProblem(a, { entryHfFloor: 1.25, ltvCapBps: Math.floor(a.ltvBps) - 10 }, true)!, /over the [\d.]+ % Kamino offers/);
});

test("a loan already under 1.0 says it can be liquidated now, never a negative fall", () => {
  const p = plan();
  const a = accountAfterOpen(p, atHf(0.9), 1)!;
  assert.ok(a.hf < 1 && a.drawdownPct < 0);
  assert.equal(liquidationRisk(p, a), "Your whole loan can already be liquidated at today's price.");
});

test("USDC's own price enters the whole loan's health as it does the slice's", () => {
  const p = plan();
  const e = atHf(1.5);
  assert.ok(accountAfterOpen(p, e, 1.01)!.hf < accountAfterOpen(p, e, 1)!.hf);
});

test("the page gates the review on the whole loan and asks the acknowledgment about it", () => {
  assert.match(PAGE, /step === 2 \? !!plan && \(!needsHfAcknowledgment\(hfForAcknowledgment\(hf, account\)\) \|\| ackHf\)/);
  assert.match(PAGE, /step === 4 \? [^\n]*accountProblem === null/);
  assert.match(PAGE, /data-testid="sol-account-problem"/);
  const HF = readFileSync(join(__dirname, "..", "components", "solana", "wizard", "HfStep.tsx"), "utf8");
  assert.match(HF, /needsHfAcknowledgment\(hfForAcknowledgment\(entryHf, account\)\)/);
  assert.match(HF, /\(account\?\.rungs \?\? plan\.rungs\)\.map/);
});

// RT-20261128-13 backfill review of afca338 (docs/REVIEW-2026-12-03-moneypath-backfill.md, M-1): the acknowledgment
// was asked only at the health-factor step. A position that loads late (a failed read retried at the review, or the
// "review again" bounce) can put the whole loan under Sheltered at step 4 with nothing ticked.
test("the 'under Sheltered' acknowledgment is re-checked at the review: a whole loan that loads late cannot be signed unticked", () => {
  const p = plan(); // 1.6: the slice alone never asks for the tick
  assert.equal(hfAcknowledgmentProblem(p.entryHf, null, false), null, "first open, no tick needed");
  const a = accountAfterOpen(p, atHf(1.28), 1)!;
  assert.ok(a.hf > 1.13 && a.hf < 1.55, `whole loan ${a.hf}`);
  assert.equal(accountOpenProblem(a, { entryHfFloor: 1.13, ltvCapBps: null }, true), null, "above the floor: no refusal");
  assert.match(hfAcknowledgmentProblem(p.entryHf, a, false)!, /health factor step/);
  assert.equal(hfAcknowledgmentProblem(p.entryHf, a, true), null, "ticked: fine");
  for (const w of BANNED_WORDS) assert.ok(!hfAcknowledgmentProblem(p.entryHf, a, false)!.toLowerCase().includes(w.toLowerCase()), w);
  assert.match(PAGE, /step === 4 \? [^\n]*hfAcknowledgmentProblem\(hf, account, ackHf\) === null/);
  assert.match(PAGE, /data-testid="sol-ack-problem"/);
});

// Same review, L-3: the program enforces the shared entry floor; a lower floor from the yield service must not let the
// web pass a borrow the program refuses after the init, deposit and grant have landed.
test("the whole-loan floor is never below the shared entry floor the program enforces", () => {
  const p = plan();
  const a = accountAfterOpen(p, atHf(1.02), 1)!;
  assert.ok(a.hf < 1.13 && a.hf > 1, `whole loan ${a.hf}`);
  assert.match(accountOpenProblem(a, { entryHfFloor: 1.05, ltvCapBps: null }, true)!, /under the 1\.13 entry floor/);
});
