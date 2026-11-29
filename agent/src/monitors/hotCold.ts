/**
 * Which accounts a keeper tick values (RT-20261124-18, Next up 33 for Base and 110 for perps). Anyone can mint
 * accounts with the factory, so valuing every one every tick let a flood throttle the provider and starve real
 * positions of reads. Accounts are HOT (every tick) or COLD (a bounded, least-recently-valued rotation):
 *   - HOT: an account a venue or router named in its "a position was just opened" event whose valuation has not yet
 *     been written past `settleBlocks` after that event (first in the order), then any account last valued with debt,
 *     UNKNOWN or in an episode, then any never valued;
 *   - COLD: last valued NO_DEBT, in no episode, not named — at most `coldPerTick` a tick, least recently valued first,
 *     so each is reached within ⌈cold / coldPerTick⌉ ticks however many more are minted.
 * The event scan re-reads `SCAN_OVERLAP_BLOCKS` below its cursor (reorgs, lagging nodes); a restart, a failed scan or
 * a range over `MAX_SCAN_BLOCKS` values EVERY account that tick and moves the cursor only once that tick has finished
 * and its bookkeeping is written. A position opened around the signalling contract is seen on the cold rotation.
 * The two monitors keep one `HotColdState` each; nothing here is persisted (a restart values everyone once).
 */
import type { AccountRecord } from "../store/keeperStore.js";

/** Cold accounts valued per tick when the config names none. A keeper policy number, not a chain fact. */
export const DEFAULT_COLD_PER_TICK = 16;
/** Blocks re-read below the scan cursor every tick: about 51 s of Base at 0.2 s blocks. A keeper margin, not a chain fact. */
export const SCAN_OVERLAP_BLOCKS = 256n;
/** A scan longer than this (a long outage) is not read: the tick values every account and the cursor restarts at the head. */
export const MAX_SCAN_BLOCKS = 20_000n;

/**
 * Rotate the evaluation order by a PERSISTED counter so no account is always
 * last. It used to rotate by the block number: Base makes a block every ~2 s,
 * so at the default 30 s poll the head advances by ~15 per tick and `head % n`
 * never moved for any account count dividing 15 — the rotation that exists to
 * stop the same accounts being truncated truncated the same accounts
 * (audit C-LOW-3).
 */
export function rotate<T>(items: readonly T[], seed: bigint): T[] {
  if (items.length === 0) return [];
  const start = Number(((seed % BigInt(items.length)) + BigInt(items.length)) % BigInt(items.length));
  return [...items.slice(start), ...items.slice(0, start)];
}

/** True when `patch` changes any field of `rec` other than `lastEvaluatedAt`. */
export function changes<Id extends string>(rec: AccountRecord<Id>, patch: Partial<AccountRecord<Id>>): boolean {
  for (const [k, v] of Object.entries(patch)) {
    if (k === "lastEvaluatedAt") continue;
    const cur = (rec as unknown as Record<string, unknown>)[k];
    if (JSON.stringify(cur ?? null) !== JSON.stringify(v ?? null)) return true;
  }
  return false;
}

/** The accounts a tick values, in order (see the module comment). `everyone`: all of them, cold included. */
export function scheduleAccounts<R extends { account: string; lastValuation: AccountRecord["lastValuation"]; episode: number | null }>(
  all: readonly R[],
  o: { named: { has(id: string): boolean }; everyone: boolean; seq: number; coldPerTick: number; lastValued: ReadonlyMap<string, number> }
): { accounts: R[]; cold: number; coldSkipped: number } {
  const named: R[] = [];
  const hot: R[] = [];
  const fresh: R[] = [];
  const cold: R[] = [];
  for (const a of all) {
    const id = a.account.toLowerCase();
    if (o.named.has(id)) named.push(a);
    else if (a.lastValuation === null) fresh.push(a);
    else if (a.lastValuation === "NO_DEBT" && a.episode === null) cold.push(a);
    else hot.push(a);
  }
  const seq = BigInt(o.seq);
  const head = [...rotate(named, seq), ...rotate(hot, seq), ...rotate(fresh, seq)];
  const k = Math.max(1, Math.floor(o.coldPerTick));
  if (o.everyone || cold.length <= k) return { accounts: [...head, ...rotate(cold, seq)], cold: cold.length, coldSkipped: 0 };
  // least recently valued first; never valued here (a restart) counts as oldest; ties keep the rotated order
  const picked = rotate(cold, seq)
    .map((a, i) => ({ a, i, t: o.lastValued.get(a.account.toLowerCase()) ?? -1 }))
    .sort((x, y) => x.t - y.t || x.i - y.i)
    .slice(0, k)
    .map((x) => x.a);
  return { accounts: [...head, ...picked], cold: cold.length, coldSkipped: cold.length - k };
}

