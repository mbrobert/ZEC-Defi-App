/**
 * The entry health factor the router recorded for an account (BUILD-PLAN-2026-09-12 D7 / step A4).
 *
 * `StrategyRouter.entryHfWad(account)` is written by every open (leveraged or borrow-only) as the
 * venue measured it, and is 0 for an account that never opened through the router — or opened
 * through a router from before the record existed. The monitor derives the account's ladder from
 * it (`ladderFor` in packages/shared); 0 means "the floor's ladder", and the store says so.
 *
 * Read-only; bounded by the same deadline as every other chain read.
 */
import { getAbiItem, getAddress, type PublicClient } from "viem";
import { hfFromWad } from "@zyo/shared";
import { strategyRouterAbi } from "../abi/oilskin.js";
import type { Address } from "../types/evm.js";
import { withDeadline } from "./deadline.js";

export interface EntryHfReader {
  /** The recorded entry HF as a number (four decimals), or 0 when nothing is recorded. */
  read(account: Address, signal?: AbortSignal): Promise<number>;
  /**
   * Every address the router named in an `EntryHfRecorded` event in blocks [from, to] (lower-cased), with the last
   * block it was named in. The router
   * emits it on every borrow through it, so a new Oilskin loan is named here in the window it was opened in
   * (RT-20261124-18: the monitor values such an account at once instead of on the cold schedule). Throws on any
   * failed read: the caller then values every account, never fewer.
   */
  recordedIn?(from: bigint, to: bigint, signal?: AbortSignal): Promise<Map<string, bigint>>;
}

/** Blocks per `eth_getLogs` of the router's `EntryHfRecorded` (the factory discovery's own chunk size). */
const ENTRY_LOG_CHUNK = 2000n;
/** Times a failed range is halved and read again before the scan fails (review of Next up 33). */
const MAX_SPLITS = 3;
const ENTRY_HF_RECORDED = getAbiItem({ abi: strategyRouterAbi, name: "EntryHfRecorded" });

export class RouterEntryHfReader implements EntryHfReader {
  constructor(
    private readonly client: PublicClient,
    private readonly router: Address,
    private readonly opts: { deadlineMs: number }
  ) {}

  async read(account: Address, signal?: AbortSignal): Promise<number> {
    const wad = await withDeadline(`entryHfWad(${account})`, this.opts.deadlineMs, signal, () =>
      this.client.readContract({ address: this.router, abi: strategyRouterAbi, functionName: "entryHfWad", args: [account] })
    );
    return hfFromWad(wad);
  }

  async recordedIn(from: bigint, to: bigint, signal?: AbortSignal): Promise<Map<string, bigint>> {
    const named = new Map<string, bigint>();
    for (let start = from; start <= to; start += ENTRY_LOG_CHUNK) {
      const end = start + ENTRY_LOG_CHUNK - 1n < to ? start + ENTRY_LOG_CHUNK - 1n : to;
      await this.readChunk(start, end, named, MAX_SPLITS, signal);
    }
    return named;
  }

  /**
   * One range of the scan. A provider refuses a response that is too large (a burst of router events), so a failed
   * range is read again as two halves, at most `MAX_SPLITS` times deep (≤ 2^MAX_SPLITS reads), before the failure is
   * passed on — a node that is simply down costs a bounded number of reads, never thousands (review of Next up 33).
   */
  private async readChunk(start: bigint, end: bigint, named: Map<string, bigint>, splits: number, signal?: AbortSignal): Promise<void> {
    let logs;
    try {
      logs = await withDeadline(`eth_getLogs EntryHfRecorded(${start}-${end})`, this.opts.deadlineMs, signal, () =>
        this.client.getLogs({ address: this.router, event: ENTRY_HF_RECORDED, fromBlock: start, toBlock: end, strict: true })
      );
    } catch (e) {
      if (signal?.aborted || splits <= 0 || end <= start) throw e;
      const mid = start + (end - start) / 2n;
      await this.readChunk(start, mid, named, splits - 1, signal);
      await this.readChunk(mid + 1n, end, named, splits - 1, signal);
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
  }
}
