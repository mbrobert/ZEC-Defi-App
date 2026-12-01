/**
 * The entry health factor the router recorded for an account (BUILD-PLAN-2026-09-12 D7 / step A4).
 *
 * `StrategyRouter.entryHfWad(account)` is written by every open (leveraged or borrow-only) and every
 * owner repay or withdrawal as the account's WORST book across every venue it owes on (RT-20261126-19,
 * Next up 36), and is 0 for an account that never opened through the router — or opened
 * through a router from before the record existed. The monitor derives the account's ladder from
 * it (`ladderFor` in packages/shared); 0 means "the floor's ladder", and the store says so.
 *
 * Read-only; bounded by the same deadline as every other chain read.
 */
import { getAbiItem, type PublicClient } from "viem";
import { hfFromWad } from "@zyo/shared";
import { strategyRouterAbi } from "../abi/oilskin.js";
import type { Address } from "../types/evm.js";
import { withDeadline } from "./deadline.js";
import { scanNamed } from "./namedScan.js";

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
    return scanNamed(this.client, this.router, ENTRY_HF_RECORDED, from, to, { deadlineMs: this.opts.deadlineMs, label: "EntryHfRecorded" }, signal);
  }
}
