/**
 * Wires the perps keeper and runs the loop — the third chain's twin of `../keeper.ts` and
 * `../solana/keeper.ts`, same discipline: the chain's identity and the venue's immutables are checked before
 * a store is touched; the store lock is taken before the first tick; ticks are driven by the progress
 * watchdog; SIGTERM/SIGINT abort the tick, drain the store and exit 0; observe-only without a keeper key.
 * The keeper key becomes a viem account here and is never referenced again.
 */
import { createPublicClient, createWalletClient, http, type Account, type Chain, type PublicClient, type Transport, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm, hyperliquidEvmTestnet } from "viem/chains";
import { HYPERLIQUID } from "@zyo/shared";
import { accountCreatedEvent } from "../abi/oilskin.js";
import type { LadderRung } from "../engine/ladder.js";
import { Logger, stdoutSink, type LogSink } from "../log.js";
import { logChannel, MultiNotifier, webhookChannel, type Channel, type KeeperEvent, type Notifier } from "../notify/notifier.js";
import { ownerHistoryChannel } from "../notify/ownerNotifier.js";
import { sleep } from "../services/deadline.js";
import { AccountDiscovery } from "../services/discovery.js";
import { KeeperStore, StoreIdentityError } from "../store/keeperStore.js";
import type { Address, Hex } from "../types/evm.js";
import { ProgressWatchdog, type TickHandle } from "../watchdog.js";
import { ConfigError } from "../config.js";
import { describePerpsConfig, loadPerpsConfig, type PerpsKeeperConfig } from "./config.js";
import { storePerpSendJournal } from "./sendJournal.js";
import { KeeperPerpsDispatcher, PerpsObserveOnlyDispatcher, type PerpsDispatcher } from "./dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsTickReport } from "./monitor.js";
import { infoApiPriceSource, PerpsReader, type PerpsIndependentPriceSource, type PerpsVenueParams } from "./reader.js";
import type { PerpsValuationParams } from "./valuation.js";

export interface PerpsRunOptions {
  sink?: LogSink;
  onTick?: (report: PerpsTickReport, ticks: number) => void;
  maxTicks?: number;
  makeClient?: (config: PerpsKeeperConfig) => PublicClient;
  makeWallet?: (config: PerpsKeeperConfig, account: Account) => WalletClient<Transport, Chain, Account>;
  /** Test hook: replaces the independent mark source (a testnet has no API to check against). */
  independent?: PerpsIndependentPriceSource | null;
  makeDispatcher?: (config: PerpsKeeperConfig, log: Logger, reader: PerpsReader, notifier: Notifier) => PerpsDispatcher;
  notifyChannel?: Channel;
  notifier?: Notifier;
  fetchImpl?: typeof fetch;
  onEscalate?: (e: { account: string; reasons: string[]; streak: number }) => void;
}

export const PERPS_KEEPER_DEFAULTS = {
  concurrency: 4,
  maxResumePerTick: 10,
  maxRungRefires: 3,
  backoffFactor: 2,
} as const;

/**
 * The venue's immutables against the shared facts (rule 3: every number read from chain, dated, recorded).
 * On chain 999 a disagreement is fatal — the keeper would be sizing a market the facts do not describe; on
 * the testnet it is said and allowed, because the testnet's universe is its own.
 */
export function checkVenueAgainstFacts(p: PerpsVenueParams, chainId: number): string[] {
  const diffs: string[] = [];
  if (p.perpAsset !== HYPERLIQUID.zec.index) diffs.push(`PERP_ASSET ${p.perpAsset} ≠ the facts' ZEC index ${HYPERLIQUID.zec.index}`);
  if (p.szDecimals !== HYPERLIQUID.zec.szDecimals) diffs.push(`SZ_DECIMALS ${p.szDecimals} ≠ ${HYPERLIQUID.zec.szDecimals}`);
  if (p.maxLeverage !== HYPERLIQUID.zec.maxLeverage) diffs.push(`MAX_LEVERAGE ${p.maxLeverage} ≠ ${HYPERLIQUID.zec.maxLeverage}`);
  if (p.usdcTokenIndex !== HYPERLIQUID.usdc.tokenIndex) diffs.push(`USDC_TOKEN_INDEX ${p.usdcTokenIndex} ≠ ${HYPERLIQUID.usdc.tokenIndex}`);
  if (p.usdcWeiDecimals !== HYPERLIQUID.usdc.weiDecimals) diffs.push(`USDC_WEI_DECIMALS ${p.usdcWeiDecimals} ≠ ${HYPERLIQUID.usdc.weiDecimals}`);
  if (p.usdcEvmDecimals !== HYPERLIQUID.usdc.evmDecimals) diffs.push(`USDC_EVM_DECIMALS ${p.usdcEvmDecimals} ≠ ${HYPERLIQUID.usdc.evmDecimals}`);
  void chainId;
  return diffs;
}

