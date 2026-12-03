/**
 * RT-20261129-11 (MASTER-PLAN Next up 119, founder's answer 2026-11-29): the direct LP venue's record of what it minted
 * for each account, read from its own `LpMinted(account, positionId, …, staked)` log.
 *
 * The venue's stored record (`_stakedHere`) holds only the positions it STAKED. A position it minted but could not
 * stake (the gauge off, or refusing; a gas-starved stake reverts the open, RT-20261127-12) is then an NPM token like a
 * stranger's dust, and a capped close could leave it behind dust minted earlier. The venue emits `LpMinted` for every mint with `msg.sender` — the account itself, the
 * only caller of `open` — so no stranger can add an id to another account's record. The keeper reads the log once per
 * tick, beside discovery, and the dispatcher counts these ids as the account's own.
 */
import type { AbiEvent, PublicClient } from "viem";
import { directLpVenueAbi } from "../abi/oilskin.js";
import type { Address } from "../types/evm.js";
import { AbortedError, withDeadline } from "./deadline.js";

export const lpMintedEvent = directLpVenueAbi.find((x) => x.type === "event" && x.name === "LpMinted") as unknown as AbiEvent;

export interface LpMint {
  account: Address;
  id: bigint;
}

/** Blocks the record passes over unread at once (each read again every tick) before it stops at the next one. */
export const LP_MINT_MAX_PASSED = 8;

const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * Blocks whose `LpMinted` logs the provider will not return even one block at a time. The record has read past them
 * (its ids after them are kept) but its cursor holds just before the first, and each is read again every tick: the
 * scan throws this every tick until they read, so the monitor reports it every tick.
 */
export class LpMintPassedOverError extends Error {
  constructor(
    readonly blocks: readonly bigint[],
    cause: unknown
  ) {
    super(`the direct venue's LpMinted log at block(s) ${blocks.join(", ")} is refused even one block at a time — the mint record has read past it, its cursor holds before it, and it is read again every tick: ${causeText(cause)}`, { cause });
    this.name = "LpMintPassedOverError";
  }
}

/** Reads of blocks [from, to] refused for as long as one read is allowed: the scan stops there (item 68's rule). */
export class LpMintRefusedError extends Error {
  constructor(
    readonly from: bigint,
    readonly to: bigint,
    cause: unknown
  ) {
    super(`the direct venue's LpMinted reads were refused for one read's deadline, last at blocks ${from}-${to}: ${causeText(cause)}`, { cause });
    this.name = "LpMintRefusedError";
  }
}

export class LpMintScanner {
  /**
   * In memory only (RT-20261129-11 bypass): the blocks after the persisted cursor that the provider refused even alone,
   * oldest first, and the last block read in order past them. Used only while the cursor sits just below the first;
   * a restart forgets them and reads from the cursor again.
   */
  private passed: bigint[] = [];
  private aheadThrough = -1n;

  /** The blocks currently passed over (in memory, oldest first). */
  passedOver(): readonly bigint[] {
    return [...this.passed];
  }

  constructor(
    private readonly client: PublicClient,
    readonly venue: Address,
    private readonly opts: { chunkBlocks: number; deadlineMs: number }
  ) {
    if (!(opts.chunkBlocks >= 1)) throw new RangeError("chunkBlocks must be ≥ 1");
  }

