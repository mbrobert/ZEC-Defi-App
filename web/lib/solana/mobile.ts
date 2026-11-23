/**
 * Android's in-browser Solana wallet connection is not supported (founder's decision, 2026-11-23,
 * AUDIT-2026-11-23 WB-4).
 *
 * On Android Chrome, `@solana/wallet-adapter-react` offers Solana Mobile Wallet Adapter, which reaches
 * the wallet app over `ws://localhost`. The production Content-Security-Policy allows no `ws:` and no
 * localhost (`lib/csp.mjs`, pinned by `test/csp.test.ts`), so that connection is refused. Opening the
 * policy to local websockets would also let any script on the page reach other local services. The
 * founder chose to say the path is unsupported rather than widen the policy.
 *
 * The test below mirrors the adapter's own (`getEnvironment.js` in @solana/wallet-adapter-react
 * 0.15.40): Android, and not a WebView. A wallet app's in-app browser is a WebView, or reports its
 * wallet as installed, and the adapter then takes the desktop path, which the policy allows. The
 * statement is shown only where the refused path would be offered.
 */

/** The adapter's WebView test, copied from `getEnvironment.js`'s `isWebView`. */
const WEBVIEW = /(WebView|Version\/.+(Chrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+)|; wv\).+(Chrome)\/(\d+)\.(\d+)\.(\d+)\.(\d+))/i;

/** Whether this browser is one where the wallet adapter would offer the connection the site refuses. */
export function phoneWalletConnectUnsupported(userAgent: string | undefined | null): boolean {
  if (typeof userAgent !== "string") return false;
  return /android/i.test(userAgent) && !WEBVIEW.test(userAgent);
}

/** Shown beside the Solana wallet button on those browsers. */
export const PHONE_WALLET_UNSUPPORTED =
  "Connecting a Solana wallet app from your phone's browser is not supported here. Use a computer with a Solana wallet extension.";
// A wallet app's in-app browser should take the allowed path too (see above), but nobody has tried it
// on a device, so the sentence does not offer it.
