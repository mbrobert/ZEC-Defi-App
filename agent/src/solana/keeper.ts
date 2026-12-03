/**
 * Wires the Solana keeper and runs the loop — the twin of `../keeper.ts`, same discipline: the store lock is
 * taken before the first tick; ticks are driven by the progress watchdog; SIGTERM/SIGINT abort the tick,
 * drain the store and exit 0; observe-only without a keeper key. The keeper key is read from the file
 * `KEEPER_SOLANA_KEYPAIR` names, only here, only into the dispatcher.
 */
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { HF_LADDER } from "@zyo/shared";
import type { LadderRung } from "../engine/ladder.js";
import { Logger, stdoutSink, type LogSink } from "../log.js";
import { logChannel, MultiNotifier, webhookChannel, type Channel, type KeeperEvent, type Notifier } from "../notify/notifier.js";
import { ownerHistoryChannel } from "../notify/ownerNotifier.js";
import { sleep, withDeadline } from "../services/deadline.js";
import { BASE58_ID_CODEC, KeeperStore, StoreIdentityError } from "../store/keeperStore.js";
import { ProgressWatchdog } from "../watchdog.js";
import { ConfigError } from "../config.js";
import { clusterRefusal, describeSolanaConfig, loadSolanaConfig, type SolanaKeeperConfig } from "./config.js";
import { createPublicClient, http } from "viem";
import { KeeperSolanaDispatcher, SolanaObserveOnlyDispatcher, type BaseBurner, type SolanaDispatcher } from "./dispatcher.js";
import { CircleAttestationClient } from "./attestation.js";
import { BasePairReader, type PairReader } from "./pair.js";
import { SolanaMonitor, type SolanaTickReport } from "./monitor.js";
import { OILSKIN_ERRORS } from "./layouts.js";
import { jupiterPriceSource, SolanaReader, type IndependentPriceSource } from "./reader.js";
import type { SolanaValuationParams } from "./valuation.js";

export interface SolanaRunOptions {
  sink?: LogSink;
  onTick?: (report: SolanaTickReport, ticks: number) => void;
  maxTicks?: number;
  makeConnection?: (config: SolanaKeeperConfig) => Connection;
  /** The second Solana source's connection (RT-20261126-6); default a Connection to SOLANA_CROSSCHECK_RPC_URL. */
  makeCrossCheckConnection?: (config: SolanaKeeperConfig) => Connection;
  /** Test hook: replaces the independent price source (a localnet has no Jupiter). */
  independent?: IndependentPriceSource | null;
  makeDispatcher?: (config: SolanaKeeperConfig, log: Logger, reader: SolanaReader, notifier: Notifier) => SolanaDispatcher;
  notifyChannel?: Channel;
  notifier?: Notifier;
  fetchImpl?: typeof fetch;
  onEscalate?: (e: { account: string; reasons: string[]; streak: number }) => void;
  /** Test hook: the pair reader (the production one reads the Base router over BASE_RPC_URL). */
  pair?: PairReader | null;
  /**
   * The Base burner for linked pairs at rungs 3–4 (A5.2). Nothing in this process builds one: it needs a Base
   * signing key beside the Solana one, and how those two keys live together is the founder's decision. The
   * adapter itself exists — `KeeperBaseBurner` (`baseBurner.ts`) over `KeeperDispatcher.dispatchBurn`, choosing
   * Fast or Standard from Circle's live schedule under `config.cctpFinality` — so the process that holds both
   * keys constructs one and hands it in here. Absent = single-chain rungs.
   */
  baseBurner?: BaseBurner | null;
  /** Test hook: Circle's attestation service (the production one is built from CCTP_ATTESTATION_URL). */
  attestation?: CircleAttestationClient | null;
}

export const SOLANA_KEEPER_DEFAULTS = {
  concurrency: 4,
  maxResumePerTick: 10,
  maxRungRefires: 3,
  backoffFactor: 2,
} as const;

