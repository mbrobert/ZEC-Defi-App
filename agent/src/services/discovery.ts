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
 * handed to `onWindow` in block order, so the cursor advances right up to the block that cannot be read.
 *
 * RT-20261129-11, triage bypass 4 (a single block over the provider's cap held discovery's cursor for good, and every
 * account created after it went unregistered — and with it the mint record, which reads no further than discovery):
 * a single block that is still refused is PASSED OVER, as the mint record's are (`lpMints.ts`). Discovery reads on past
 * it, so accounts created after it are registered, but the cursor holds just before it (an account may sit in it, and
 * it is never skipped), the block is read again every tick, and the scan throws `DiscoveryPassedOverError` every tick
 * until it reads — a failure the monitor counts and pages. At most one block is newly passed over per tick and
 * `DISCOVERY_MAX_PASSED` in all; a refusal past that ends the scan (`DiscoveryStuckError` at the cap,
 * `DiscoveryRefusedError` otherwise). A node that is simply down therefore costs one leftmost split path and one read
 * more: ⌈log2 chunkBlocks⌉ + 2 reads, never 2^k. The blocks passed over are kept in memory only: a restart reads from
 * the cursor again and finds them again.
 *
 * Refused reads never bump the tick's watchdog, so the time spent on them since the last read that succeeded is held
 * to one read deadline in all: each split read is allowed only what is left of it (review of Next up 68, High). A
 * provider that refuses slowly or times out therefore costs at most `deadlineMs` between progress bumps — always under
 * the watchdog's stall time, which the config requires to exceed it — and ends the scan with `DiscoveryRefusedError`, a
 * failure the monitor counts and pages, never an aborted tick that would cost every known account its evaluation.
 *
 * Review W10-R1 (a window whose read TIMES OUT was never split — one timeout spends the whole deadline — so a provider
 * with no result cap that answers a flooded range too slowly held the cursor for good): when the deadline runs out, the
 * next tick reads in windows half the size of the last read refused (`windowBlocks`, in memory, down to one block), and
 * a scan that returns with nothing refused doubles it back towards `chunkBlocks`. Each tick therefore makes progress,
 * and refused time per watchdog bump stays under one read deadline.
 */

/** Blocks discovery passes over unread at once (each read again every tick) before it stops at the next one. */
export const DISCOVERY_MAX_PASSED = 8;

/** A single block refused even alone while `DISCOVERY_MAX_PASSED` blocks are passed over already: the scan stops here. */
export class DiscoveryStuckError extends Error {
  constructor(
    readonly block: bigint,
    cause: unknown
  ) {
    super(`factory log read refused at block ${block}, with ${DISCOVERY_MAX_PASSED} blocks passed over already: ${causeText(cause)}`, { cause });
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
    super(`factory log reads refused, last at blocks ${from}-${to}: ${causeText(cause)}`, { cause });
    this.name = "DiscoveryRefusedError";
  }
}

/**
 * Blocks whose factory logs the provider will not return even one block at a time. Discovery has read past them (the
 * accounts after them are registered) but its cursor holds just before the first, and each is read again every tick:
 * the scan throws this every tick until they read, so the monitor counts and pages it.
 */
export class DiscoveryPassedOverError extends Error {
  constructor(
    readonly blocks: readonly bigint[],
    cause: unknown
  ) {
    super(`factory log read refused even one block at a time at ${blocksText(blocks)} — discovery has read past it, its cursor holds before it, and it is read again every tick: ${causeText(cause)}`, { cause });
    this.name = "DiscoveryPassedOverError";
  }
}

const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
const blocksText = (blocks: readonly bigint[]): string => (blocks.length === 1 ? `block ${blocks[0]}` : `blocks ${blocks.join(", ")}`);

export interface DiscoveryScanResult {
  windows: number;
  found: number;
  /** The last cursor handed to `onWindow` (`from - 1` when none): the scan reached `to` only when this equals it. */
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
  /**
   * In memory only: the blocks after the persisted cursor that the provider refused even alone, oldest first, and the
   * last block read in order past them. Used only while the cursor sits just below the first; a restart forgets them.
   */
  private passed: bigint[] = [];
  private aheadThrough = -1n;
  /** The window this tick reads in (review W10-R1): `chunkBlocks`, halved after a scan refused for its deadline. */
  private window: bigint;

