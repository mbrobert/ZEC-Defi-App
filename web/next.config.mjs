/**
 * Response headers on every route (red-team 2026-11-21, RT-2). The page leads to wallet signatures, so it
 * must not be framable (clickjacking a "Continue to sign" or a revoke), must not leak its paths to the
 * sites it links to, and must not be sniffed into another content type. The Content-Security-Policy here
 * is deliberately the part that cannot break a wallet kit: framing, <base>, plugins and form targets. A
 * script-src policy needs the connector kits' origins listed and a nonce from middleware; that is the
 * next step and is not done here. No Cross-Origin-Opener-Policy: Coinbase Wallet's popup talks to its
 * opener, and `same-origin` would cut it.
 */
export const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ["@zyo/shared"],
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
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
    return config;
  },
};

export default nextConfig;
