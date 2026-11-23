/**
 * AUDIT-2026-11-23, the production-bundle pass.
 *
 * WB-1: the Solana wallet adapter's stylesheet opened with a Google Fonts @import, and the root layout
 * imports it, so every page of the production build fetched from fonts.googleapis.com on load. The
 * config now serves a vendored copy without that line.
 * WB-2: the Content-Security-Policy was chosen by NODE_ENV when the config was read, so a production
 * build run with NODE_ENV=test shipped the development policy. It is now chosen by Next's phase.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const WEB = join(__dirname, "..");
const VENDORED = join(WEB, "styles", "solana-wallet-adapter.css");
const UPSTREAM = require.resolve("@solana/wallet-adapter-react-ui/styles.css");

/** The vendored file without its explanatory header comment. */
function vendoredBody(): string {
  const s = readFileSync(VENDORED, "utf8");
  const end = s.indexOf("*/");
  assert.ok(s.startsWith("/*") && end > 0, "the vendored copy starts with its header");
  return s.slice(end + 2).replace(/^\n/, "");
}

test("WB-1: the vendored wallet-adapter stylesheet is the installed one minus its Google Fonts import, and nothing else", () => {
  const upstream = readFileSync(UPSTREAM, "utf8");
  const [first, ...rest] = upstream.split("\n");
  // If this fails after an upgrade, re-copy the file (header kept) and check what its first line is now.
  assert.match(first!, /^@import url\('https:\/\/fonts\.googleapis\.com\//, "the upstream file still opens with the import this copy removes");
  assert.equal(vendoredBody(), rest.join("\n"), "the vendored copy drifted from the installed package");
  const version = JSON.parse(readFileSync(join(UPSTREAM, "..", "package.json"), "utf8")).version;
  assert.match(readFileSync(VENDORED, "utf8"), new RegExp(`wallet-adapter-react-ui ${version.replace(/\./g, "\\.")} `), "the header names the installed version");
});

test("WB-1: nothing the site serves on load reaches Google: no @import, and the config aliases the package's stylesheet to the copy", async () => {
  assert.doesNotMatch(vendoredBody(), /@import|googleapis|gstatic/);
  const m = await import(pathToFileURL(join(WEB, "next.config.mjs")).href);
  const cfg = m.default("phase-production-build");
  const config = { plugins: [] as unknown[], externals: [] as unknown[], resolve: { alias: {} as Record<string, unknown> } };
  cfg.webpack(config, { webpack: { IgnorePlugin: class {} } });
  assert.equal(config.resolve.alias["@solana/wallet-adapter-react-ui/styles.css$"], VENDORED);
  // The root layout is what pulls the stylesheet in; the alias only matters while that import exists.
  assert.match(readFileSync(join(WEB, "app", "layout.tsx"), "utf8"), /@solana\/wallet-adapter-react-ui\/styles\.css/);
});

test("WB-2: the shipped CSP follows Next's phase, not NODE_ENV — a build run with NODE_ENV=test still ships the production policy", async () => {
  // Next types NODE_ENV as read-only; the test sets it the way a shell would.
  const penv = process.env as Record<string, string | undefined>;
  const before = penv.NODE_ENV;
  try {
    for (const env of ["test", "development", undefined, "production"]) {
      if (env === undefined) delete penv.NODE_ENV;
      else penv.NODE_ENV = env;
      const m = await import(pathToFileURL(join(WEB, "next.config.mjs")).href + `?env=${env}`);
      const csp = (phase: string) => m.securityHeaders(phase).find((h: { key: string }) => h.key === "Content-Security-Policy").value as string;
      for (const phase of ["phase-production-build", "phase-production-server"]) {
        assert.doesNotMatch(csp(phase), /unsafe-eval/, `${phase} with NODE_ENV=${env}`);
        assert.doesNotMatch(csp(phase), /localhost|127\.0\.0\.1/, `${phase} with NODE_ENV=${env}`);
        assert.match(csp(phase), /upgrade-insecure-requests/, `${phase} with NODE_ENV=${env}`);
      }
      // `next dev` (the e2e suites) keeps the development policy it needs for the local services.
      assert.match(csp("phase-development-server"), /unsafe-eval/);
      assert.match(csp("phase-development-server"), /http:\/\/localhost:\*/);
    }
  } finally {
    if (before === undefined) delete penv.NODE_ENV;
    else penv.NODE_ENV = before;
  }
});
