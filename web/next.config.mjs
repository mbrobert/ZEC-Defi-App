import { fileURLToPath } from "node:url";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants.js";
import { buildCsp } from "./lib/csp.mjs";

/**
 * Whether Next is building or serving for production, decided by Next's own phase rather than by
 * NODE_ENV. `next build` always emits a production bundle, but NODE_ENV is whatever the shell set: a
 * build run with NODE_ENV=test froze the development policy ('unsafe-eval', localhost in connect-src)
 * into the shipped headers (AUDIT-2026-11-23, WB-2). The e2e suites run `next dev`, which keeps the
 * development policy they need.
 *
 * @param {string} phase
 */
export function isProductionPhase(phase) {
  return phase === PHASE_PRODUCTION_BUILD || phase === PHASE_PRODUCTION_SERVER;
}

/** The vendored wallet-adapter stylesheet, without its Google Fonts import (WB-1; styles/solana-wallet-adapter.css). */
export const WALLET_ADAPTER_CSS = fileURLToPath(new URL("./styles/solana-wallet-adapter.css", import.meta.url));

/**
 * Response headers on every route (red-team 2026-11-21, RT-2). The page leads to wallet signatures, so it
 * must not be framable (clickjacking a "Continue to sign" or a revoke), must not leak its paths to the
 * sites it links to, and must not be sniffed into another content type. The Content-Security-Policy comes
 * from lib/csp.mjs, which says what is permissive and why (inline scripts stay allowed; a nonce is the next step). No Cross-Origin-Opener-Policy: Coinbase Wallet's popup talks to its
 * opener, and `same-origin` would cut it.
 */
export const securityHeaders = (/** @type {string} */ phase) => [
  { key: "Content-Security-Policy", value: buildCsp({ nodeEnv: isProductionPhase(phase) ? "production" : "development" }) },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

/**
 * @param {string} phase
 * @returns {import('next').NextConfig}
 */
const nextConfig = (phase) => ({
  transpilePackages: ["@zyo/shared"],
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders(phase) }];
  },
  webpack: (config, { webpack }) => {
    // @wagmi/connectors → @base-org/account → @coinbase/cdp-sdk declares the
    // x402 payment packages as optional peers and imports them from its node
    // entry. We never take that path (Base Account payments are not used);
    // ignoring them keeps the server bundle from failing on an optional dep.
    config.plugins.push(new webpack.IgnorePlugin({ resourceRegExp: /^@x402\// }));
    config.externals.push("pino-pretty", "lokijs", "encoding");
    // MetaMask SDK's React-Native storage shim is irrelevant in a browser build.
    config.resolve.alias["@react-native-async-storage/async-storage"] = false;
    // WB-1: the package's stylesheet opens with a Google Fonts @import; serve the copy without it.
    config.resolve.alias["@solana/wallet-adapter-react-ui/styles.css$"] = WALLET_ADAPTER_CSS;
    return config;
  },
});

export default nextConfig;
