/**
 * RT-20261124-21 (High; AUDIT-2026-11-22 FS-4 on Solana): /solana/new sized the keeper grant from the top-up alone.
 * The grant replaces the keeper's budgets, so the page must hand the position it already read to both the review's
 * step sentences and the open itself, and must not let a failed or unfinished position read pass as "a fresh
 * account" (`position?.exists ?? false`). Source scan; the sizing itself is unit-tested in solana-plan.test.ts and
 * solana-open-grant.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = readFileSync(join(__dirname, "..", "app", "solana", "new", "page.tsx"), "utf8");

test("the page sizes from the position it read (existing debt, collateral and a live grant's carried spend) for the steps and the open", () => {
  assert.match(PAGE, /existingFromPosition\(position, /, "one shared reading of the position, unit-tested in solana-plan.test.ts");
  assert.match(PAGE, /openSteps\(plan, \{[^}]*existing/, "the review's sentences show the whole-position budgets");
});

test("at Sign the position is read again and the open is sized from that read; a position that moved is refused before any prompt", () => {
  assert.match(PAGE, /const fresh = await readSolanaPosition\(/);
  assert.match(PAGE, /existingFromPosition\(fresh, nowS\)/);
  // Next up 18: checked against the review's position (captured at the first Sign) plus what a previous attempt landed
  assert.match(PAGE, /if \(positionMoved\(expectedAfterLanded\(b\.existing, b\.plan, landed\), freshExisting\)\)/);
  assert.match(PAGE, /baseline\.current \?\?= \{ owner: s\.publicKey\.toBase58\(\), existing, plan, steps, keeperMaySell, account \};/, "the first attempt captures the position the review showed, and keeps it");
  assert.match(PAGE, /accountExists: fresh\.exists,\s*existing: freshExisting,/);
});

test("a live session cannot review or sign while the position read is loading, has failed, or belongs to another wallet; a failed read can be retried", () => {
  assert.match(PAGE, /const \{ position, loading: positionLoading, error: positionError, refetch: refetchPosition \} = useSolanaPosition\(\)/);
  assert.match(PAGE, /position\.owner\.equals\(s\.publicKey\)/);
  assert.match(PAGE, /step === 4 \? [^\n]*positionProblem === null/, "Continue on the review step needs the read");
  assert.match(PAGE, /data-testid="sol-position-retry"/);
});

test("a live grant that forbids selling keeps that choice, in Simple mode too", () => {
  // Next up 18b: the rule moved into lib/solana/plan.ts (keeperMaySellFor, shared with the dashboard's resize).
  assert.match(PAGE, /const keeperMaySell = keeperMaySellFor\(\{ productMode, chosen: keeperMaySellChoice, priorNoSell \}\);/);
});