  constructor(
    private readonly client: PublicClient,
    private readonly opts: DiscoveryOptions
  ) {
    if (!(opts.chunkBlocks >= 1)) throw new RangeError("chunkBlocks must be ≥ 1");
    this.window = BigInt(opts.chunkBlocks);
  }

  /** The window the next scan reads in (review W10-R1). */
  windowBlocks(): number {
    return Number(this.window);
  }

  /** The blocks currently passed over (in memory, oldest first). */
  passedOver(): readonly bigint[] {
    return [...this.passed];
  }

  /**
   * Scan [from, to] inclusive. `onWindow` is awaited per range read with the accounts found and the block the cursor
   * may move to (persist it there): the range's last block, or just before the first block passed over.
   */
  async scan(
    from: bigint,
    to: bigint,
    onWindow: (found: DiscoveredAccount[], lastBlock: bigint) => Promise<void>,
    signal?: AbortSignal
  ): Promise<DiscoveryScanResult> {
    if (this.passed[0] !== from) {
      this.passed = [];
      this.aheadThrough = from - 1n;
    }
    let windows = 0;
    let found = 0;
    let through = from - 1n;
    let refused = 0;
    let firstRefused: string | null = null;
    // Time spent on refused reads since the last read that succeeded (and bumped the watchdog).
    let refusedMs = 0;
    let lastCause: unknown = null;
    let newlyPassed = 0;
    /** The size of the last read the provider refused (review W10-R1). */
    let lastRefusedSize = 0n;
    /** True when the scan stopped because refused reads took the whole read deadline (review W10-R1). */
    let deadlineSpent = false;

    /** One read; null when the provider refused it. An aborted tick is never split or passed over: it throws. */
    const read = async (start: bigint, end: bigint) => {
      const t0 = Date.now();
      try {
        const logs = await withDeadline(`eth_getLogs(${start}-${end})`, this.opts.deadlineMs - refusedMs, signal, () =>
          this.client.getLogs({
            address: this.opts.factory,
            event: this.opts.event,
            fromBlock: start,
            toBlock: end,
            strict: true,
          })
        );
        refusedMs = 0;
        return logs as { args?: Record<string, unknown>; blockNumber?: bigint | null }[];
      } catch (e) {
        if (signal?.aborted || e instanceof AbortedError) throw e;
        refusedMs += Date.now() - t0;
        refused += 1;
        firstRefused ??= `${start}-${end}`;
        lastCause = e;
        lastRefusedSize = end - start + 1n;
        return null;
      }
    };
    /** Hand a read range's accounts to `onWindow`; `readTo` is the last block now read in order. */
    const deliver = async (logs: { args?: Record<string, unknown>; blockNumber?: bigint | null }[], readTo: bigint) => {
      this.opts.onProgress?.();
      const out: DiscoveredAccount[] = [];
      for (const log of logs) {
        const args = log.args ?? {};
        const owner = args[this.opts.argNames.owner];
        const account = args[this.opts.argNames.account];
        if (typeof owner !== "string" || typeof account !== "string" || !isAddress(owner) || !isAddress(account)) {
          // A log that does not decode to two addresses is not one of ours; skip, never guess.
          continue;
        }
        if (log.blockNumber === null || log.blockNumber === undefined) continue;
        out.push({ owner, account, blockNumber: log.blockNumber });
      }
      const at = this.passed.length > 0 ? this.passed[0]! - 1n : readTo;
      await onWindow(out, at);
      // Only after the window is persisted: a failed write must not leave memory ahead of the store.
      if (readTo > this.aheadThrough) this.aheadThrough = readTo;
      found += out.length;
      windows += 1;
      through = at;
    };
    const readRange = async (start: bigint, end: bigint): Promise<void> => {
      if (signal?.aborted) return;
      if (refusedMs >= this.opts.deadlineMs) {
        deadlineSpent = true;
        throw new DiscoveryRefusedError(start, end, lastCause);
      }
      const logs = await read(start, end);
      if (logs !== null) {
        await deliver(logs, end);
        return;
      }
      if (end > start && newlyPassed === 0) {
        const mid = start + (end - start) / 2n;
        await readRange(start, mid); // left first: a failing left half ends the scan before the right is read
        await readRange(mid + 1n, end);
        return;
      }
      if (end > start || newlyPassed > 0) throw new DiscoveryRefusedError(start, end, lastCause);
      if (this.passed.length >= DISCOVERY_MAX_PASSED) throw new DiscoveryStuckError(start, lastCause);
      newlyPassed += 1;
      this.passed.push(start);
      this.aheadThrough = start;
    };

    const step = this.window;
    try {
      for (let start = this.aheadThrough + 1n; start <= to; start += step) {
        if (signal?.aborted) break;
        const end = start + step - 1n < to ? start + step - 1n : to;
        await readRange(start, end);
      }
    } catch (e) {
      // Refused for the deadline (a timeout, or slow refusals): the next tick reads in half the last refused read's size.
      if (e instanceof DiscoveryRefusedError && deadlineSpent && lastRefusedSize > 0n) {
        const half = lastRefusedSize / 2n;
        this.window = half < 1n ? 1n : half < this.window ? half : this.window;
      }
      throw e;
    }
    // The blocks passed over before, read again (after the new ones: a new account is never held behind an old refusal).
    for (const block of [...this.passed]) {
      if (signal?.aborted) break;
      if (newlyPassed > 0 && block === this.passed[this.passed.length - 1]) break; // passed over this very tick
      if (refusedMs >= this.opts.deadlineMs) break;
      const logs = await read(block, block);
      if (logs === null) continue;
      this.passed = this.passed.filter((b) => b !== block);
      await deliver(logs, this.aheadThrough);
    }
    if (this.passed.length > 0) throw new DiscoveryPassedOverError(this.passed, lastCause);
    if (refused === 0 && this.window < BigInt(this.opts.chunkBlocks)) {
      const twice = this.window * 2n;
      this.window = twice < BigInt(this.opts.chunkBlocks) ? twice : BigInt(this.opts.chunkBlocks);
    }
    return { windows, found, through, refused, firstRefused };
  }
}