/** The shared ladder as the keeper's engine consumes it — and the program-side index of each rung. */
export const SOLANA_LADDER: readonly LadderRung[] = HF_LADDER.map((r) => ({ id: r.id, hf: r.hf, disarmHf: r.disarmHf, severity: r.severity, action: r.action }));
export const rungIndexOf = (id: string): number | undefined => {
  const i = HF_LADDER.findIndex((r) => r.id === id);
  return i < 0 ? undefined : i;
};

/** Reads the keypair file the config names. The only place a key is read; never logged. */
export function loadKeeperKeypair(path: string): Keypair {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw) || raw.length !== 64 || !raw.every((b) => Number.isInteger(b) && b >= 0 && b < 256)) {
    throw new Error("KEEPER_SOLANA_KEYPAIR: not a 64-byte Solana keypair JSON");
  }
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

function abandoned(signal: AbortSignal): Promise<SolanaTickReport> {
  return new Promise((resolve) => {
    const done = () => setTimeout(() => resolve({ slot: null, discovered: 0, resumed: 0, evaluated: 0, outcomes: [], aborted: true }), 250);
    if (signal.aborted) done();
    else signal.addEventListener("abort", done, { once: true });
  });
}

export async function runSolanaKeeper(env: NodeJS.ProcessEnv, opts: SolanaRunOptions = {}): Promise<{ ticks: number }> {
  const config = loadSolanaConfig(env);
  const log = new Logger(opts.sink ?? stdoutSink, config.logLevel, { svc: "keeper-solana", pid: process.pid });
  log.info("starting", describeSolanaConfig(config));

  const connection = opts.makeConnection?.(config) ?? new Connection(config.rpcUrl, { commitment: "confirmed", disableRetryOnRateLimit: false });

  // Independent price: Jupiter on mainnet; declared-absent on localnet.
  let independent: IndependentPriceSource | null;
  if (opts.independent !== undefined) independent = opts.independent;
  else if (config.priceSource === "jupiter") independent = jupiterPriceSource(config.jupiterQuoteUrl, opts.fetchImpl ?? fetch);
  else independent = null;
  if (!independent) {
    log.warn("NO INDEPENDENT PRICE: valuation trusts Kamino's Scope oracle alone. Localnet only — never run this against mainnet.");
  }
  const valuationParams: SolanaValuationParams = {
    priceMaxAgeS: config.priceMaxAgeS,
    independentMaxAgeS: config.independentMaxAgeS,
    oracleDeviationBps: config.oracleDeviationBps,
    hfToleranceBps: config.hfToleranceBps,
    requireIndependent: independent !== null,
  };

  const watchdog = new ProgressWatchdog({
    stallMs: config.watchdogStallMs,
    backoff: { initialMs: config.healthPollMs, maxMs: config.healthPollMs * 16, factor: SOLANA_KEEPER_DEFAULTS.backoffFactor },
    onStall: (info) => log.error("TICK STALLED — aborted; next tick waits poll + backoff", info),
  });
  let currentHandle: { bump: () => void } | null = null;
  const reader = new SolanaReader(connection, config.programId, { deadlineMs: config.rpcDeadlineMs, onProgress: () => currentHandle?.bump(), independent });

  // Chain identity before anything else: the cluster is the one configured, and the program exists on it.
  const genesisHash = await withDeadline("getGenesisHash", config.rpcDeadlineMs, undefined, () => connection.getGenesisHash());
  const wrongCluster = clusterRefusal(genesisHash, config);
  if (wrongCluster) throw new Error(wrongCluster);
  log.info("cluster", { genesisHash });

  // RT-20261126-6 (Next up 43): the second Solana source a Base burn must be confirmed by. It must be on the same
  // cluster; one that cannot be reached now is only a warning (each burn reads it again, and refuses when it cannot).
  let crossCheck: SolanaReader | null = null;
  if (config.crossCheckRpcUrl) {
    const second = opts.makeCrossCheckConnection?.(config) ?? new Connection(config.crossCheckRpcUrl, { commitment: "confirmed", disableRetryOnRateLimit: false });
    try {
      const hash = await withDeadline("getGenesisHash (cross-check)", config.rpcDeadlineMs, undefined, () => second.getGenesisHash());
      if (hash !== genesisHash) throw new ConfigError("SOLANA_CROSSCHECK_RPC_URL", `answers genesis hash ${hash}, not the primary RPC's ${genesisHash}: another cluster`);
    } catch (e) {
      if (e instanceof ConfigError) throw e;
      log.warn("the second Solana source could not be reached at start — each Base burn reads it again and is refused while it cannot", { error: e instanceof Error ? e.message : String(e) });
    }
    crossCheck = new SolanaReader(second, config.programId, { deadlineMs: config.rpcDeadlineMs, onProgress: () => currentHandle?.bump(), independent });
  } else log.info("no SOLANA_CROSSCHECK_RPC_URL: no Base burn is sent on one Solana source's word — rungs 3–4 of a linked pair take the single-chain path (RT-20261126-6)");
  const programInfo = await connection.getAccountInfo(config.programId, "confirmed");
  if (!programInfo || !programInfo.executable) throw new Error(`OILSKIN_SOLANA_PROGRAM_ID ${config.programId.toBase58()} is not an executable program on ${config.rpcUrl}`);

  const store = new KeeperStore<string, string>(config.storePath, { idCodec: BASE58_ID_CODEC });
  await store.open();
  // K-5: this store belongs to one Solana cluster (its genesis hash) and one program. A store from another chain, another program, or one asked to
  // discover from an earlier block than it was, is refused here, with the lock released.
  try {
    const bound = await store.bindIdentity({ keeper: "solana", chain: genesisHash, anchors: { program: config.programId.toBase58() } });
    if (bound.adopted) log.info("store identity recorded", { path: config.storePath });
  } catch (e) {
    await store.close();
    if (e instanceof StoreIdentityError) throw new ConfigError("SOLANA_STORE_PATH", `${e.message} — point SOLANA_STORE_PATH at a new store, or put the configuration back`);
    throw e;
  }

  const channels: Channel[] = [logChannel(log), ownerHistoryChannel(store)];
  if (config.notifyWebhookUrl) channels.push(webhookChannel({ url: config.notifyWebhookUrl, token: config.notifyWebhookToken, fetchImpl: opts.fetchImpl ?? fetch }));
  if (opts.notifyChannel) channels.push({ ...opts.notifyChannel, reachesAPerson: opts.notifyChannel.reachesAPerson ?? true });
  const notifier: Notifier = opts.notifier ?? new MultiNotifier(log, channels, config.notifyDeadlineMs);
  if (!notifier.hasPersonChannel) {
    // As the Base keeper (agent/src/keeper.ts): the log and the store accept every event and reach nobody. The Solana
    // keeper used to start like this silently, so every warning was LOGGED_ONLY with nobody told (2026-11-23).
    const msg =
      "NO PERSON-FACING NOTIFICATION CHANNEL: set NOTIFY_WEBHOOK_URL. Rung warnings and escalations would reach this log and the keeper's own store and nothing else";
    if (!config.notifyAllowLogOnly) {
      log.error(msg + " (set NOTIFY_ALLOW_LOG_ONLY=1 to run anyway; warnings are then recorded LOGGED_ONLY, never NOTIFIED)");
      await store.close();
      throw new ConfigError("NOTIFY_WEBHOOK_URL", "no person-facing notification channel; set it, or NOTIFY_ALLOW_LOG_ONLY=1 to run log-only");
    }
    log.warn(msg + " — NOTIFY_ALLOW_LOG_ONLY=1: running log-only; warnings are recorded LOGGED_ONLY, never NOTIFIED");
  }

  // The Base side of the pair, read-only: which accounts are linked (§14.7). Never signs anything.
  let pair: PairReader | null = opts.pair ?? null;
  if (pair === null && opts.pair === undefined && config.baseRpcUrl && config.baseRouterAddress) {
    pair = new BasePairReader(createPublicClient({ transport: http(config.baseRpcUrl) }), config.baseRouterAddress, { deadlineMs: config.rpcDeadlineMs });
    log.info("cross-chain pairs read from Base", { router: config.baseRouterAddress });
  }
  const baseBurner = opts.baseBurner ?? null;
  if (!baseBurner) log.info("no Base burner: rungs 3–4 of a linked pair take the single-chain path (a process holding a Base key constructs KeeperBaseBurner and hands it to runSolanaKeeper)");
  // Circle's attestation service. Read-only and unauthenticated; it is asked only about burns this keeper made.
  const attestation = opts.attestation ?? new CircleAttestationClient({ baseUrl: config.attestationBaseUrl, deadlineMs: config.rpcDeadlineMs, log });

  let keeperPubkey: PublicKey | null = null;
  let dispatcher: SolanaDispatcher;
  if (opts.makeDispatcher) {
    dispatcher = opts.makeDispatcher(config, log, reader, notifier);
  } else if (config.keeperKeypairPath) {
    const keeper = loadKeeperKeypair(config.keeperKeypairPath);
    keeperPubkey = keeper.publicKey;
    log.info("keeper mode", { keeper: keeper.publicKey.toBase58(), maxSaleUsdc: config.keeperMaxSaleUsdc.toString() });
    dispatcher = new KeeperSolanaDispatcher({
      connection,
      reader,
      programId: config.programId,
      keeper,
      rungs: HF_LADDER.map((r, i) => ({ id: i, disarmHf: r.disarmHf })),
      rungIndex: rungIndexOf,
      valuationParams,
      saleDiscountBps: config.saleDiscountBps,
      keeperMaxSaleUsdc: config.keeperMaxSaleUsdc,
      planMarginBps: config.planMarginBps,
      confirmTimeoutMs: config.dispatchDeadlineMs,
      idlErrors: OILSKIN_ERRORS,
      log,
      notifier,
      pair,
      baseBurner,
      attestation,
      cctpLookupTable: config.cctpLookupTable ?? null,
      bridgeStallS: config.bridgeStallS,
      crossCheck,
    });
  } else {
    log.warn("OBSERVE-ONLY: no KEEPER_SOLANA_KEYPAIR — rungs are recorded and warnings delivered; an action this process would send is REFUSED by name, and work a keeper-mode process started is left for one");
    dispatcher = new SolanaObserveOnlyDispatcher(log, notifier);
  }
  const simPayer = keeperPubkey ?? config.simPayer;

  let fatalStoreError: Error | null = null;
  const monitor = new SolanaMonitor({
    reader,
    store,
    ladder: SOLANA_LADDER,
    dispatcher,
    log,
    config: {
      concurrency: SOLANA_KEEPER_DEFAULTS.concurrency,
      unknownEscalationStreak: config.unknownEscalationStreak,
      maxDispatchAttempts: config.maxDispatchAttempts,
      maxResumePerTick: SOLANA_KEEPER_DEFAULTS.maxResumePerTick,
      dispatchDeadlineMs: config.dispatchDeadlineMs,
      maxRungRefires: SOLANA_KEEPER_DEFAULTS.maxRungRefires,
      // Review of RT-20261126-35: the dispatcher's hold on a lost-answer burn, kept on the monitor's side too.
      lostBurnHoldS: config.bridgeStallS,
    },
    valuationParams,
    simPayer,
    // RT-20261126-9 (Next up 39): whose grant the standing check reads — none in observe-only mode.
    ...(keeperPubkey ? { keeper: keeperPubkey } : {}),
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
  // Deliberately not unref'd: the timer is part of what keeps the daemon alive between ticks.
  const wdTimer = setInterval(() => watchdog.check(), Math.max(250, Math.floor(config.watchdogStallMs / 4)));

  let ticks = 0;
  try {
    while (!stop.signal.aborted && !fatalStoreError) {
      const handle = watchdog.beginTick();
      const combined = AbortSignal.any([handle.signal, stop.signal]);
      const tickHandle = { signal: combined, bump: handle.bump, end: handle.end };
      currentHandle = tickHandle;
      // Race the tick against its own abort so a hung await cannot wedge the daemon.
      const report = await Promise.race([monitor.tick(tickHandle), abandoned(combined)]);
      currentHandle = null;
      ticks += 1;
      log.info("heartbeat", { ticks, slot: report.slot?.toString() ?? null, evaluated: report.evaluated, discovered: report.discovered, resumed: report.resumed, backoffMs: watchdog.currentBackoffMs, stalls: watchdog.stallCount });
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