  /**
   * Read [from, to] in windows of `chunkBlocks`; `onWindow` is awaited per range read with its mints and the block the
   * cursor may move to (persist it there).
   *
   * RT-20261129-11 (bypass of 26b2ec5): anyone can make the venue emit `LpMinted`, so a range can hold more logs than the
   * provider returns. A refused range is read again as two halves, left first, down to a single block (RT-20261127-8's
   * rule for discovery, Next up 68), each half handed to `onWindow` as it reads, so the cursor moves right up to a block
   * that cannot be read. Such a block is then passed over: the record reads on past it (a later unstaked own position is
   * still recorded — a held cursor would starve every one), its cursor holds before it, the block is read again every
   * tick, and the scan throws `LpMintPassedOverError` every tick until it reads. At most one block is newly passed over
   * per tick and `LP_MINT_MAX_PASSED` in all; a refusal after that ends the scan, so a node that is simply down costs
   * two leftmost split paths, never 2^k reads. Refused reads never bump the watchdog, so their time since the last read
   * that succeeded is held to one read deadline in all (`LpMintRefusedError`), as discovery's are.
   */
  async scan(
    from: bigint,
    to: bigint,
    onWindow: (found: LpMint[], lastBlock: bigint) => Promise<void>,
    signal?: AbortSignal,
    /** Wall-clock time (ms) after which no new window is started; the rest is read next time from the cursor. */
    stopAtMs = Number.POSITIVE_INFINITY
  ): Promise<{ found: number; through: bigint }> {
    if (this.passed[0] !== from) {
      this.passed = [];
      this.aheadThrough = from - 1n;
    }
    let found = 0;
    let through = from - 1n;
    let refusedMs = 0;
    let lastCause: unknown = null;
    let newlyPassed = 0;

    const read = async (start: bigint, end: bigint) => {
      if (refusedMs >= this.opts.deadlineMs) throw new LpMintRefusedError(start, end, lastCause);
      const t0 = Date.now();
      try {
        const logs = await withDeadline(`eth_getLogs LpMinted(${start}-${end})`, this.opts.deadlineMs - refusedMs, signal, () =>
          this.client.getLogs({ address: this.venue, event: lpMintedEvent, fromBlock: start, toBlock: end, strict: true })
        );
        refusedMs = 0;
        return logs as { args?: Record<string, unknown> }[];
      } catch (e) {
        // An aborted tick is never split or passed over: it stops here.
        if (signal?.aborted || e instanceof AbortedError) throw e;
        refusedMs += Date.now() - t0;
        lastCause = e;
        return null;
      }
    };
    /** Hand a read range's mints to `onWindow`; `readTo` is the last block now read in order (the cursor's, if none is passed over). */
    const deliver = async (logs: { args?: Record<string, unknown> }[], readTo: bigint) => {
      const window: LpMint[] = [];
      for (const log of logs) {
        const account = log.args?.account;
        const id = log.args?.positionId;
        // Decoded against the event's own topics (strict): an account or an id that is not there is not a mint.
        if (typeof account !== "string" || typeof id !== "bigint") continue;
        window.push({ account: account.toLowerCase() as Address, id });
      }
      const at = this.passed.length > 0 ? this.passed[0]! - 1n : readTo;
      await onWindow(window, at);
      // Only after the window is persisted: a failed write must not leave memory ahead of the record.
      if (readTo > this.aheadThrough) this.aheadThrough = readTo;
      found += window.length;
      through = at;
    };
    const readRange = async (start: bigint, end: bigint): Promise<void> => {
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
      if (end > start || newlyPassed > 0 || this.passed.length >= LP_MINT_MAX_PASSED) throw new LpMintRefusedError(start, end, lastCause);
      newlyPassed += 1;
      this.passed.push(start);
      this.aheadThrough = start;
    };

    const step = BigInt(this.opts.chunkBlocks);
    for (let start = this.aheadThrough + 1n; start <= to; start += step) {
      if (Date.now() >= stopAtMs) break;
      const end = start + step - 1n < to ? start + step - 1n : to;
      await readRange(start, end);
    }
    // The blocks passed over before, read again (after the new ones: a new mint is never held behind an old refusal).
    for (const block of [...this.passed]) {
      if (newlyPassed > 0 && block === this.passed[this.passed.length - 1]) break; // passed over this very tick
      if (refusedMs >= this.opts.deadlineMs) break;
      const logs = await read(block, block);
      if (logs === null) continue;
      this.passed = this.passed.filter((b) => b !== block);
      await deliver(logs, this.aheadThrough);
    }
    if (this.passed.length > 0) throw new LpMintPassedOverError(this.passed, lastCause);
    return { found, through };
  }
}