/** Consecutive failing discovery ticks before the operator is paged (the head read's threshold), and between pages. */
export const DISCOVERY_PAGE_EVERY = 3;

/**
 * The critical page for a discovery that has failed `streak` ticks running, or null when this tick does not page:
 * the 3rd consecutive failure, then every 3rd — a block passed over never completes a scan, so it cannot reset its
 * own count.
 */
export function discoveryFailurePage(streak: number, error: unknown, cursor: bigint | null): string | null {
  if (streak < DISCOVERY_PAGE_EVERY || streak % DISCOVERY_PAGE_EVERY !== 0) return null;
  const at = cursor === null ? "no block registered yet" : `cursor at block ${cursor}`;
  const limit = `If that is a result or block-range limit, move the keeper to an RPC (remote procedure call) provider with a higher eth_getLogs limit; otherwise the provider is failing.`;
  if (error instanceof DiscoveryPassedOverError) {
    return (
      `new accounts may be missed: the provider has refused the factory log read at ${blocksText(error.blocks)} even one block at a time, ` +
      `failing discovery ${streak} ticks running (${at}). Accounts created after those blocks are still registered; an account created IN them ` +
      `is not registered or protected until they read, and they are read again every tick. The provider's error: ${causeText(error.cause)}. ${limit}`
    );
  }
  if (error instanceof DiscoveryStuckError) {
    return (
      `new accounts are not being found: the provider has refused the factory log read at block ${error.block}, with ${DISCOVERY_MAX_PASSED} blocks ` +
      `passed over already, ${streak} ticks running (${at}). Accounts created from block ${error.block} on are not registered or protected. ` +
      `The provider's error: ${causeText(error.cause)}. ${limit}`
    );
  }
  const msg = error instanceof Error ? error.message : String(error);
  return (
    `new accounts are not being found: the factory log read has failed ${streak} ticks running (${at}): ${msg}. ` +
    `Accounts created after the cursor are not registered or protected.`
  );
}
