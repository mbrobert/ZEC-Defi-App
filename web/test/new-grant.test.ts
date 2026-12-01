/**
 * Reduction 2 (FLOWS.md §9, 2026-11-23), and the sizing bug found while building it.
 *
 * /new sized the keeper grant from THIS position's borrow alone. account.grant replaces the permission's
 * lines, so a returning user's open shrank the keeper's budget below the account's total debt: an emergency
 * unwind could then exceed it (TokenBudgetExceeded) and the protection would fail when it mattered. The page
 * must size from the debt the account will carry AFTER the open, and refuse to size when the existing debt
 * cannot be read. Source scan; the decision itself is unit-tested in keeper.test.ts and execute.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = readFileSync(join(__dirname, "..", "app", "new", "page.tsx"), "utf8");

test("the open's grant is sized from the debt after the open, never from this borrow alone", () => {
  assert.doesNotMatch(PAGE, /grantTokenLimits\(\s*planInput\.borrowUsdc/, "the old borrow-only sizing is gone");
  assert.match(PAGE, /grantDebtUsd\(/, "the debt comes from the one shared, nullable read");
  assert.match(PAGE, /grantTokenLimits\(\s*debt\.usd \+ /, "sized from existing debt + this borrow");
});

test("reduction 2: the page asks whether a live grant already covers this open and hands the answer to the plan", () => {
  assert.match(PAGE, /grantCoversOpen\(/);
  assert.match(PAGE, /existingGrantCovers: grantCovered/);
});


test("the open's grant sizes every pool and collateral the account already holds, not only this open's", () => {
  assert.match(PAGE, /account\.lpPositions/, "held positions' pool tokens are sized");
  assert.match(PAGE, /lpUnreadable/, "an unreadable position list refuses to size");
});

test("the dashboard's grant uses the same nullable debt read, so 'grant it later from the dashboard' cannot size from 0", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(DASH, /grantDebtUsd\(/);
});

test("the dashboard re-grant refuses on an unreadable position list and carries the live grant's lines forward", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(DASH, /lpUnreadable/);
  assert.match(DASH, /mergeGrantLines\(/);
  assert.match(DASH, /readKeeperGrant\(/);
  assert.match(DASH, /complete === false/);
});

test("a grant that cannot be sized is shown on the review step, and Continue waits for it", () => {
  assert.match(PAGE, /grantSizingError/);
  assert.match(PAGE, /data-testid="grant-sizing-refused"/);
  assert.match(PAGE, /!grantSizingError/, "canNext refuses while the grant cannot be sized");
  assert.doesNotMatch(PAGE, /heldCollateral/, "a held collateral is only withdrawn, never charged — no line for it");
});


test("held pools with a token this app cannot know are skipped when sizing, and a new one does not gate the open", () => {
  assert.match(PAGE, /in BASE_TOKENS/, "held-pool tokens are filtered to known ones");
  assert.match(PAGE, /instanceof GrantTokenUnknown/, "the permanent failure is told apart from a failed read");
  assert.match(PAGE, /data-testid="grant-wont-protect"/, "and said before the button");
  assert.match(PAGE, /grantSizingComplete/);
});

test("a collateral the keeper cannot watch asks for no grant, so no sizing gate", () => {
  assert.match(PAGE, /const keeperWanted = /);
});

test("the dashboard grant refuses to size from the bundled snapshot prices", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(DASH, /canSignWithMarketSource\(source, s\.mode\)/);
});


// ---- Next up 35 (RT-20261124-1): both pages ask one chain-only question before a re-grant may drop a line ----

test("Next up 35: /new and the dashboard judge sizing complete with grantSizingComplete, never from cache-filled rows", () => {
  const DASH = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(PAGE, /grantSizingComplete\(account\)/);
  assert.match(DASH, /grantSizingComplete\(account\b/);
  assert.doesNotMatch(DASH, /view\.positions\.every\(/, "pools the indexer filled in are not evidence the chain rows were sized");
  assert.doesNotMatch(DASH, /The keeper reads the same list/, "the banner's sentence comes from lpUnreadableNote");
  assert.match(DASH, /lpUnreadableNote\(/);
  assert.match(DASH, /mergePositions\(chainRowsToShow\(account\), indexed\)/, "a partial detail read keeps the rows that read (review M1)");
});
