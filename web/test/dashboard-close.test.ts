/**
 * FS-1 / FS-2 (2026-11-23, found while counting signatures for docs/FLOWS.md §9) — the dashboard's Close.
 *
 * FS-1: the unwind plan is signable only once a swap quote exists (plan.ts `quoteOk`), and SignStep's Start
 * button is disabled until the plan is signable. The quote used to be fetched only INSIDE runUnwind, which only
 * Start can call — so in live mode the Close could never begin. The page must fetch the quote itself when the
 * Close panel opens.
 *
 * FS-2: one Close per position with withdrawAmount = max broke every account holding two positions. Whether a
 * Close returns the collateral is decided by the CHAIN (execute.ts decideUnwindWithdraw: max unless the chain
 * reverts max and accepts 0), in the same prefetch, and the plan and the run both carry that one answer. A
 * decision from the page's own read was tried and rejected in review: a 30 s stale list or a silently failed
 * collateral row would send 0 where max worked and strand the collateral.
 *
 * Source scans, because the page is a React component with no unit harness; the decision itself is unit-tested
 * in execute.test.ts and the plan's wording in plan.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
const effects = [...PAGE.matchAll(/useEffect\(\(\) => \{([\s\S]*?)\n  \}, \[([^\]]*)\]\);/g)].map((m) => ({ body: m[1], deps: m[2] }));
const prefetch = effects.find((e) => e.body.includes("quoteUnwindSwap("));

test("FS-1: an effect fetches the unwind quote when the panel opens and hands it to the plan", () => {
  assert.ok(prefetch, "no useEffect calls quoteUnwindSwap — the live Close deadlocks again");
  assert.match(prefetch.body, /setLastQuote\(quote\)/, "the prefetched quote must reach the plan");
  assert.match(prefetch.body, /setLastQuote\(null\)/, "a quote for one pool must never make another pool's Close look signable");
  assert.match(prefetch.deps, /\baction\b/, "the prefetch must re-run when the panel changes");
  assert.match(prefetch.deps, /\bquoteAttempt\b/, "a failed quote must be retryable without closing the panel");
});

test("FS-2: the same effect asks the chain whether the Close may return the collateral, and the plan and run carry that answer", () => {
  assert.ok(prefetch);
  assert.match(prefetch.body, /decideUnwindWithdraw\(/);
  assert.match(prefetch.body, /setWithdrawDecision\(decision\)/);
  assert.doesNotMatch(PAGE, /unwindWithdrawsCollateral|withdrawFor\(/, "the withdrawal must not be decided from the page's own read");
  const carried = PAGE.match(/withdrawCollateral: withdrawDecision \? withdrawDecision\.withdraw : true/g) ?? [];
  assert.equal(carried.length, 2, "buildUnwindPlan and runUnwind must both carry the chain's answer");
  assert.doesNotMatch(PAGE, /withdrawCollateral:\s*(true|false)\b/, "no hard-coded withdrawal");
});

test("FS-2: a run never pushes its own quote into the panel (it could belong to another position)", () => {
  const run = PAGE.slice(PAGE.indexOf("const hash = await runUnwind("));
  assert.doesNotMatch(run.slice(0, run.indexOf(");") + 2), /setLastQuote/);
});
