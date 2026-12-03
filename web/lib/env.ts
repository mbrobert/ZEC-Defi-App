/**
 * Runtime configuration. Everything here is PUBLIC (NEXT_PUBLIC_*): the web
 * app holds no secrets, signs nothing itself, and never broadcasts on the
 * user's behalf — the wallet does.
 */

import { getAddress } from "viem";
import { chainTable, isSupportedChainId } from "@zyo/shared";
import { mockWalletEnabled } from "./mock-wallet-flag";

const CHAIN_ID_RAW = process.env.NEXT_PUBLIC_CHAIN_ID ?? "8453";
const CHAIN_ID_NUM = /^\d+$/.test(CHAIN_ID_RAW.trim()) ? Number(CHAIN_ID_RAW) : NaN;

/**
 * Why a service URL may not be used in a production build, in plain words, or null when it may. Outside
 * production anything goes (the default is the local yield service). In production the URL must be https,
 * must not name this machine or an internal network address, and must not carry a username or password.
 */
export function serviceUrlProblem(url: string, nodeEnv: string | undefined): string | null {
  if (nodeEnv !== "production") return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "The service address is not a valid web address.";
  }
  if (u.protocol !== "https:") return "The service address must start with https://.";
  if (u.username || u.password) return "The service address must not contain a username or password.";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "[::]" || host === "0.0.0.0") return "The service address points at this machine, not a hosted service.";
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return "The service address points at an internal network, not a hosted service.";
  }
  if (host.startsWith("[")) {
    // IPv6 literal: refuse loopback, unique-local (fc00::/7), link-local (fe80::/10) and IPv4-mapped forms.
    if (/^\[(::1?|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|::ffff:)/.test(host)) return "The service address points at an internal network, not a hosted service.";
  }
  return null;
}

/**
 * A service URL that is safe to fetch in this build. A bad one in production becomes the reserved `.invalid`
 * address (RFC 2606: it never resolves), so every read fails and takes the same path as an unreachable service:
 * the hooks fall back to the demo numbers, and the sign gates refuse to sign in a live session on those.
 * Nothing throws at import time.
 */
const SERVICE_UNCONFIGURED = "https://service-not-configured.invalid";
function usableServiceUrl(url: string): string {
  return serviceUrlProblem(url, process.env.NODE_ENV) === null ? url : SERVICE_UNCONFIGURED;
}
const YIELD_URL_RAW = process.env.NEXT_PUBLIC_YIELD_URL ?? "http://localhost:8787";
const INDEXER_URL_RAW = process.env.NEXT_PUBLIC_INDEXER_URL ?? process.env.NEXT_PUBLIC_YIELD_URL ?? "http://localhost:8787";

