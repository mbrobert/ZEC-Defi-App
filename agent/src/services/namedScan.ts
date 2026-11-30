/**
 * Every address an event names in its indexed `account` argument over blocks [from, to], with the last block it was
 * named in (RT-20261124-18; Next up 33 and 110). Chunked; a provider refusing a response as too large (a burst of
 * events) gets the range again as two halves, at most `MAX_SPLITS` deep (≤ 2^MAX_SPLITS reads), before the failure is
 * passed on — a node that is simply down costs a bounded number of reads, never thousands. Lower-cased addresses.
 */
import { getAddress, type AbiEvent, type PublicClient } from "viem";
import type { Address } from "../types/evm.js";
import { withDeadline } from "./deadline.js";

/** Blocks per `eth_getLogs` (the factory discovery's chunk size). */
export const NAMED_SCAN_CHUNK = 2000n;
/** Times a failed range is halved and read again before the scan fails. */
export const MAX_SPLITS = 3;

/**
 * Every log of `event` from `address` over [from, to], chunked `NAMED_SCAN_CHUNK` blocks at a time; a range the provider
 * refuses is read again as two halves, at most `MAX_SPLITS` deep, before the failure is passed on.
 */
export async function scanLogs(
  client: PublicClient,
  address: Address,
  event: AbiEvent,
  from: bigint,
  to: bigint,
  opts: { deadlineMs: number; label: string; chunkBlocks?: bigint },
  signal?: AbortSignal
): Promise<{ args?: Record<string, unknown>; blockNumber?: bigint | null }[]> {
  const out: { args?: Record<string, unknown>; blockNumber?: bigint | null }[] = [];
  const readChunk = async (start: bigint, end: bigint, splits: number): Promise<void> => {
    let logs;
    try {
      logs = await withDeadline(`eth_getLogs ${opts.label}(${start}-${end})`, opts.deadlineMs, signal, () =>
        client.getLogs({ address, event, fromBlock: start, toBlock: end, strict: true })
      );
    } catch (e) {
      if (signal?.aborted || splits <= 0 || end <= start) throw e;
      const mid = start + (end - start) / 2n;
      await readChunk(start, mid, splits - 1);
      await readChunk(mid + 1n, end, splits - 1);
      return;
    }
    for (const log of logs) out.push(log as never);
  };
  const chunk = opts.chunkBlocks ?? NAMED_SCAN_CHUNK;
  for (let start = from; start <= to; start += chunk) {
    const end = start + chunk - 1n < to ? start + chunk - 1n : to;
    await readChunk(start, end, MAX_SPLITS);
  }
  return out;
}

export async function scanNamed(
  client: PublicClient,
  address: Address,
  event: AbiEvent,
  from: bigint,
  to: bigint,
  opts: { deadlineMs: number; label: string },
  signal?: AbortSignal
): Promise<Map<string, bigint>> {
  const named = new Map<string, bigint>();
  for (const log of await scanLogs(client, address, event, from, to, opts, signal)) {
    const account = log.args?.account;
    const block = log.blockNumber ?? to;
    if (typeof account !== "string") continue;
    const id = getAddress(account).toLowerCase();
    const prev = named.get(id);
    if (prev === undefined || block > prev) named.set(id, block);
  }
  return named;
}
