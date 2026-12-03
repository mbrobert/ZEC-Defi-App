"use client";

/**
 * Data hooks. Every hook resolves to a value plus a `source` so the UI can
 * label it: "live" (chain / yield service), "snapshot" (demo fallback) or
 * "cache" (indexer, pending the chain read).
 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Address } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { BASE_TOKENS, CHAIN_ID } from "./chain";
import { readEntryCheck, type EntryCheck } from "./entryGuard";
import { COLLATERAL_SYMBOLS, type CollateralSymbol } from "@zyo/shared";
import { DEMO_KEEPER_GRANT, DEMO_MARKET, DEMO_OWNER, DEMO_PENDING_VENUES, demoForecast, demoGate } from "./demo";
import { ENV, cbzecPins, contractsConfigured } from "./env";
import { CBZEC_PRICE_MAX_AGE_S, readCbZecLane, readZecUsd, type CbZecLane } from "./cbzec";
import { fetchForecast, type ForecastQuery, type ForecastView } from "./forecast";
import { fetchGate, type GateView } from "./gate";
import { agreedZecUsd } from "./execute";
import { fetchSolanaBorrow, type SolanaBorrowView } from "./solana/yield";
import { fetchIndexedAccount, type IndexedAccount } from "./indexer";
import { readAccount, readDeployment, verifyAccountAddress, readKeeperGrant, readMarket, readPendingRegistryChanges, readRetiredKeeperGrants, NO_PENDING_CHANGES, type AccountRead, type MarketRead, type PendingRegistryChanges } from "./reads";
import { parseRetiredKeepers, type KeeperGrantRead } from "./keeper";
import { DEMO_DEPLOYMENT, type Deployment } from "./plan";
import { signingOffReason, type SigningOff } from "./signingOff";

export interface Session {
  mode: "demo" | "live";
  address: Address;
  connected: boolean;
  chainId: number | undefined;
  wrongNetwork: boolean;
  /** Skip every network call (e2e / static demo). */
  offline: boolean;
}

export function useSession(): Session {
  const { address, chainId, isConnected } = useAccount();
  const offline = ENV.forceDemo;
  const connected = !offline && isConnected && !!address;
  return {
    mode: connected ? "live" : "demo",
    address: connected ? (address as Address) : DEMO_OWNER,
    connected,
    chainId,
    wrongNetwork: connected && chainId !== CHAIN_ID,
    offline,
  };
}

export function useMarket() {
  const client = usePublicClient({ chainId: CHAIN_ID });
  const { offline } = useSession();
  const q = useQuery<MarketRead>({
    queryKey: ["market", offline],
    queryFn: async () => {
      if (offline || !client) return DEMO_MARKET;
      try {
        const market = await readMarket(client);
        // cbZEC is not an Aave reserve: the dashboard prices it from Chainlink ZEC/USD (founder answer a, 2026-11-27).
        const zec = await readZecUsd(client, { maxAgeS: CBZEC_PRICE_MAX_AGE_S, nowS: Math.floor(Date.now() / 1000) });
        const zecUsd = zec.ok ? zec.priceUsd : null;
        // RT-20261128-18 (review of d2ed604): a keeper line's floor takes ZEC/USD only when the yield service's ZEC
        // price — a source outside this RPC — agrees with it; unread or apart, no cbZEC line is sized or capped.
        const service = zecUsd === null ? null : await zecServiceView();
        return { ...market, zecUsd, zecUsdAgreed: agreedZecUsd({ chainlinkUsd: zecUsd, service, now: Date.now() }) };
      } catch {
        return DEMO_MARKET;
      }
    },
    placeholderData: DEMO_MARKET,
    refetchInterval: offline ? false : 60_000,
  });
  return { market: q.data ?? DEMO_MARKET, loading: q.isFetching, source: (q.data ?? DEMO_MARKET).source };
}