export const ENV = {
  /**
   * Chain this build reads and signs on: 8453 (Base, the product) or 84532 (Base Sepolia, the
   * rehearsal). Anything else fails at load in lib/chain.ts, by name — never a mainnet address on
   * the wrong chain (slice 6, 2026-09-10).
   */
  chainId: CHAIN_ID_NUM,
  /** JSON-RPC used for reads: the chain's public endpoint by default; override per deploy. */
  baseRpcUrl: process.env.NEXT_PUBLIC_BASE_RPC_URL ?? (isSupportedChainId(CHAIN_ID_NUM) ? chainTable(CHAIN_ID_NUM).rpcDefault : "https://mainnet.base.org"),
  /**
   * Base Sepolia's cbZEC and AERO are deploy-time doubles (DeploySepolia's MockB20 / MockERC20):
   * required there, by name; refused on mainnet, where both are pinned.
   */
  cbzecAddress: process.env.NEXT_PUBLIC_CBZEC_ADDRESS ?? "",
  aeroAddress: process.env.NEXT_PUBLIC_AERO_ADDRESS ?? "",
  /** Yield service (services/yield): /v1/gate, /v1/rates, /v1/pools. */
  yieldUrl: usableServiceUrl(YIELD_URL_RAW),
  /** Set when the yield service URL was refused in this build (production only); null otherwise. */
  yieldUrlProblem: serviceUrlProblem(YIELD_URL_RAW, process.env.NODE_ENV),
  /** Indexer cache for the dashboard (the yield service's account view). Chain is the authority. */
  indexerUrl: usableServiceUrl(INDEXER_URL_RAW),
  indexerUrlProblem: serviceUrlProblem(INDEXER_URL_RAW, process.env.NODE_ENV),
  /**
   * WalletConnect Cloud project id. Required by WalletConnect-based wallets
   * only; injected (EIP-6963) and Coinbase Wallet work without it. The
   * placeholder makes WalletConnect show but fail to pair until a real id is set.
   */
  walletConnectProjectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "",
  /** CoW app code stamped on every order's app-data. */
  cowAppCode: process.env.NEXT_PUBLIC_COW_APP_CODE ?? "oilskin",
  /**
   * Oilskin contracts, filled from docs/DEPLOYMENTS.md after the founder's deploy. Unset = writes
   * disabled, reads skipped. The router's registry, LP venues and swap adapter are PINNED here too
   * (RT-20261124-8): readDeployment reads them from the router and refuses any answer that differs,
   * because the read RPC can lie and Claim names the LP venue as a callback target the owner signs.
   * Each is read literally (`process.env.NEXT_PUBLIC_…`) so Next.js inlines it into the client bundle.
   */
  oilskinFactory: process.env.NEXT_PUBLIC_OILSKIN_FACTORY ?? "",
  oilskinRouter: process.env.NEXT_PUBLIC_OILSKIN_ROUTER ?? "",
  oilskinRegistry: process.env.NEXT_PUBLIC_OILSKIN_REGISTRY ?? "",
  oilskinLpVenue: process.env.NEXT_PUBLIC_OILSKIN_LP_VENUE ?? "",
  oilskinSwapAdapter: process.env.NEXT_PUBLIC_OILSKIN_SWAP_ADAPTER ?? "",
  /** The direct Slipstream venue: an address, or exactly `none` for a deployment without one (Base Sepolia). */
  oilskinLpVenueDirect: process.env.NEXT_PUBLIC_OILSKIN_LP_VENUE_DIRECT ?? "",
  /**
   * The Base cbZEC lane's own pins (founder, 2026-11-27): the GuardedMorphoBlueVenue the registry points cbZEC at,
   * and its Chainlink entry guard. Each an address, or both exactly `none` for a deployment without the lane. Unlike
   * the pins above they never switch the deployment off: a missing or mismatched one closes the cbZEC lane only,
   * because the registry's `venueOf(cbZEC)` can legitimately move behind its timelock.
   */
  oilskinCbzecVenue: process.env.NEXT_PUBLIC_OILSKIN_CBZEC_VENUE ?? "",
  oilskinCbzecGuard: process.env.NEXT_PUBLIC_OILSKIN_CBZEC_GUARD ?? "",
  /** Oilskin keeper address (optional): enables the revocable protection grant step. */
  oilskinKeeper: process.env.NEXT_PUBLIC_OILSKIN_KEEPER ?? "",
  /**
   * RT-20261126-14: keeper addresses this deployment has RETIRED (comma-separated), set by the operator when the
   * keeper key is rotated. A grant to a retired key stays live on chain until it expires or the owner revokes it;
   * the dashboard reads each one and offers the revoke. The chain keeps no list of grantees, so this pin is the source.
   */
  oilskinRetiredKeepers: process.env.NEXT_PUBLIC_OILSKIN_RETIRED_KEEPERS ?? "",
  /**
   * Door 1 — the bridge-out (MASTER-PLAN Next up 20): Solana ZEC or USDC after the Solana close, or
   * USDC on Base after the unwind, out as native ZEC to a t1/t3. OFF, and shipped that way deliberately:
   * the route's out-direction questions are not answered (ZEC_EXIT_OPEN_QUESTIONS). Exactly "1" turns it
   * on; anything else — unset, "true", a typo — leaves it shut. The flag is not sufficient either: the page
   * asks the yield service's /v1/exit-readiness first, which answers facts-missing until a facts file
   * carries Door 1's readiness line, and no quote is asked of the bridge before.
   */
  zecExitEnabled: process.env.NEXT_PUBLIC_ZEC_EXIT_ENABLED === "1",
  /**
   * The in-app ZEC entry — bridging native ZEC into Solana through the ZecBridgeIn component, which
   * no page mounts yet (docs/MASTER-PLAN.md D16, stage 1 item 3). OFF, like Door 1 above: the
   * entry's questions are not answered. Exactly "1" turns it on. The flag is not sufficient: the
   * component asks the yield service's /v1/entry-readiness first, which answers facts-missing until
   * a facts file carries the entry's own readiness line, and no quote is asked of the bridge before.
   */
  zecEntryEnabled: process.env.NEXT_PUBLIC_ZEC_ENTRY_ENABLED === "1",
  /** Force demo mode regardless of wallet state (used by e2e). */
  forceDemo: process.env.NEXT_PUBLIC_FORCE_DEMO === "1",
  /** Registers wagmi's test-only mock connector (used by e2e to exercise the connected wallet pill). Exactly "1" and never in a production build (lib/mock-wallet-flag.ts). */
  mockWallet: mockWalletEnabled({ flag: process.env.NEXT_PUBLIC_E2E_MOCK_WALLET, nodeEnv: process.env.NODE_ENV }),
} as const;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** The router views the web signs over, as pinned by the build (RT-20261124-8). `lpVenueDirect: null` = pinned none. */
export interface DeploymentPins {
  registry: `0x${string}`;
  lpVenue: `0x${string}`;
  swapAdapter: `0x${string}`;
  lpVenueDirect: `0x${string}` | null;
}

