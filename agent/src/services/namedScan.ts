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
    for (const log of logs) {
      const account = (log as { args?: { account?: unknown } }).args?.account;
      const block = (log as { blockNumber?: bigint | null }).blockNumber ?? end;
      if (typeof account !== "string") continue;
      const id = getAddress(account).toLowerCase();
      const prev = named.get(id);
      if (prev === undefined || block > prev) named.set(id, block);
    }
  };
  for (let start = from; start <= to; start += NAMED_SCAN_CHUNK) {
    const end = start + NAMED_SCAN_CHUNK - 1n < to ? start + NAMED_SCAN_CHUNK - 1n : to;
    await readChunk(start, end, MAX_SPLITS);
  }
  return named;
}