/** The yield service's Kamino view, read only for its ZEC price (`agreedZecUsd`); null when it cannot be read in 6 s. */
async function zecServiceView(): Promise<SolanaBorrowView | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6_000);
  try {
    return await fetchSolanaBorrow(ENV.yieldUrl, {}, ctrl.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export function useGate() {
  const { offline } = useSession();
  const q = useQuery<GateView>({
    queryKey: ["gate", offline],
    queryFn: async () => {
      if (offline) return demoGate();
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 6_000);
        const v = await fetchGate(ENV.yieldUrl, ctrl.signal);
        clearTimeout(t);
        return v;
      } catch {
        return demoGate();
      }
    },
    placeholderData: demoGate(),
    refetchInterval: offline ? false : 120_000,
  });
  const gate = q.data ?? demoGate();
  return { gate, loading: q.isFetching, source: gate.source };
}

/**
 * The forecast at the position the user is building (collateral, entry HF, deposit size). Live
 * mode asks the service and falls back to the demo snapshot — LABELLED demo, so the wizard says
 * which it is; demo mode uses the snapshot, evaluated at the registry floor with no deposit (the
 * wizard re-prices user net at the chosen LTV from the cell's numbers).
 */
export function useForecast(q: ForecastQuery) {
  const { offline } = useSession();
  const key = [q.collateral ?? "", q.entryHf ?? "", q.depositUsd ?? ""].join("|");
  const fq = useQuery<ForecastView>({
    queryKey: ["forecast", offline, key],
    queryFn: async () => {
      if (offline) return demoForecast();
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 6_000);
        const v = await fetchForecast(ENV.yieldUrl, q, ctrl.signal);
        clearTimeout(t);
        return v;
      } catch {
        return demoForecast();
      }
    },
    placeholderData: demoForecast(),
    refetchInterval: offline ? false : 120_000,
  });
  const forecast = fq.data ?? demoForecast();
  return { forecast, loading: fq.isFetching, source: forecast.source };
}

export function useIndexed(owner: Address | undefined, enabled: boolean) {
  const q = useQuery<IndexedAccount | null>({
    queryKey: ["indexed", owner],
    enabled: enabled && !!owner,
    queryFn: async () => {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5_000);
        const v = await fetchIndexedAccount(ENV.indexerUrl, owner as string, ctrl.signal);
        clearTimeout(t);
        return v;
      } catch {
        return null;
      }
    },
  });
  return q.data ?? null;
}

/**
 * The Oilskin deployment: env names the factory + router (+ keeper) and pins the
 * router's registry, LP venues and swap adapter (RT-20261124-8); readDeployment
 * reads them from the router and refuses a difference. Demo mode → the synthetic
 * DEMO_DEPLOYMENT (never signable). `null` while unknown or unconfigured.
 */
export function useDeployment(): { deployment: Deployment | null; configured: boolean; error: string | null; loading: boolean } {
  const s = useSession();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const configured = contractsConfigured();
  const q = useQuery<Deployment | null>({
    // The pins are part of the key (RT-20261124-8): readDeployment checks the router's views against them.
    queryKey: ["deployment", s.mode, ENV.oilskinFactory, ENV.oilskinRouter, ENV.oilskinRegistry, ENV.oilskinLpVenue, ENV.oilskinSwapAdapter, ENV.oilskinLpVenueDirect],
    enabled: s.mode === "live" && configured && !!client,
    staleTime: 10 * 60_000,
    queryFn: async () => {
      if (!client) return null;
      const keeper = /^0x[0-9a-fA-F]{40}$/.test(ENV.oilskinKeeper) ? (ENV.oilskinKeeper as Address) : null;
      return readDeployment(client, ENV.oilskinFactory as Address, ENV.oilskinRouter as Address, keeper);
    },
  });
  if (s.mode === "demo") return { deployment: DEMO_DEPLOYMENT, configured: true, error: null, loading: false };
  return { deployment: q.data ?? null, configured, error: q.error ? (q.error as Error).message : null, loading: q.isLoading };
}