/**
 * Pure parser for the four pin variables. Any missing or malformed value → null, so a half-filled env
 * leaves writes off instead of signing against a half-pinned deployment. The direct venue is an
 * address or exactly `none` (trimmed, any case); an empty value is malformed, never `none`. Every
 * address comes back checksummed, whatever case it was typed in.
 */
export function parseDeploymentPins(raw: { registry?: string; lpVenue?: string; swapAdapter?: string; lpVenueDirect?: string }): DeploymentPins | null {
  // Checksummed on the way in: the comparison is case-blind, but the pin is what gets encoded into
  // the signed call, and viem refuses an address whose mixed case is not a valid checksum.
  const addr = (v: string | undefined): `0x${string}` | null => {
    const t = (v ?? "").trim();
    return ADDRESS_RE.test(t) ? getAddress(t.toLowerCase()) : null;
  };
  const registry = addr(raw.registry);
  const lpVenue = addr(raw.lpVenue);
  const swapAdapter = addr(raw.swapAdapter);
  if (!registry || !lpVenue || !swapAdapter) return null;
  const directRaw = (raw.lpVenueDirect ?? "").trim();
  if (directRaw.toLowerCase() === "none") return { registry, lpVenue, swapAdapter, lpVenueDirect: null };
  const lpVenueDirect = addr(directRaw);
  if (!lpVenueDirect) return null;
  return { registry, lpVenue, swapAdapter, lpVenueDirect };
}

/** This build's deployment pins, or null when any of the four is missing or malformed. */
export function deploymentPins(): DeploymentPins | null {
  return parseDeploymentPins({
    registry: ENV.oilskinRegistry,
    lpVenue: ENV.oilskinLpVenue,
    swapAdapter: ENV.oilskinSwapAdapter,
    lpVenueDirect: ENV.oilskinLpVenueDirect,
  });
}

/** The cbZEC lane's pins as parsed: both addresses, both `none`, unset, or anything else (named). */
export type CbzecPins =
  | { status: "pinned"; venue: `0x${string}`; guard: `0x${string}` }
  | { status: "none" }
  | { status: "unset" }
  | { status: "malformed"; why: string };

/** Pure parser for the two cbZEC lane pins. Never throws; anything but a clean pair keeps the lane shut. */
export function parseCbzecPins(raw: { venue?: string; guard?: string }): CbzecPins {
  const v = (raw.venue ?? "").trim();
  const g = (raw.guard ?? "").trim();
  if (v === "" && g === "") return { status: "unset" };
  const isNone = (x: string) => x.toLowerCase() === "none";
  if (isNone(v) && isNone(g)) return { status: "none" };
  if (ADDRESS_RE.test(v) && ADDRESS_RE.test(g)) return { status: "pinned", venue: getAddress(v.toLowerCase()), guard: getAddress(g.toLowerCase()) };
  return { status: "malformed", why: `NEXT_PUBLIC_OILSKIN_CBZEC_VENUE and _CBZEC_GUARD must both be addresses, or both exactly "none" (got "${v || "unset"}" and "${g || "unset"}")` };
}

/** This build's cbZEC lane pins. */
export function cbzecPins(): CbzecPins {
  return parseCbzecPins({ venue: ENV.oilskinCbzecVenue, guard: ENV.oilskinCbzecGuard });
}

/** Writes need the factory, the router AND the deployment pins (RT-20261124-8); any one missing → writes off. */
export function contractsConfigured(): boolean {
  return ADDRESS_RE.test(ENV.oilskinFactory) && ADDRESS_RE.test(ENV.oilskinRouter) && deploymentPins() !== null;
}
