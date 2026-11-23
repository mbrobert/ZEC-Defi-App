/**
 * Reduction 1 (FLOWS.md §9, 2026-11-23): /new used to build the open plan with no `permit2Allowance`, so the
 * Permit2 approve — titled "(one time)" — was asked on every open. The page must read the wallet's allowance to
 * Permit2 for the chosen collateral and hand it to the plan. Source scan: the page has no unit harness; the
 * sign-time re-read that makes a stale page read harmless is unit-tested in execute.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = readFileSync(join(__dirname, "..", "app", "new", "page.tsx"), "utf8");

test("reduction 1: /new reads the Permit2 allowance and passes it into the open plan", () => {
  assert.match(PAGE, /readPermit2Allowance\(/, "the page must read the allowance");
  assert.match(PAGE, /permit2Allowance: permit2Allowance/, "and hand it to buildOpenPlan's input");
  const effect = [...PAGE.matchAll(/useEffect\(\(\) => \{([\s\S]*?)\n  \}, \[([^\]]*)\]\);/g)].find((m) => m[1].includes("readPermit2Allowance("));
  assert.ok(effect, "the read runs in an effect");
  assert.match(effect[2], /state\.collateral/, "a change of collateral re-reads it");
  assert.match(effect[2], /s\.address/, "a change of wallet re-reads it");
});
