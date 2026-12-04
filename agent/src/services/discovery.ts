import type { AbiEvent, PublicClient } from "viem";
import type { Address } from "../types/evm.js";
import { isAddress } from "../types/evm.js";
import { AbortedError, withDeadline } from "./deadline.js";

/**
 * Discovers OilskinAccounts from the factory's `AccountCreated` logs.
 *
 * Scans in bounded block windows from a persisted cursor; each window has a
 * deadline and honours the tick signal. The caller persists the cursor after
 * each window it has fully registered, so a crash mid-scan re-reads at most
 * one window (and registration is duplicate-safe).
 *
 * RT-20261127-8 (Next up 68): anyone can create accounts, so a window can hold more logs than the provider will
 * return. A refused window is read again as two halves, left first, down to a single block; every half that reads is
 * handed to `onWindow` in block order, so the cursor advances right up to the block that cannot be read. A single
 * block that still fails throws `DiscoveryStuckError` — never skipped, since a real account may sit in it. A node
 * that is simply down fails down the leftmost path only: ⌈log2 chunkBlocks⌉ + 1 reads, never 2^k.
 *
 * Refused reads never bump the tick's watchdog, so the time spent on them since the last read that succeeded is held
 * to one read deadline in all: each split read is allowed only what is left of it (review of Next up 68, High). A
 * provider that refuses slowly or times out therefore costs at most `deadlineMs` between progress bumps — always under
 * the watchdog's stall time, which the config requires to exceed it — and ends the scan with `DiscoveryRefusedError`, a
 * failure the monitor counts and pages, never an aborted tick that would cost every known account its evaluation.
 */

/** A single block whose factory logs the provider will not return: discovery cannot pass it. */
export class DiscoveryStuckError extends Error {
  constructor(
    readonly block: bigint,
    cause: unknown
  ) {
    super(`factory log read refused at block ${block}: ${causeText(cause)}`, { cause });
    this.name = "DiscoveryStuckError";
  }
}

/** Reads of blocks [from, to] refused for as long as one read is allowed: the scan stops here, counted as a failure. */
export class DiscoveryRefusedError extends Error {
  constructor(
    readonly from: bigint,
    readonly to: bigint,
    cause: unknown
  ) {
    super(`factory log reads refused for one read's deadline, last at blocks ${from}-${to}: ${causeText(cause)}`, { cause });
    this.name = "DiscoveryRefusedError";
  }
}

const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export interface DiscoveryScanResult {
  windows: number;
  found: number;
  /** The last block handed to `onWindow` (`from - 1` when none): the scan reached `to` only when this equals it. */
  through: bigint;
  /** Reads the provider refused and that were read again in halves. */
  refused: number;
  /** The first refused range, for the log. */
  firstRefused: string | null;
}
/** What one tick's discovery did, as a monitor sums it up (Next up 68). */
export interface DiscoverResult {
  registered: number;
  /** The scan reached the head (false only when the tick was aborted part-way). */
  complete: boolean;
  refused: number;
  firstRefused: string | null;
}

export interface DiscoveredAccount {
  owner: Address;
  account: Address;
  blockNumber: bigint;
}

export interface DiscoveryOptions {
  factory: Address;
  event: AbiEvent;
  /** Names of the decoded args carrying owner and account. */
  argNames: { owner: string; account: string };
  chunkBlocks: number;
  deadlineMs: number;
  onProgress?: () => void;
}

export class AccountDiscovery {
  constructor(
    private readonly client: PublicClient,
    private readonly opts: DiscoveryOptions
  ) {
    if (!(opts.chunkBlocks >= 1)) throw new RangeError("chunkBlocks must be ≥ 1");
  }

