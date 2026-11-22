/** The Content-Security-Policy (web/lib/csp.mjs). Passing = the attack fails. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

async function build(nodeEnv: string): Promise<string> {
  const m = await import(pathToFileURL(join(__dirname, "../lib/csp.mjs")).href);
  return m.buildCsp({ nodeEnv });
}
const sources = (csp: string, d: string) => (csp.split("; ").find((x) => x.startsWith(d + " ")) ?? "").split(" ").slice(1);

test("attack: eval and string-to-code in production → no 'unsafe-eval' anywhere in the production policy", async () => {
  assert.doesNotMatch(await build("production"), /unsafe-eval/);
});

test("attack: load a script, frame or fetch over plain http in production → no http: or ws: source, and http is upgraded", async () => {
  const csp = await build("production");
  assert.doesNotMatch(csp, /(^|[\s;])(http|ws):/);
  assert.doesNotMatch(csp, /localhost|127\.0\.0\.1/);
  assert.match(csp, /(^|; )upgrade-insecure-requests($|;)/);
});

test("attack: a wildcard source lets any origin in → no bare * source in production", async () => {
  const csp = await build("production");
  for (const d of csp.split("; ")) assert.ok(!d.split(" ").slice(1).includes("*"), d);
});

test("attack: plugins, <base> hijack, form posts elsewhere, framing → closed in production", async () => {
  const csp = await build("production");
  assert.deepEqual(sources(csp, "object-src"), ["'none'"]);
  assert.deepEqual(sources(csp, "frame-ancestors"), ["'none'"]);
  assert.deepEqual(sources(csp, "base-uri"), ["'self'"]);
  assert.deepEqual(sources(csp, "form-action"), ["'self'"]);
  assert.deepEqual(sources(csp, "default-src"), ["'self'"]);
});

test("the wallet frames and workers still work: WalletConnect verify frames, blob workers, data and https images", async () => {
  const csp = await build("production");
  assert.deepEqual(sources(csp, "frame-src"), ["'self'", "https://verify.walletconnect.com", "https://verify.walletconnect.org"]);
  assert.deepEqual(sources(csp, "worker-src"), ["'self'", "blob:"]);
  assert.deepEqual(sources(csp, "img-src"), ["'self'", "data:", "blob:", "https:"]);
});

test("development: Next's dev server and localhost services are allowed, and nothing is upgraded", async () => {
  const csp = await build("development");
  assert.match(sources(csp, "script-src").join(" "), /'unsafe-eval'/);
  const connect = sources(csp, "connect-src");
  for (const s of ["http://localhost:*", "http://127.0.0.1:*", "ws://localhost:*", "ws://127.0.0.1:*"]) assert.ok(connect.includes(s), s);
  assert.doesNotMatch(csp, /upgrade-insecure-requests/);
  assert.deepEqual(sources(csp, "object-src"), ["'none'"]);
  assert.deepEqual(sources(csp, "frame-ancestors"), ["'none'"]);
});

test("attack: widen the policy to an arbitrary style or font host → exactly Google Fonts' two hosts are named, and only for styles and fonts", async () => {
  const { buildCsp } = await import("../lib/csp.mjs");
  const csp: string = buildCsp({ nodeEnv: "production" });
  const directive = (name: string) => csp.split("; ").find((d) => d.startsWith(name + " ")) ?? "";
  assert.equal(directive("style-src"), "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
  assert.equal(directive("font-src"), "font-src 'self' data: https://fonts.gstatic.com");
  for (const name of ["script-src", "frame-src", "worker-src", "default-src"]) assert.doesNotMatch(directive(name), /fonts\./, name);
});