/** Next up 15: why signing is off, in plain words, for SignStep (`lib/signingOff.ts`). */
export function useSigningOff(): SigningOff {
  const { configured, error, loading } = useDeployment();
  return signingOffReason({ configured, error, loading });
}

export function useAccountRead(market: MarketRead) {
  const s = useSession();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const { deployment } = useDeployment();
  const opts = useMemo(
    () => ({
      factory: deployment && !deployment.demo ? deployment.factory : undefined,
      lpVenue: deployment && !deployment.demo ? deployment.lpVenue : undefined,
      lpVenueDirect: deployment && !deployment.demo && deployment.lpVenueDirect ? deployment.lpVenueDirect : undefined,
      engine: deployment && !deployment.demo ? deployment.engine : undefined,
      // The registry turns the read venue-aware: every venue it names is asked for the account's health.
      registry: deployment && !deployment.demo ? deployment.registry : undefined,
      // The router carries the entry-HF record the account's ladder derives from (A4).
      router: deployment && !deployment.demo ? deployment.router : undefined,
      getBalance: client ? (a: { address: Address }) => client.getBalance(a) : undefined,
    }),
    [deployment, client],
  );
  const q = useQuery<AccountRead | null>({
    queryKey: ["account", s.address, s.mode, market.readAt, deployment?.factory ?? "none"],
    enabled: s.mode === "live" && !!client && !s.wrongNetwork,
    queryFn: async () => {
      if (!client) return null;
      try {
        const r = await readAccount(client, s.address, market, opts);
        // RT-1: the account address is the permit spender and the call target — never the RPC's word alone.
        if (r.account && opts.factory && !(await verifyAccountAddress(client as never, opts.factory, s.address, r.account))) return null;
        return r;
      } catch {
        return null;
      }
    },
    refetchInterval: 30_000,
  });
  return { account: q.data ?? null, loading: q.isFetching, error: q.data === null && q.isFetched && s.mode === "live", refetch: q.refetch };
}

/**
 * The keeper permission as it exists on the connected account. `null` means
 * "nothing granted / not readable", which the UI must render as "nobody is
 * protecting this position" — never as silence.
 */
export function useKeeperGrant(account: Address | null, deployment: Deployment | null): { grant: KeeperGrantRead | null; loading: boolean; refetch: () => void } {
  const s = useSession();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const enabled = s.mode === "live" && !!client && !!account && !!deployment && !deployment.demo && !!deployment.keeper;
  const q = useQuery<KeeperGrantRead | null>({
    queryKey: ["keeper-grant", account ?? "none", deployment?.router ?? "none", deployment?.keeper ?? "none"],
    enabled,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!client || !account || !deployment?.keeper) return null;
      try {
        return await readKeeperGrant(client as never, account, deployment.keeper, deployment.router);
      } catch {
        return null;
      }
    },
  });
  if (s.mode === "demo") return { grant: DEMO_KEEPER_GRANT, loading: false, refetch: () => {} };
  return { grant: q.data ?? null, loading: q.isFetching, refetch: () => void q.refetch() };
}

/**
 * RT-20261126-14: grants this account still gives keeper keys the deployment has retired
 * (`NEXT_PUBLIC_OILSKIN_RETIRED_KEEPERS`). Rotating the keeper key leaves them live until they expire; the dashboard
 * shows each and offers `revokeAll`. A read that fails is reported unread (every retired key), never as "none live".
 */
