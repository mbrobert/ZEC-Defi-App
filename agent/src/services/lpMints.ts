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
import { scanLogs } from "./namedScan.js";

export const lpMintedEvent = directLpVenueAbi.find((x) => x.type === "event" && x.name === "LpMinted") as unknown as AbiEvent;

export interface LpMint {
  account: Address;
  id: bigint;
}

export class LpMintScanner {
  constructor(
    private readonly client: PublicClient,
    readonly venue: Address,
    private readonly opts: { chunkBlocks: number; deadlineMs: number }
  ) {
    if (!(opts.chunkBlocks >= 1)) throw new RangeError("chunkBlocks must be ≥ 1");
  }

  /**
   * Read [from, to] in windows of `chunkBlocks`; `onWindow` is awaited per window with its mints and last block (persist
   * the cursor there). A window that fails throws: the caller keeps its cursor and reads it again next tick.
   */
  async scan(
    from: bigint,
    to: bigint,
    onWindow: (found: LpMint[], lastBlock: bigint) => Promise<void>,
    signal?: AbortSignal,
    /** Wall-clock time (ms) after which no new window is started; the rest is read next time from the cursor. */
    stopAtMs = Number.POSITIVE_INFINITY
  ): Promise<{ found: number; through: bigint }> {
    const step = BigInt(this.opts.chunkBlocks);
    let found = 0;
    let through = from - 1n;
    for (let start = from; start <= to; start += step) {
      if (Date.now() >= stopAtMs) break;
      const end = start + step - 1n < to ? start + step - 1n : to;
      const logs = await scanLogs(this.client, this.venue, lpMintedEvent, start, end, { deadlineMs: this.opts.deadlineMs, label: "LpMinted", chunkBlocks: step }, signal);
      const window: LpMint[] = [];
      for (const log of logs) {
        const account = log.args?.account;
        const id = log.args?.positionId;
        // Decoded against the event's own topics (strict): an account or an id that is not there is not a mint.
        if (typeof account !== "string" || typeof id !== "bigint") continue;
        window.push({ account: account.toLowerCase() as Address, id });
      }
      await onWindow(window, end);
      found += window.length;
      through = end;
    }
    return { found, through };
  }
}
