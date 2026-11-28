/**
 * Next up 20 (e): no test or harness ever asks the bridge for a real deposit address, and only two modules talk to
 * NEAR Intents' 1Click at all. A source scan, so a later edit that adds a live call fails here before it runs:
 * - the 1Click origin appears in exactly one module (`lib/entry.ts`, which exports it) and is used only by
 *   `lib/entry.ts` and `lib/exit.ts`;
 * - no source module anywhere in the web, shared, service or keeper code writes a literal `dry: false`; only tests
 *   do, and they reach the bridge through an injected fake fetch (unit) or `page.route` (e2e).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const REPO = join(__dirname, "..", "..");
const ROOTS = ["web/lib", "web/components", "web/app", "web/test", "web/e2e", "packages/shared/src", "packages/shared/test", "services/yield/src", "services/yield/test", "agent/src", "scripts"];

function files(dir: string): string[] {
  let out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e === "node_modules" || e === "dist" || e.startsWith(".")) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out = out.concat(files(p));
    else if (/\.(ts|tsx|mjs|js)$/.test(e)) out.push(p);
  }
  return out;
}

const ALL = ROOTS.flatMap((r) => files(join(REPO, r))).map((p) => ({ path: relative(REPO, p), src: readFileSync(p, "utf8") }));
const THIS = "web/test/bridge-no-live-requests.test.ts";

test("the 1Click origin is written in one module, and only the entry and exit libraries use it", () => {
  const host = /1click\.chaindefuser\.com/;
  // Tests may name the host in an assertion (they reach it only through a fake); source modules may not.
  const isTest = (p: string) => /(^|\/)(test|e2e)\//.test(p);
  const writers = ALL.filter((f) => f.path !== THIS && host.test(f.src) && !isTest(f.path));
  assert.deepEqual(
    writers.map((f) => f.path),
    ["web/lib/entry.ts"],
    "a second place names the bridge's host"
  );
  const users = ALL.filter((f) => /\bONECLICK_ORIGIN\b/.test(f.src) && !f.path.startsWith("web/test/") && f.path !== THIS).map((f) => f.path).sort();
  assert.deepEqual(users, ["web/lib/entry.ts", "web/lib/exit.ts"]);
});

test("no literal `dry: false` outside tests that use a fake fetch, and none in any source module", () => {
  const dryFalse = /\bdry\s*:\s*false\b/;
  for (const f of ALL) {
    if (f.path === THIS || !dryFalse.test(f.src)) continue;
    // Unit tests reach the bridge through an injected fetch; the e2e specs answer every bridge request with page.route.
    const isTest = /(^|\/)(test|e2e)\//.test(f.path) || /\.(test|spec)\.tsx?$/.test(f.path);
    assert.ok(isTest, `${f.path} builds a live (dry:false) request outside a test`);
    assert.ok(!/fetch\(\s*["'`]https?:/.test(f.src) && !/globalThis\.fetch\s*\(/.test(f.src), `${f.path} pairs dry:false with a real fetch`);
  }
});
