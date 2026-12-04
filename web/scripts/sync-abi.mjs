#!/usr/bin/env node
/**
 * sync-abi — regenerate lib/abi/oilskin.generated.ts from the compiled
 * artifact bundle contracts/abi/oilskin-abi.json (itself generated from
 * contracts/out by the contracts engineer's verify-abi.mjs --write).
 *
 * The web encodes ONLY from the generated file; test/abi.test.ts re-reads the
 * artifact and fails on any drift (AUDIT-FINDINGS Part 4: the ABI seam broke
 * twice when areas encoded from a written document).
 *
 *   node scripts/sync-abi.mjs
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, "../../contracts/abi/oilskin-abi.json");
const raw = readFileSync(src, "utf8");
const bundle = JSON.parse(raw);
const hash = createHash("sha256").update(raw).digest("hex");

/** Contract → functions/events/errors the web needs. Everything else is left out on purpose. */
const WANT = {
  // fundCore: the perps leg's HyperEVM arrival, [receiveMessage, fundCore] in one owner transaction (FLOWS.md §9 row 5).
  HyperliquidPerpVenue: { functions: ["fundCore"], events: ["CoreFunded"], errors: true },
  OilskinAccountFactory: { functions: ["accountOf", "isDeployed", "createAccount", "createAccountAndExec"], events: ["AccountCreated"], errors: true },
  OilskinAccount: { functions: ["owner", "exec", "execWithCallback", "execBatch", "execAsKeeper", "grant", "revoke", "revokeAll", "grantOf", "grantEpoch", "grantTokens", "tokenBudgetOf", "MAX_PERIPHERAL_DEPTH", "PERMIT2", "FACTORY"], events: ["Executed", "Granted", "Revoked", "KeeperSpend"], errors: true },
  // openLpOnly / setSolanaRecipient / solanaRecipient: the loop's Base arrival, one owner transaction (FLOWS.md §9 reduction 3).
  StrategyRouter: { functions: ["openLeveragedLp", "openBorrowOnly", "openLpOnly", "setSolanaRecipient", "solanaRecipient", "setKeeperAsset", "keeperAssetAllowed", "unwind", "sweep", "REGISTRY", "LP_VENUE", "LP_VENUE_DIRECT", "SWAP", "SWAP_DIRECT", "PERMIT2", "USDC"], events: ["LeveragedLpOpened", "BorrowOnlyOpened", "LpOnlyOpened", "LeveragedLpUnwound", "VenueRepaid", "VenueWithdrawn", "Swept"], errors: true },
  SnuggleLpVenue: { functions: ["positionsOf", "claim", "close", "closeMany", "increase", "poolTokens", "poolOf", "ownedPool", "poolSqrtPriceX96", "performanceBps", "MIN_WIDTH_BPS", "MAX_WIDTH_BPS", "MAX_BAND_BPS", "MAX_REBALANCE_DELAY", "REWARD_TOKEN", "treasury", "ENGINE"], events: ["LpOpened", "LpClosed", "PerformanceFee"], errors: true },
  // The direct venue over Aero's USDC/cbZEC pool (D19; changed in place to Aero's gauge in 7b-1): the same
  // ILpVenue surface the dashboard drives, plus the static range it shows, the pool/gauge it binds to, the
  // penalty window in blocks, and `claimDeferred` for emissions a close could not mint at the time.
  SlipstreamLpVenue: { functions: ["positionsOf", "claim", "claimDeferred", "close", "closeMany", "increase", "poolTokens", "poolOf", "ownedPool", "poolSqrtPriceX96", "positionRange", "unstakedOverflow", "earlyWithdrawPenalty", "performanceBps", "MIN_WIDTH_BPS", "MAX_WIDTH_BPS", "MAX_BAND_BPS", "REWARD_TOKEN", "treasury", "POOL", "POOL_ID", "NPM", "GAUGE", "SWAP", "TOKEN0", "TOKEN1", "TICK_SPACING"], events: ["LpOpened", "LpMinted", "LpClosed", "PerformanceFee", "StakeSkipped", "SwappedToRatio", "RefundLeft", "ClaimRefused", "DeferredRewardsClaimed"], errors: true },
  SlipstreamPoolSwapAdapter: { functions: ["minOutFor", "MAX_SLIPPAGE_BPS", "BPS", "POOL", "TOKEN0", "TOKEN1", "TICK_SPACING"], events: ["Swapped"], errors: true },
  ISnuggleVault: { functions: ["positions", "userPositions", "approvedPools"], events: [], errors: false },
  AaveV3Venue: { functions: ["supply", "borrow", "repay", "withdraw", "healthFactor", "liquidationThresholdBps", "maxLtvBps", "debt", "collateral", "borrowRateRay", "enabled", "assetPrice", "PROVIDER"], events: [], errors: true },
  // The venue-aware account read (lib/reads.ts readVenueHealth) talks to WHATEVER venue the registry
  // names through this interface — the Aave venue, the Morpho venue, a future one (audit wave 2, M-HIGH-2).
  ICollateralVenue: { functions: ["healthFactor", "liquidationThresholdBps", "maxLtvBps", "debt", "collateral", "borrowRateRay", "enabled"], events: [], errors: false },
  // lpEntriesClosed / lpEntriesReason: D26, the owner's switch over new liquidity positions and its reason code (readDeployment, runOpen; RT-20261129-8).
  CollateralRegistry: { functions: ["maxOfferedLtvBps", "entryHfForLtv", "entryHfFloorWad", "config", "isEnabled", "venueOf", "previousVenues", "assets", "pendingVenue", "pendingPreviousVenueRemoval", "TIMELOCK_DELAY", "lpEntriesClosed", "lpEntriesReason"], events: ["VenueChangeProposed", "VenueChangeAccepted", "VenueChangeCancelled", "LpEntriesClosed"], errors: true },
  AerodromeSwapAdapter: { functions: ["minOutFor", "MAX_SLIPPAGE_BPS", "BPS", "ROUTER"], events: ["Swapped"], errors: true },
  IPermit2: { functions: ["permitTransferFrom", "DOMAIN_SEPARATOR"], events: [], errors: false },
  IAerodromeCLPool: { functions: ["slot0", "tickSpacing", "token0", "token1", "fee"], events: [], errors: false },
  // The cbZEC entry guard (MASTER-PLAN D18, D20, D21): the web asks `checkEntry` before a user signs a
  // cbZEC deposit or borrow. The venue's own errors decode from its ABI; the guard's (stale price, peg,
  // sequencer) are declared on the Chainlink adapter, so its errors come too (lib/entryGuard.ts merges them).
  // The Base cbZEC lane (wizard, 2026-11-27) also reads the venue's pinned wiring (MORPHO, REGISTRY, LOAN_TOKEN, the
  // market behind cbZEC) and sizes against its own oracle price and health factor; and checks the guard's FEED and POOL.
  GuardedMorphoBlueVenue: { functions: ["checkEntry", "entryGuardOf", "MAX_ORACLE_GAP_BPS", "MORPHO", "collaterals", "REGISTRY", "LOAN_TOKEN", "marketIdOf", "marketParamsOf", "oraclePrice", "borrowRateRay", "healthFactor", "liquidationThresholdBps", "maxLtvBps", "debt", "collateral", "enabled"], events: [], errors: true },
  ChainlinkOracleAdapter: { functions: ["maxAge", "maxDeviationBps", "twapWindow", "gracePeriod", "SEQUENCER_FEED", "FEED", "POOL", "BASE_TOKEN", "QUOTE_TOKEN"], events: [], errors: true },
  IMorphoBlue: { functions: ["market", "position", "idToMarketParams"], events: [], errors: false },
  IChainlinkAggregator: { functions: ["latestRoundData", "decimals", "description"], events: [], errors: false },
};

