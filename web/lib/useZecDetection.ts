"use client";

/**
 * Reads the connected wallets for ZEC (see `zecDetect.ts` for the rules). Base: cbZEC exists only on Base
 * mainnet, so a Sepolia build does not read it. Solana: only a build named for mainnet-beta reads, so nothing
 * falls back to mainnet by accident (SOLANA-ARCHITECTURE.md §6). Demo builds read nothing.
 */
import { useQuery } from "@tanstack/react-query";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useAccount, usePublicClient } from "wagmi";
import { base } from "wagmi/chains";
import { CHAIN_ID } from "./chain";
import { ENV } from "./env";
import { SOLANA_ENV } from "./solana/env";
import { readCbZecUnits, readSolanaZecUnits, type CbZecReader, type WalletReading, type ZecDetection } from "./zecDetect";

function readingOf(q: { isError: boolean; data: bigint | undefined }, address: string): WalletReading {
  if (q.isError) return { state: "error" };
  if (q.data === undefined) return { state: "loading" };
  return { state: "read", units: q.data, address };
}

export function useZecDetection(): ZecDetection {
  const offline = ENV.forceDemo;

  const { address, isConnected } = useAccount();
  const client = usePublicClient({ chainId: CHAIN_ID });
  const baseReadable = CHAIN_ID === base.id;
  const baseOn = !offline && baseReadable && isConnected && !!address && !!client;
  const bq = useQuery({
    queryKey: ["zec-detect-base", address ?? ""],
    enabled: baseOn,
    queryFn: () => readCbZecUnits(client as unknown as CbZecReader, address as string),
    refetchInterval: 60_000,
  });

  const { publicKey, connected } = useWallet();
  const { connection } = useConnection();
  const solanaReadable = SOLANA_ENV.cluster === "mainnet-beta";
  const solanaOn = !offline && solanaReadable && connected && publicKey !== null;
  const owner = publicKey?.toBase58() ?? "";
  const sq = useQuery({
    queryKey: ["zec-detect-solana", owner],
    enabled: solanaOn,
    queryFn: () => readSolanaZecUnits(connection, publicKey!),
    refetchInterval: 60_000,
  });

  const baseReading: WalletReading = offline
    ? { state: "not-readable", why: "This is a demo build; it reads no wallet." }
    : !baseReadable
      ? { state: "not-readable", why: "cbZEC exists on Base mainnet only, and this build runs on a test network." }
      : !isConnected || !address
        ? { state: "not-connected" }
        : readingOf(bq, address);

  const solanaReading: WalletReading = offline
    ? { state: "not-readable", why: "This is a demo build; it reads no wallet." }
    : !solanaReadable
      ? { state: "not-readable", why: "Solana is not switched on in this build." }
      : !connected || publicKey === null
        ? { state: "not-connected" }
        : readingOf(sq, owner);

  return { solana: solanaReading, base: baseReading };
}
