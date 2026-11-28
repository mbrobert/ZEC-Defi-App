/**
 * Red team 2026-11-28, RT-20261128-11 (Low): 9d827bb's one rule `keeperMaySellFor` is fed two different "earlier no
 * selling" inputs, so the open and the dashboard sign different grants for the same owner.
 *
 * web/app/solana/new/page.tsx: `priorNoSell = existing?.liveGrant?.sellZecPerPeriod === 0n` (a LIVE grant only).
 * web/app/solana/page.tsx: `priorNoSell = position?.grant?.version !== undefined && position.grant.version !== 0 &&
 * position.grant.sellZecPerPeriod === 0n` (any grant record, lapsed or revoked too). An owner whose "no selling" grant
 * lapsed: a Simple-mode top-up on /solana/new signs keeperMaySell = true, while Resize on /solana signs false.
 *
 * What this proves: both pages must derive `priorNoSell` from ONE exported function in web/lib/solana/plan.ts — both
 * call the same named helper, and neither keeps its own inline `sellZecPerPeriod === 0n` expression. The behavioural
 * test shows the divergence with the pages' expressions as they stand (documentation), and the control pins the rule
 * itself: Simple mode with an earlier "no" never sells.
 *
 * Passing = the attack fails. No network: lib functions and reads of the pages' source only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as plan from "../lib/solana/plan";
import { existingFromPosition, keeperMaySellFor } from "../lib/solana/plan";

const WEB = join(__dirname, "..");
const OPEN_PAGE = readFileSync(join(WEB, "app", "solana", "new", "page.tsx"), "utf8");
const DASH_PAGE = readFileSync(join(WEB, "app", "solana", "page.tsx"), "utf8");
const PLAN = readFileSync(join(WEB, "lib", "solana", "plan.ts"), "utf8");
const NOW = 1_700_000_000;

/** The right-hand side of `const priorNoSell = …;` in a page, or null when the page has no such binding. */
function priorNoSellExpr(src: string): string | null {
  return src.match(/const\s+priorNoSell\s*=\s*([^;]+);/)?.[1]?.trim() ?? null;
}

test("control: Simple mode with an earlier 'no selling' never lets the keeper sell", () => {
  assert.equal(keeperMaySellFor({ productMode: "simple", chosen: true, priorNoSell: true }), false);
  assert.equal(keeperMaySellFor({ productMode: "simple", chosen: false, priorNoSell: false }), true);
});

test("documentation: for a lapsed 'no selling' grant the two pages' inputs disagree today", () => {
  const p = {
    exists: true,
    user: { grantEpoch: 0n },
    debtUsdcAccruedUnits: 1_000n * 10n ** 6n,
    collateralZecUnits: 10n * 10n ** 8n,
    grant: { version: 1, epoch: 0n, expiryTs: BigInt(NOW - 1), periodSecs: 86_400n, periodStartTs: BigInt(NOW - 80_000), repayUsdcPerPeriod: 1_000n * 10n ** 6n, repayUsdcSpent: 0n, sellZecPerPeriod: 0n, sellZecSpent: 0n },
  };
  const wizardPrior = existingFromPosition(p as never, NOW)?.liveGrant?.sellZecPerPeriod === 0n; // the open page's expression
  const dashPrior = p.grant.version !== 0 && p.grant.sellZecPerPeriod === 0n; // the dashboard's expression
  const open = keeperMaySellFor({ productMode: "simple", chosen: true, priorNoSell: wizardPrior });
  const resize = keeperMaySellFor({ productMode: "simple", chosen: true, priorNoSell: dashPrior });
  // recorded, not asserted equal: the fix moves both pages onto one helper (pinned below), whichever reading it keeps
  assert.ok(typeof open === "boolean" && typeof resize === "boolean");
});

test("RT-20261128-11: plan.ts exports ONE helper that decides the earlier 'no selling'", () => {
  const helpers = Object.entries(plan).filter(([name, v]) => typeof v === "function" && /prior.*no.*sell|no.*sell.*prior|earlier.*no.*sell/i.test(name));
  assert.equal(helpers.length, 1, `web/lib/solana/plan.ts exports ${helpers.length} priorNoSell helper(s): each page decides "an earlier no" on its own`);
  const name = helpers[0]![0];
  assert.match(PLAN, new RegExp(`export function ${name}\\b`), "the helper is defined in plan.ts");
});

test("RT-20261128-11: the open wizard and the dashboard both take priorNoSell from that helper, with no inline expression", () => {
  const helpers = Object.keys(plan).filter((name) => typeof (plan as Record<string, unknown>)[name] === "function" && /prior.*no.*sell|no.*sell.*prior|earlier.*no.*sell/i.test(name));
  const name = helpers[0];
  for (const [page, src] of [["app/solana/new/page.tsx", OPEN_PAGE], ["app/solana/page.tsx", DASH_PAGE]] as const) {
    assert.doesNotMatch(src, /sellZecPerPeriod\s*===\s*0n/, `${page} keeps its own "sellZecPerPeriod === 0n" reading of an earlier no`);
    const expr = priorNoSellExpr(src);
    assert.ok(name !== undefined, "no shared helper exists in plan.ts");
    const usesHelper = expr !== null ? new RegExp(`^${name}\\(`).test(expr) : new RegExp(`\\b${name}\\(`).test(src);
    assert.ok(usesHelper, `${page} derives priorNoSell as "${expr ?? "(no binding)"}", not through ${name}()`);
  }
});
