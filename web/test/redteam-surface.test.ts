/**
 * Red team 2026-11-21 — the page as a surface: headers, injection sinks, links, storage, the test-only switches
 * and what leaves the browser. Source scans cover app/, components/ and lib/. Passing = the attack fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ENV } from "../lib/env";
import { clearInflight, loadInflight } from "../lib/inflight";

const WEB = join(__dirname, "..");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(tsx?|mjs)$/.test(f) ? [p] : [];
  });
}
const SRC = ["app", "components", "lib"].flatMap((d) => files(join(WEB, d)));
const read = (p: string) => readFileSync(p, "utf8");
const rel = (p: string) => p.slice(WEB.length + 1);

async function config(): Promise<{ headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]>; productionBrowserSourceMaps?: boolean; poweredByHeader?: boolean }> {
  const m = await import(pathToFileURL(join(WEB, "next.config.mjs")).href);
  return m.default("phase-production-build"); // what `next build` passes, and so what ships
}

test("attack (RT-2): frame the app on another origin and clickjack 'Continue to sign' or 'Revoke' → refused by frame-ancestors and X-Frame-Options on every path", async () => {
  const c = await config();
  const rules = await c.headers();
  const all = rules.find((r) => r.source === "/:path*");
  assert.ok(all, "a rule covers every path");
  const h = Object.fromEntries(all!.headers.map((x) => [x.key.toLowerCase(), x.value]));
  assert.match(h["content-security-policy"]!, /frame-ancestors 'none'/);
  assert.equal(h["x-frame-options"], "DENY");
});

test("attack (RT-2): MIME sniffing, a downgrade to http, and paths leaking to linked sites → nosniff, HSTS, no-referrer", async () => {
  const rules = await (await config()).headers();
  const h = Object.fromEntries(rules[0]!.headers.map((x) => [x.key.toLowerCase(), x.value]));
  assert.equal(h["x-content-type-options"], "nosniff");
  assert.match(h["strict-transport-security"]!, /max-age=\d{8,}/);
  assert.equal(h["referrer-policy"], "no-referrer");
  assert.match(h["content-security-policy"]!, /base-uri 'self'/);
  assert.match(h["content-security-policy"]!, /object-src 'none'/);
});

test("attack: read the signing code from shipped source maps → production browser source maps stay off", async () => {
  const c = await config();
  assert.notEqual(c.productionBrowserSourceMaps, true);
  assert.equal(c.poweredByHeader, false);
});

test("attack: inject HTML through a pool name, token symbol, RPC or wallet error → no raw-HTML sink anywhere in the app", () => {
  for (const f of SRC) {
    const s = read(f);
    assert.doesNotMatch(s, /dangerouslySetInnerHTML|\.innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML|document\.write\(/, rel(f));
    assert.doesNotMatch(s, /\beval\(|new Function\(/, rel(f));
  }
});

test("attack: a javascript: or data: URL in a link, or a message handler another window can drive → none", () => {
  for (const f of SRC) {
    const s = read(f);
    assert.doesNotMatch(s, /href=\{?["'`]\s*(javascript|data):/i, rel(f));
    assert.doesNotMatch(s, /addEventListener\(\s*["']message["']|onmessage\s*=|window\.opener/, rel(f));
  }
});

test("attack: reverse-tabnabbing from an opened explorer tab → every target=_blank carries rel noreferrer", () => {
  for (const f of SRC) {
    const s = read(f);
    const tags = s.match(/<a\b[^>]*target="_blank"[^>]*>/gs) ?? [];
    for (const t of tags) assert.match(t, /rel="noreferrer"|rel="noopener noreferrer"/, `${rel(f)}: ${t.slice(0, 80)}`);
  }
});

test("attack: an off-site link whose host comes from runtime data → every external href is a pinned explorer/CoW/doc constant", () => {
  for (const f of SRC) {
    const s = read(f);
    for (const m of s.matchAll(/href=\{`([^`]*)`\}/g)) {
      assert.match(m[1]!, /^\$\{(BASE_CHAIN\.explorerUrl|SOLANA_ENV\.explorerUrl)\}|^https:\/\/explorer\.cow\.fi\//, `${rel(f)}: ${m[1]}`);
    }
  }
});

test("attack: switch on the mock wallet or demo mode in production with a query param, storage or a header → both are build-time env, exactly \"1\", and off here", () => {
  assert.equal(ENV.mockWallet, false);
  assert.equal(ENV.forceDemo, false);
  const env = read(join(WEB, "lib/env.ts"));
  assert.match(env, /mockWallet: mockWalletEnabled\(\{ flag: process\.env\.NEXT_PUBLIC_E2E_MOCK_WALLET, nodeEnv: process\.env\.NODE_ENV \}\)/);
  assert.match(env, /forceDemo: process\.env\.NEXT_PUBLIC_FORCE_DEMO === "1"/);
  const wagmi = read(join(WEB, "lib/wagmi.ts"));
  assert.match(wagmi, /connectors: e2eMockConnector \? \[\.\.\.connectors, e2eMockConnector\] : connectors/);
  assert.match(read(join(WEB, "components/Providers.tsx")), /\{ENV\.mockWallet && \(/);
  for (const f of SRC) assert.doesNotMatch(read(f), /e2eMockWallet["']?\)?\s*===?\s*["']1["']\s*\)\s*\|\|/, rel(f));
});

test("attack: tamper with localStorage (XSS or an extension) to change what is signed → nothing on the signing path reads storage", () => {
  for (const p of ["lib/plan.ts", "lib/execute.ts", "lib/quote.ts", "lib/cow.ts", "lib/reads.ts", "lib/solana/execute.ts", "lib/solana/instructions.ts", "lib/solana/plan.ts", "lib/solana/loop.ts"]) {
    assert.doesNotMatch(read(join(WEB, p)), /localStorage|sessionStorage|indexedDB|document\.cookie/, p);
  }
  const readers = SRC.filter((f) => /localStorage\.getItem/.test(read(f))).map(rel).sort();
  assert.deepEqual(readers, ["lib/inflight.ts", "lib/mode.tsx", "lib/notifyPrefs.tsx"]);
  // Next up 152 (founder-approved 2026-12-03): runOpen reads the browser's open guard — through exactly these four
  // helpers, and only to refuse (a tampered record can stop an open, never change what is signed). Any other storage
  // import onto the signing path fails here, so the regex above cannot be passed by moving a read behind ./inflight.
  // Review of 152: the importer set is measured over every lib file, not a hand-written list, so a new signing-path
  // module that reached the record would fail here.
  const libImporters = SRC.filter((f) => rel(f).startsWith("lib/") && rel(f) !== "lib/inflight.ts" && /["'](?:\.{1,2}\/(?:lib\/)?inflight|@\/lib\/inflight)["']/.test(read(f))).map(rel).sort();
  assert.deepEqual(libImporters, ["lib/execute.ts"]);
  const exec = read(join(WEB, "lib/execute.ts"));
  assert.equal([...exec.matchAll(/(?:from|import\()\s*["'](?:\.\/inflight|@\/lib\/inflight)["']/g)].length, 1);
  const imp = exec.match(/import \{([^}]*)\} from "\.\/inflight";/);
  assert.deepEqual(imp ? imp[1]!.split(",").map((x) => x.trim()).filter(Boolean).sort() : [], ["clearOpenSent", "markOpenLanded", "markOpenSent", "sentOpenOf"]);
});

test("attack: a tampered in-flight record (bad JSON, wrong shape) breaks the Sign page → read as nothing", () => {
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } };
  store.set("oilskin.inflight", "{not json");
  assert.equal(loadInflight(), null);
  store.set("oilskin.inflight", JSON.stringify({ steps: "x" }));
  assert.equal(loadInflight(), null);
  clearInflight();
  delete (globalThis as { window?: unknown }).window;
});

test("attack: a plaintext http endpoint shipped in the bundle → only loopback defaults use http", () => {
  for (const f of SRC) {
    for (const m of read(f).matchAll(/["'`](http:\/\/[^"'`\s]+)/g)) assert.match(m[1]!, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/, `${rel(f)}: ${m[1]}`);
  }
});

test("attack: a third-party script or font host the attacker could swap → no external <script>, fonts self-hosted by next/font", () => {
  // lib/csp.mjs is the one file allowed to NAME a font host: it is the policy's allowlist for the stylesheet
  // WalletConnect's modal loads, not a loader. Everything else in the app's own source must stay free of them.
  for (const f of SRC) {
    if (rel(f) === "lib/csp.mjs") continue;
    assert.doesNotMatch(read(f), /<script[^>]+src=|<Script\b|fonts\.googleapis\.com|googletagmanager|segment\.(io|com)|sentry/i, rel(f));
  }
});

test("attack: the wallet address leaks to analytics or a third party in a query string → the only address-bearing fetch is to the project's own service, in the path", () => {
  const fetchers = SRC.filter((f) => /\bfetch\(/.test(read(f))).map(rel).sort();
  for (const f of fetchers) assert.match(f, /^lib\/(forecast|gate|indexer|exit|solana\/yield|notify|hooks)\.tsx?$|^lib\/solana\//, f);
});