export function useRetiredKeeperGrants(account: Address | null, deployment: Deployment | null): { live: { keeper: Address; expiry: number }[]; unread: Address[]; malformed: string[]; refetch: () => void } {
  const s = useSession();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const { keepers, malformed } = parseRetiredKeepers(ENV.oilskinRetiredKeepers, deployment?.keeper ?? null);
  const enabled = s.mode === "live" && !!client && !!account && !!deployment && !deployment.demo && keepers.length > 0;
  const q = useQuery<{ live: { keeper: Address; expiry: number }[]; unread: Address[] }>({
    queryKey: ["retired-keeper-grants", account ?? "none", deployment?.router ?? "none", keepers.join(",")],
    enabled,
    refetchInterval: 5 * 60_000,
    queryFn: async () => {
      if (!client || !account || !deployment) return { live: [], unread: [] };
      try {
        return await readRetiredKeeperGrants(client as never, account, deployment.router, keepers, Math.floor(Date.now() / 1000));
      } catch {
        return { live: [], unread: keepers };
      }
    },
  });
  if (s.mode === "demo") return { live: [], unread: [], malformed: [], refetch: () => {} };
  return { ...(q.data ?? { live: [], unread: [] }), malformed, refetch: () => void q.refetch() };
}

/**
 * Venue replacements the registry owner has PROPOSED but not yet applied. A
 * non-empty list is a pending redirection of the contract your collateral sits
 * in — the delay is the only warning users get, so the UI must show it.
 * RT-20261124-28: a read that fails is reported as unread (every collateral), never as "nothing pending".
 */
export function usePendingVenues(deployment: Deployment | null): PendingRegistryChanges {
  const s = useSession();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const enabled = s.mode === "live" && !!client && !!deployment && !deployment.demo;
  const q = useQuery<PendingRegistryChanges>({
    queryKey: ["pending-venues", deployment?.registry ?? "none"],
    enabled,
    refetchInterval: 5 * 60_000,
    queryFn: async () => {
      if (!client || !deployment) return NO_PENDING_CHANGES;
      try {
        return await readPendingRegistryChanges(client as never, deployment.registry);
      } catch {
        return { ...NO_PENDING_CHANGES, unread: [...COLLATERAL_SYMBOLS] };
      }
    },
  });
  if (s.mode === "demo") return DEMO_PENDING_VENUES;
  return q.data ?? NO_PENDING_CHANGES;
}

/**
 * The entry guard's answer for a collateral asset, for the Review step (MASTER-PLAN D18): `null` while it is
 * read and in demo mode; otherwise what `checkEntry` says now. Re-read every minute, because a stale price or a
 * broken peg clears by itself. `runOpen` asks again before any prompt, so this is the early warning, not the
 * last word.
 */
/**
 * The Base cbZEC lane for `account` (null before the account exists): read only in live mode, against this build's
 * pins and the deployment's pinned registry. Null while loading or when not asked — the wizard treats that as shut.
 */
export function useCbZecLane(deployment: Deployment | null, account: Address | null, wanted: boolean): CbZecLane | null {
  const s = useSession();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const enabled = wanted && s.mode === "live" && !!client && !!deployment && !deployment.demo;
  const pins = cbzecPins();
  const q = useQuery<CbZecLane>({
    queryKey: ["cbzec-lane", deployment?.registry ?? "none", account ?? "none", ENV.oilskinCbzecVenue, ENV.oilskinCbzecGuard],
    enabled,
    refetchInterval: 60_000,
    queryFn: async () => readCbZecLane(client as never, { registry: deployment!.registry, pins, account }),
  });
  if (!enabled) return null;
  return q.data ?? null;
}

export function useEntryCheck(deployment: Deployment | null, collateral: CollateralSymbol | null): EntryCheck | null {
  const s = useSession();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const enabled = s.mode === "live" && !!client && !!deployment && !deployment.demo && !!collateral;
  const q = useQuery<EntryCheck>({
    queryKey: ["entry-check", deployment?.registry ?? "none", collateral ?? "none"],
    enabled,
    refetchInterval: 60_000,
    queryFn: async () => readEntryCheck(client as never, deployment!.registry, BASE_TOKENS[collateral!].address, collateral!),
  });
  if (!enabled) return null;
  return q.data ?? null;
}