/** The per-monitor, in-memory state of the hot/cold schedule. */
export class HotColdState {
  /** The last block the signal events were read through; null after a restart (that tick values everyone). */
  signalCursor: bigint | null = null;
  /** Where `signalCursor` moves once an everyone-tick has finished with every account valued and written. */
  pendingCursor: bigint | null = null;
  /** Named accounts whose valuation has not yet been written past their settle window: id → the event's block. */
  readonly named = new Map<string, bigint>();
  /** The block of the last name spent for an account: a re-read of that event (the overlap) is not taken again. */
  readonly spentAt = new Map<string, bigint>();
  /** The tick each account was last valued at: cold accounts go least recently valued first. */
  readonly lastValued = new Map<string, number>();

  beginTick(): void {
    this.pendingCursor = null;
  }

  /**
   * Reads the signal into `named`. Returns true when this tick must value EVERY account instead — no scanner, a
   * restart, a range over `MAX_SCAN_BLOCKS`, or a failed read (`onFail` is told; an abort is rethrown by `isAbort`).
   * Names for addresses that are not registered accounts are dropped: an account discovered later is valued at once
   * as never-valued, and a contract that can make the signal name arbitrary addresses cannot grow the set.
   */
  async readNames(
    head: bigint,
    known: ReadonlySet<string>,
    scan: ((from: bigint, to: bigint) => Promise<Map<string, bigint>>) | null,
    isAbort: (e: unknown) => boolean,
    onFail: (e: unknown) => void
  ): Promise<boolean> {
    let everyone = false;
    if (scan === null) everyone = true;
    else if (this.signalCursor === null || head - this.signalCursor > MAX_SCAN_BLOCKS) {
      this.pendingCursor = head;
      everyone = true;
    } else {
      const base = this.signalCursor < head ? this.signalCursor : head;
      const from = base >= SCAN_OVERLAP_BLOCKS ? base - SCAN_OVERLAP_BLOCKS + 1n : 0n;
      try {
        const got = await scan(from, head);
        for (const [a, block] of got) {
          const spent = this.spentAt.get(a);
          if (spent !== undefined && block <= spent) continue;
          const cur = this.named.get(a);
          if (cur === undefined || block > cur) this.named.set(a, block);
        }
        if (head > this.signalCursor) this.signalCursor = head;
      } catch (e) {
        if (isAbort(e)) throw e;
        onFail(e);
        this.pendingCursor = head;
        everyone = true;
      }
    }
    for (const a of this.named.keys()) if (!known.has(a)) this.named.delete(a);
    return everyone;
  }

  /**
   * After the tick's bookkeeping. `valued`: accounts whose valuation the tick produced (not READ_FAILED, no error).
   * A name is spent only when the tick's writes landed (`written`, not `aborted`) AND the head is at least
   * `settleBlocks` past the event — a perps IOC lands on HyperCore seconds after the EVM block, so a "no position
   * yet" read inside that window must not send the account to the cold rotation.
   */
  afterTick(o: { valued: readonly string[]; failed: readonly string[]; written: boolean; aborted: boolean; head: bigint; seq: number; settleBlocks: number }): void {
    for (const a of o.valued) this.lastValued.set(a, o.seq);
    if (!o.written || o.aborted) return;
    const settle = BigInt(Math.max(0, Math.floor(o.settleBlocks)));
    for (const a of o.valued) {
      const block = this.named.get(a);
      if (block === undefined || o.head < block + settle) continue;
      this.named.delete(a);
      this.spentAt.set(a, block);
    }
    if (this.pendingCursor !== null) {
      // An everyone-tick that finished and was written moves the cursor, even if some accounts failed: one account that
      // keeps failing must not pin every later tick to valuing everyone (review of Next up 110). The ones that failed
      // may hold a position whose event lay in the range this tick did not scan, so they are held HOT, as if named
      // at this head, until a later tick values and writes them.
      for (const a of o.failed) {
        const cur = this.named.get(a);
        if (cur === undefined || o.head > cur) this.named.set(a, o.head);
      }
      if (this.signalCursor === null || this.pendingCursor > this.signalCursor) this.signalCursor = this.pendingCursor;
    }
  }
}