  /**
   * Scan [from, to] inclusive. `onWindow` is awaited per window with the
   * accounts found and the last block of that window (persist the cursor there).
   */
  async scan(
    from: bigint,
    to: bigint,
    onWindow: (found: DiscoveredAccount[], lastBlock: bigint) => Promise<void>,
    signal?: AbortSignal
  ): Promise<DiscoveryScanResult> {
    let windows = 0;
    let found = 0;
    let through = from - 1n;
    let refused = 0;
    let firstRefused: string | null = null;
    // Time spent on refused reads since the last read that succeeded (and bumped the watchdog).
    let refusedMs = 0;
    const readRange = async (start: bigint, end: bigint): Promise<void> => {
      if (signal?.aborted) return;
      const allowMs = this.opts.deadlineMs - refusedMs;
      let logs;
      const t0 = Date.now();
      try {
        logs = await withDeadline(`eth_getLogs(${start}-${end})`, allowMs, signal, () =>
          this.client.getLogs({
            address: this.opts.factory,
            event: this.opts.event,
            fromBlock: start,
            toBlock: end,
            strict: true,
          })
        );
      } catch (e) {
        // An aborted tick is never split: it stops here.
        if (signal?.aborted || e instanceof AbortedError) throw e;
        refusedMs += Date.now() - t0;
        refused += 1;
        firstRefused ??= `${start}-${end}`;
        if (end <= start) throw new DiscoveryStuckError(start, e);
        if (refusedMs >= this.opts.deadlineMs) throw new DiscoveryRefusedError(start, end, e);
        const mid = start + (end - start) / 2n;
        await readRange(start, mid); // left first: a failing left half throws before the right is read
        await readRange(mid + 1n, end);
        return;
      }
      refusedMs = 0;
      this.opts.onProgress?.();
      const out: DiscoveredAccount[] = [];
      for (const log of logs) {
        const args = (log as { args?: Record<string, unknown> }).args ?? {};
        const owner = args[this.opts.argNames.owner];
        const account = args[this.opts.argNames.account];
        if (typeof owner !== "string" || typeof account !== "string" || !isAddress(owner) || !isAddress(account)) {
          // A log that does not decode to two addresses is not one of ours; skip, never guess.
          continue;
        }
        if (log.blockNumber === null || log.blockNumber === undefined) continue;
        out.push({ owner, account, blockNumber: log.blockNumber });
      }
      found += out.length;
      windows += 1;
      await onWindow(out, end);
      through = end;
    };
    const step = BigInt(this.opts.chunkBlocks);
    for (let start = from; start <= to; start += step) {
      if (signal?.aborted) break;
      const end = start + step - 1n < to ? start + step - 1n : to;
      await readRange(start, end);
    }
    return { windows, found, through, refused, firstRefused };
  }
}

/** Consecutive failing discovery ticks before the operator is paged (the head read's threshold), and between pages. */
export const DISCOVERY_PAGE_EVERY = 3;

/**
 * The critical page for a discovery that has failed `streak` ticks running, or null when this tick does not page:
 * the 3rd consecutive failure, then every 3rd — a stuck block never completes a scan, so it cannot reset its own count.
 */
export function discoveryFailurePage(streak: number, error: unknown, cursor: bigint | null): string | null {
  if (streak < DISCOVERY_PAGE_EVERY || streak % DISCOVERY_PAGE_EVERY !== 0) return null;
  const at = cursor === null ? "no block registered yet" : `cursor at block ${cursor}`;
  if (error instanceof DiscoveryStuckError) {
    return (
      `new accounts are not being found: the provider has refused the factory log read at block ${error.block} ` +
      `${streak} ticks running (${at}). Accounts created from block ${error.block} on are not registered or protected. ` +
      `The provider's error: ${causeText(error.cause)}. If that is a result or block-range limit, move the keeper to an ` +
      `RPC with a higher eth_getLogs limit; otherwise the RPC is failing.`
    );
  }
  const msg = error instanceof Error ? error.message : String(error);
  return (
    `new accounts are not being found: the factory log read has failed ${streak} ticks running (${at}): ${msg}. ` +
    `Accounts created after the cursor are not registered or protected.`
  );
}
