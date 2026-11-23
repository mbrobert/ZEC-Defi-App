/**
 * The Content-Security-Policy header value, as a pure function of the build mode so it can be unit-tested
 * (test/csp.test.ts). Used by next.config.mjs.
 *
 * What is permissive, and why:
 *  - script-src keeps 'unsafe-inline'. Next injects inline bootstrap scripts, and the pages are client-rendered
 *    with wallet kits. A nonce-based policy ('nonce-...' with 'strict-dynamic') is the stricter next step; it is
 *    not done here because a nonce has to be minted per request in middleware and passed to every inline script,
 *    which the wallet kits do not do for their own scripts. 'unsafe-eval' is added only outside production, because
 *    Next's development server needs it.
 *  - connect-src allows any https: and wss: origin, because the RPC endpoint, the WalletConnect relay, the CoW
 *    API and the yield service URL are all set per deploy. Outside production it also allows localhost.
 *  - img-src allows https: for token and wallet icons.
 *  - frame-src is limited to WalletConnect's verification frames.
 *  - style-src and font-src name Google Fonts' two hosts and nothing else. The site's own fonts are self-hosted
 *    (next/font copies them in at build), and the Solana wallet adapter's stylesheet is served without its Google
 *    import (next.config.mjs, AUDIT-2026-11-23 WB-1), so no page fetches from Google on load. The allowance is for
 *    WalletConnect's modal (@walletconnect/ethereum-provider, @reown/appkit-ui), which loads one stylesheet from
 *    fonts.googleapis.com when a WalletConnect wallet is opened; the browser suite caught the policy blocking it
 *    (2026-11-22). Without the allowance the modal still works in a fallback face, with a console error.
 * What is strict: object-src, base-uri, form-action and frame-ancestors are closed, and production upgrades
 * any http: request to https:. Production allows no ws: and no localhost. That refuses Android's in-browser
 * Solana wallet connection (Mobile Wallet Adapter, over ws://localhost), and the founder chose on 2026-11-23 to
 * say so on the page rather than open the policy (lib/solana/mobile.ts, AUDIT-2026-11-23 WB-4).
 *
 * @param {{ nodeEnv?: string }} [opts]
 * @returns {string}
 */
export function buildCsp({ nodeEnv } = {}) {
  const prod = nodeEnv === "production";
  const directives = [
    ["default-src", "'self'"],
    ["script-src", "'self' 'unsafe-inline'" + (prod ? "" : " 'unsafe-eval'")],
    ["style-src", "'self' 'unsafe-inline' https://fonts.googleapis.com"],
    ["img-src", "'self' data: blob: https:"],
    ["font-src", "'self' data: https://fonts.gstatic.com"],
    ["connect-src", "'self' https: wss:" + (prod ? "" : " http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*")],
    ["frame-src", "'self' https://verify.walletconnect.com https://verify.walletconnect.org"],
    ["worker-src", "'self' blob:"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ].map(([k, v]) => `${k} ${v}`);
  if (prod) directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}