/**
 * The market's margin table against the shared facts: said loudly, never a refusal (review of RT-20261127-16). It is
 * Hyperliquid's to change, not the venue's: a re-tiering does not make `protect` revert, so a keeper that refused to
 * start over it would leave every short with no rung at all until a release. The valuation names it on every short
 * instead (`rateMarginTableId`), and the monitor tells a person.
 */
export function venueFactsCautions(p: PerpsVenueParams): string[] {
  return p.marginTableId === HYPERLIQUID.zec.marginTableId
    ? []
    : [`margin table ${p.marginTableId} ≠ ${HYPERLIQUID.zec.marginTableId} (perpAssetInfo): the tier-0 maintenance rate ${p.mmrBps} bps is the facts' table's and may no longer apply`];
}

/** The table the tier-0 rate belongs to: on chain 999 the facts' (where `mmrBps` was verified), elsewhere the one read at startup. */
export function rateMarginTableId(p: PerpsVenueParams, chainId: number): number {
  return chainId === HYPERLIQUID.chainId ? HYPERLIQUID.zec.marginTableId : p.marginTableId;
}

function abandoned(signal: AbortSignal): Promise<PerpsTickReport> {
  return new Promise((resolve) => {
    const done = () => setTimeout(() => resolve({ head: null, discovered: 0, resumed: 0, evaluated: 0, outcomes: [], aborted: true }), 250);
    if (signal.aborted) done();
    else signal.addEventListener("abort", done, { once: true });
  });
}