const out = [];
out.push("/* eslint-disable */");
out.push("/**");
out.push(" * GENERATED by scripts/sync-abi.mjs from contracts/abi/oilskin-abi.json — DO NOT EDIT.");
out.push(` * Source: ${bundle.generatedFrom}`);
out.push(` * Bundle sha256: ${hash}`);
out.push(" * test/abi.test.ts fails on any drift between this file and the artifact.");
out.push(" */");
out.push(`export const ABI_BUNDLE_SHA256 = "${hash}" as const;`);
const selectors = {};
for (const [name, want] of Object.entries(WANT)) {
  const c = bundle.contracts[name];
  if (!c) throw new Error(`bundle lacks ${name}`);
  const items = c.abi.filter((it) => {
    if (it.type === "function") return want.functions.includes(it.name);
    if (it.type === "event") return want.events.includes(it.name);
    if (it.type === "error") return want.errors;
    return false;
  });
  for (const fn of want.functions) if (!items.some((it) => it.type === "function" && it.name === fn)) throw new Error(`${name}.${fn} not in bundle`);
  const constName = `${name.replace(/^I/, (m, i) => (name.startsWith("I") && name[1] === name[1].toUpperCase() ? "" : m)).replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}_ABI`;
  out.push(`export const ${constName} = ${JSON.stringify(items, null, 2)} as const;`);
  const sels = {};
  for (const [sigText, meta] of Object.entries(c.functions ?? {})) {
    const fnName = sigText.slice(0, sigText.indexOf("("));
    if (want.functions.includes(fnName)) sels[sigText] = meta.selector;
  }
  selectors[name] = sels;
}
out.push(`/** Function selectors as printed by the artifact bundle, for the drift test and for labelling calldata. */`);
out.push(`export const SELECTORS = ${JSON.stringify(selectors, null, 2)} as const;`);
const dest = join(here, "../lib/abi/oilskin.generated.ts");
writeFileSync(dest, out.join("\n") + "\n");
console.log(`wrote ${dest} (bundle ${hash.slice(0, 12)}…)`);
