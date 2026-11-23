/**
 * AUDIT-2026-11-23 WB-4, decided 2026-11-23: Android's in-browser Solana wallet connection (Mobile Wallet
 * Adapter, over ws://localhost) is refused by the production Content-Security-Policy, and the site says
 * it is unsupported rather than widening the policy.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PHONE_WALLET_UNSUPPORTED, phoneWalletConnectUnsupported } from "../lib/solana/mobile";
import { bannedWordsIn } from "../lib/copy";
import { buildCsp } from "../lib/csp.mjs";

const WEB = join(__dirname, "..");

test("WB-4: the statement shows exactly where the adapter would offer the refused connection — Android, not a WebView", () => {
  const androidChrome = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
  const androidWebView = "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36";
  const androidFirefox = "Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0";
  const iPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  assert.equal(phoneWalletConnectUnsupported(androidChrome), true);
  assert.equal(phoneWalletConnectUnsupported(androidFirefox), true);
  assert.equal(phoneWalletConnectUnsupported(androidWebView), false, "a wallet app's in-app browser takes the desktop path");
  assert.equal(phoneWalletConnectUnsupported(iPhone), false, "the adapter offers no mobile connection on iOS");
  assert.equal(phoneWalletConnectUnsupported(mac), false);
  for (const v of [undefined, null, ""]) assert.equal(phoneWalletConnectUnsupported(v), false);
});

test("WB-4: the WebView test is the adapter's own, so the two cannot disagree about where the path is offered", () => {
  // The package's exports map hides the file; reach it from the resolved entry (lib/cjs/index.js).
  const entry = require.resolve("@solana/wallet-adapter-react");
  const adapter = readFileSync(join(entry, "..", "..", "esm", "getEnvironment.js"), "utf8");
  const ours = readFileSync(join(WEB, "lib", "solana", "mobile.ts"), "utf8");
  const theirs = /function isWebView\(userAgentString\) \{\s*return (\/.+\/i)\.test\(userAgentString\);/.exec(adapter);
  assert.ok(theirs, "the adapter still has an isWebView regex; if this fails after an upgrade, re-read getEnvironment.js");
  assert.ok(ours.includes(`const WEBVIEW = ${theirs![1]};`), "lib/solana/mobile.ts copies the installed adapter's WebView regex");
  assert.match(adapter, /\/android\/i\.test\(userAgentString\)/);
});

test("WB-4: the decision holds — the production policy still refuses local websockets, and the sentence is plain", () => {
  const prod = buildCsp({ nodeEnv: "production" });
  assert.doesNotMatch(prod, /ws:\/\/|localhost/);
  assert.deepEqual(bannedWordsIn(PHONE_WALLET_UNSUPPORTED), []);
  assert.match(PHONE_WALLET_UNSUPPORTED, /not supported/);
  // Both Solana pages connect through the one button, which carries the statement.
  const button = readFileSync(join(WEB, "components", "solana", "SolanaWalletButton.tsx"), "utf8");
  assert.match(button, /phoneWalletConnectUnsupported\(navigator\.userAgent\)/);
  assert.match(button, /PHONE_WALLET_UNSUPPORTED/);
  for (const page of [join("app", "solana", "page.tsx"), join("components", "solana", "wizard", "SolanaSignStep.tsx")]) {
    const src = readFileSync(join(WEB, page), "utf8");
    assert.match(src, /<SolanaWalletButton \/>/, page);
    assert.doesNotMatch(src, /WalletMultiButton/, `${page} must connect through SolanaWalletButton`);
  }
});