export async function runPerpsKeeper(env: NodeJS.ProcessEnv, opts: PerpsRunOptions = {}): Promise<{ ticks: number }> {
  const config = loadPerpsConfig(env);
  const log = new Logger(opts.sink ?? stdoutSink, config.logLevel, { svc: "keeper-perps", pid: process.pid });
  log.info("starting", describePerpsConfig(config));
  const viemChain = config.chainId === hyperliquidEvmTestnet.id ? hyperliquidEvmTestnet : hyperEvm;
  if (config.chainId !== HYPERLIQUID.chainId) log.warn("NOT HYPEREVM MAINNET — the testnet; what this run proves is the D3 gate, not production");

  const client = opts.makeClient?.(config) ?? (createPublicClient({ chain: viemChain, transport: http(config.rpcUrl, { timeout: config.rpcDeadlineMs, retryCount: 1 }) }) as PublicClient);

  let currentHandle: TickHandle | null = null;
  const onProgress = () => currentHandle?.bump();

  // Independent mark: the venue's own API on mainnet; declared-absent on a testnet without one.
  let independent: PerpsIndependentPriceSource | null;
  if (opts.independent !== undefined) independent = opts.independent;
  else if (config.priceSource === "api") independent = infoApiPriceSource(config.infoApiUrl, HYPERLIQUID.zec.index, HYPERLIQUID.zec.coin, opts.fetchImpl ?? fetch);
  else independent = null;
  if (!independent && config.chainId === HYPERLIQUID.chainId) throw new ConfigError("PERPS_PRICE_SOURCE", "no independent mark on HyperEVM mainnet (chain 999): the precompile's mark would be trusted alone");
  if (!independent) log.warn("NO INDEPENDENT MARK: valuation trusts the precompile alone. Testnet only — never run this against chain 999.");

  const reader = new PerpsReader(client, config.venueAddress, { deadlineMs: config.rpcDeadlineMs, onProgress, independent });

  // Chain identity, then the venue's immutables, before anything else: a wrong RPC or venue must not populate a store.
  const chainId = await reader.chainId();
  if (chainId !== config.chainId) throw new Error(`RPC reports chain id ${chainId}, config expects ${config.chainId}`);
  if (!independent && chainId === HYPERLIQUID.chainId) throw new ConfigError("PERPS_PRICE_SOURCE", "the RPC is HyperEVM mainnet (chain 999) and there is no independent mark");
  // The factory is where discovery reads `AccountCreated`: a wrong or codeless address finds nothing, and the
  // keeper watches no one without saying so (K-6). An unreadable answer stops startup too.
  const factoryCode = await client.getCode({ address: config.factoryAddress });
  if (!factoryCode || factoryCode === "0x") throw new ConfigError("PERPS_FACTORY_ADDRESS", `${config.factoryAddress} has no code on chain ${chainId} — discovery would find no account, silently`);
  const params = await reader.venueParams();
  const diffs = checkVenueAgainstFacts(params, chainId);
  if (diffs.length && chainId === HYPERLIQUID.chainId) throw new Error(`PERPS_VENUE_ADDRESS ${config.venueAddress} is not the venue the shared facts describe: ${diffs.join("; ")}`);
  if (diffs.length) log.warn("the venue's immutables differ from the shared (mainnet) facts — allowed on the testnet", { diffs });
  const tableCautions = venueFactsCautions(params);
  if (tableCautions.length && chainId !== HYPERLIQUID.chainId) log.warn("the market's margin table differs from the shared (mainnet) facts — the testnet's own; the startup table is the rate's", { cautions: tableCautions });
  else if (tableCautions.length) log.error("HYPERLIQUID RE-TIERED THE MARKET — the keeper runs and every short's valuation carries a caution; update the shared facts after reading the new table", { cautions: tableCautions });
  log.info("venue", { ...params, maxNotionalE6: params.maxNotionalE6.toString() });

  const valuationParams: PerpsValuationParams = { independentMaxAgeS: config.independentMaxAgeS, oracleDeviationBps: config.oracleDeviationBps, requireIndependent: independent !== null, maxHeadAgeS: config.maxHeadAgeS, rateMarginTableId: rateMarginTableId(params, chainId) };
  const floorLadder: readonly LadderRung[] = perpLadderRungs(params.minEntryDistanceBps);

  const watchdog = new ProgressWatchdog({
    stallMs: config.watchdogStallMs,
    backoff: { initialMs: config.healthPollMs, maxMs: config.healthPollMs * 16, factor: PERPS_KEEPER_DEFAULTS.backoffFactor },
    onStall: (info) => log.error("TICK STALLED — aborted; next tick waits poll + backoff", info),
  });

  const store = new KeeperStore<Address, Hex>(config.storePath);
  await store.open();
  // K-5: this store belongs to one HyperEVM chain, one account factory and one venue. A store from another chain, another factory or venue, or one asked to
  // discover from an earlier block than it was, is refused here, with the lock released.
  try {
    const bound = await store.bindIdentity({ keeper: "perps", chain: String(chainId), anchors: { factory: config.factoryAddress.toLowerCase(), venue: config.venueAddress.toLowerCase() }, discoveryFromBlock: config.discoveryFromBlock.toString() });
    if (bound.adopted) log.info("store identity recorded", { path: config.storePath });
  } catch (e) {
    await store.close();
    if (e instanceof StoreIdentityError) throw new ConfigError("PERPS_STORE_PATH", `${e.message} — point PERPS_STORE_PATH at a new store, or put the configuration back`);
    throw e;
  }

  const channels: Channel[] = [logChannel(log), ownerHistoryChannel(store)];
  if (config.notifyWebhookUrl) channels.push(webhookChannel({ url: config.notifyWebhookUrl, token: config.notifyWebhookToken, fetchImpl: opts.fetchImpl ?? fetch }));
  if (opts.notifyChannel) channels.push(opts.notifyChannel);
  const notifier: Notifier = opts.notifier ?? new MultiNotifier(log, channels, config.notifyDeadlineMs);
  if (!notifier.hasPersonChannel) {
    // The Base keeper's rule (audit wave 2, N-MED-1), carried here (AUDIT-2026-11-22 fourth batch, PK-5): the
    // keeper's own log and store reach nobody, and every escalation this keeper raises is addressed to a person.
    const msg = "NO PERSON-FACING NOTIFICATION CHANNEL: set NOTIFY_WEBHOOK_URL. Rung warnings and escalations would reach this log and the keeper's own store and nothing else";
    if (!config.notifyAllowLogOnly) {
      log.error(msg + " (set NOTIFY_ALLOW_LOG_ONLY=1 to run anyway; warnings are then recorded LOGGED_ONLY, never NOTIFIED)");
      await store.close();
      throw new ConfigError("NOTIFY_WEBHOOK_URL", "no person-facing notification channel; set it, or NOTIFY_ALLOW_LOG_ONLY=1 to run log-only");
    }
    log.warn(msg + " — NOTIFY_ALLOW_LOG_ONLY=1: running log-only; warnings are recorded LOGGED_ONLY, never NOTIFIED");
  }

  const discovery = new AccountDiscovery(client, { factory: config.factoryAddress, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: config.discoveryChunkBlocks, deadlineMs: config.rpcDeadlineMs, onProgress });

  let dispatcher: PerpsDispatcher;
  if (opts.makeDispatcher) {
    dispatcher = opts.makeDispatcher(config, log, reader, notifier);
  } else if (config.keeperPrivateKey) {
    const account = privateKeyToAccount(config.keeperPrivateKey);
    const wallet = opts.makeWallet?.(config, account) ?? createWalletClient({ account, chain: viemChain, transport: http(config.rpcUrl, { timeout: config.rpcDeadlineMs, retryCount: 1 }) });
    log.info("keeper mode", { keeper: account.address, venue: config.venueAddress, actionDelayBlocks: config.actionDelayBlocks, deriskFractionBps: config.deriskFractionBps });
    dispatcher = new KeeperPerpsDispatcher({
      client,
      wallet,
      keeper: account.address.toLowerCase() as Address,
      venue: config.venueAddress,
      reader,
      valuationParams,
      deriskFractionBps: config.deriskFractionBps,
      planMarginBps: config.planMarginBps,
      actionDelayBlocks: config.actionDelayBlocks,
      deadlineMs: config.rpcDeadlineMs,
      log,
      notifier,
      // RT-20261128-1: the journal of signed sends lives in the store, so a restart knows every nonce it signed under
      journal: storePerpSendJournal(store),
    });
  } else {
    log.warn("OBSERVE-ONLY: no KEEPER_PERPS_PRIVATE_KEY — rungs are recorded and warnings delivered, every on-chain action is REFUSED by name");
    dispatcher = new PerpsObserveOnlyDispatcher(log, notifier);
  }

  let fatalStoreError: Error | null = null;
  const monitor = new PerpsMonitor({
    reader,
    discovery,
    store,
    floorLadder,
    dispatcher,
    log,
    config: {
      concurrency: PERPS_KEEPER_DEFAULTS.concurrency,
      unknownEscalationStreak: config.unknownEscalationStreak,
      maxDispatchAttempts: config.maxDispatchAttempts,
      maxResumePerTick: PERPS_KEEPER_DEFAULTS.maxResumePerTick,
      dispatchDeadlineMs: config.dispatchDeadlineMs,
      maxRungRefires: PERPS_KEEPER_DEFAULTS.maxRungRefires,
      discoveryFromBlock: config.discoveryFromBlock,
      coldPerTick: config.coldPerTick,
      // a ShortOpened's IOC lands on HyperCore seconds after the event: the name is kept at least as long as the
      // dispatcher waits before judging an action, and by default about two minutes
      settleBlocks: Math.max(config.openSettleBlocks, config.actionDelayBlocks),
    },
    valuationParams,
    notifier,
    onEscalate: opts.onEscalate,
    onFatal: (e) => {
      fatalStoreError = e;
    },
  });

  const stop = new AbortController();
  let stopReason = "";
  const onSignal = (sig: string) => {
    if (stop.signal.aborted) return;
    stopReason = sig;
    log.info("shutdown requested", { signal: sig });
    stop.abort(new Error(`shutdown: ${sig}`));
  };
  const sigterm = () => onSignal("SIGTERM");
  const sigint = () => onSignal("SIGINT");
  process.on("SIGTERM", sigterm);
  process.on("SIGINT", sigint);
  const wdTimer = setInterval(() => watchdog.check(), Math.max(250, Math.floor(config.watchdogStallMs / 4)));

  // RT-20261128-1: seed an empty send journal from the node's latest nonce before the first tick, so the bound on a
  // latest read far past the journal covers the first protect too. Unreadable now, the first allocation seeds it.
  try {
    await dispatcher.init?.();
  } catch (e) {
    log.warn("the send journal could not be seeded at startup — the first allocation seeds it", { error: e instanceof Error ? e.message : String(e) });
  }

  let ticks = 0;
  try {
    while (!stop.signal.aborted && !fatalStoreError) {
      const handle = watchdog.beginTick();
      const combined = AbortSignal.any([handle.signal, stop.signal]);
      const tickHandle: TickHandle = { signal: combined, bump: handle.bump, end: handle.end };
      currentHandle = tickHandle;
      const report = await Promise.race([monitor.tick(tickHandle), abandoned(combined)]);
      currentHandle = null;
      ticks += 1;
      log.info("heartbeat", { ticks, head: report.head?.toString() ?? null, evaluated: report.evaluated, discovered: report.discovered, resumed: report.resumed, backoffMs: watchdog.currentBackoffMs, stalls: watchdog.stallCount });
      opts.onTick?.(report, ticks);
      if (opts.maxTicks !== undefined && ticks >= opts.maxTicks) break;
      if (stop.signal.aborted) break;
      await sleep(config.healthPollMs + watchdog.currentBackoffMs, stop.signal);
    }
  } finally {
    clearInterval(wdTimer);
    process.off("SIGTERM", sigterm);
    process.off("SIGINT", sigint);
    await store.close();
    log.info("stopped", { ticks, reason: stopReason || (fatalStoreError ? "store fatal" : "maxTicks") });
  }
  if (fatalStoreError) throw fatalStoreError;
  return { ticks };
}

export type { KeeperEvent };
