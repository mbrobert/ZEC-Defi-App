"use client";

/** React hooks for the Solana surfaces: the wallet session, the yield service's Kamino view, the user's position. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { ENV } from "@/lib/env";
import { SOLANA_ENV, solanaConfigured, solanaKeeperConfigured } from "./env";
import { readSolanaPosition, readZecScopePrice, type ScopePrice, type SolanaPosition } from "./reads";
import { KAMINO_ZCASH_MARKET } from "@zyo/shared";
import { demoSolanaBorrow, fetchSolanaBorrow, unavailableSolanaBorrow, type SolanaBorrowQuery, type SolanaBorrowView } from "./yield";
import { fetchForecast, type ForecastView } from "@/lib/forecast";
import { demoLoopForecast, LOOP_COLLATERAL_LABEL } from "./loop";

export interface SolanaSession {
  mode: "demo" | "live";
  connected: boolean;
  publicKey: PublicKey | null;
  /** The program id is configured for a named cluster; without it every surface is demo. */
  configured: boolean;
  keeperConfigured: boolean;
  /** Skip every network call (e2e / static demo). */
  offline: boolean;
}
export function useSolanaSession(): SolanaSession {
  const { publicKey, connected } = useWallet();
  const offline = ENV.forceDemo;
  const configured = solanaConfigured();
  const live = !offline && configured && connected && publicKey !== null;
  return { mode: live ? "live" : "demo", connected: live, publicKey: live ? publicKey : null, configured, keeperConfigured: solanaKeeperConfigured(), offline };
}

/**
 * The yield service's view of Kamino for this query. The demo snapshot only in an offline (demo) build: anywhere
 * else a read that failed, timed out or has not answered yet is "unavailable" (every number null), never the
 * snapshot, because the dashboard prices a real loan from this view (RT-20261127-50).
 */
export function useSolanaBorrowView(q: SolanaBorrowQuery): { view: SolanaBorrowView; loading: boolean } {
  const { offline } = useSolanaSession();
  const key = [q.collateralZec ?? "", q.amountUsdc ?? "", q.entryHf ?? ""].join("|");
  const fq = useQuery<SolanaBorrowView>({
    queryKey: ["solana-borrow", offline, key],
    queryFn: async () => {
      if (offline) return demoSolanaBorrow();
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 6_000);
        const v = await fetchSolanaBorrow(ENV.yieldUrl, q, ctrl.signal);
        clearTimeout(t);
        return v;
      } catch {
        return unavailableSolanaBorrow("kamino_unavailable");
      }
    },
    placeholderData: offline ? demoSolanaBorrow() : undefined,
    refetchInterval: offline ? false : 60_000,
  });
  return { view: fq.data ?? (offline ? demoSolanaBorrow() : unavailableSolanaBorrow("kamino_unavailable")), loading: fq.isFetching };
}

/**
 * The cross-chain loop's forecast for the position being built: `/v1/forecast?crossChain=1` at this entry HF and
 * collateral size (so the post-borrow Kamino rate is the cell's), the generated snapshot when offline or unreachable
 * — labelled demo wherever it is shown.
 */
export function useLoopForecast(q: { entryHf?: number; depositUsd?: number; enabled: boolean }): { forecast: ForecastView; loading: boolean } {
  const { offline } = useSolanaSession();
  const key = [q.entryHf ?? "", q.depositUsd ?? ""].join("|");
  const fq = useQuery<ForecastView>({
    queryKey: ["solana-loop-forecast", offline, key],
    enabled: q.enabled,
    queryFn: async () => {
      if (offline) return demoLoopForecast();
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 6_000);
        const v = await fetchForecast(ENV.yieldUrl, { collateral: LOOP_COLLATERAL_LABEL, entryHf: q.entryHf, depositUsd: q.depositUsd, crossChain: true }, ctrl.signal);
        clearTimeout(t);
        return v;
      } catch {
        return demoLoopForecast();
      }
    },
    placeholderData: demoLoopForecast(),
    refetchInterval: offline ? false : 120_000,
  });
  return { forecast: fq.data ?? demoLoopForecast(), loading: fq.isFetching };
}

/** The connected wallet's Oilskin position on Solana; null in demo mode. */
export function useSolanaPosition(): { position: SolanaPosition | null; loading: boolean; error: string | null; refetch: () => void } {
  const { connection } = useConnection();
  const s = useSolanaSession();
  const [position, setPosition] = useState<SolanaPosition | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const programId = useMemo(() => (s.configured ? new PublicKey(SOLANA_ENV.programId) : null), [s.configured]);
  const keeper = useMemo(() => (s.keeperConfigured ? new PublicKey(SOLANA_ENV.keeper) : null), [s.keeperConfigured]);
  useEffect(() => {
    if (!s.connected || !s.publicKey || !programId) {
      setPosition(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    readSolanaPosition(connection, programId, s.publicKey, keeper)
      .then((p) => {
        if (!cancelled) {
          setPosition(p);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connection, programId, keeper, s.connected, s.publicKey, tick]);
  const refetch = useCallback(() => setTick((t) => t + 1), []);
  return { position, loading, error, refetch };
}

/**
 * Scope's ZEC price read through the wallet's own RPC, in a connected session only — the second source the sign
 * gate compares the yield service's price against (`priceCrossCheckProblem`). Null while unread or unreadable.
 */
export function useZecChainPrice(): ScopePrice | null {
  const { connection } = useConnection();
  const { connected } = useSolanaSession();
  const q = useQuery<ScopePrice | null>({
    queryKey: ["solana-zec-scope-price", connected],
    enabled: connected,
    queryFn: async () => {
      try {
        return await readZecScopePrice(connection, KAMINO_ZCASH_MARKET.reserves.ZEC.scopePriceChain[0]);
      } catch {
        return null;
      }
    },
    refetchInterval: 60_000,
  });
  return connected ? (q.data ?? null) : null;
}
