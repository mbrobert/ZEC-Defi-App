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

/**
 * Accounts named per topic-filtered read of a block refused alone (RT-20261129-11 review). A keeper policy number, not a
 * chain fact: it keeps one `eth_getLogs` topic list short.
 */
export const LP_MINT_ACCOUNT_GROUP = 64;

/**
 * Filtered reads a refused block may spend beyond one per group (the splits that isolate an account flooding it with
 * its own mints, and their one retry each) in each of its two passes (see `readFiltered`) before the pass stops for
 * this tick. A keeper policy number.
 */
export const LP_MINT_SPLIT_READS = 64;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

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

  private flooded: { block: bigint; account: Address }[] = [];

  /**
   * In memory only (RT-20261129-11, triage bypass 2): the accounts proved to flood a block with their OWN mints (refused
   * read alone, twice, in a block where another account's filtered read answered). From then on they are read in a
   * second pass of their own, after every other account, so no number of them costs another account its read. A
   * restart forgets them and finds them again.
   */
  private setAside = new Set<string>();

  /**
   * In memory only (RT-20261129-11, review W5-R1 of the triage bypass-2 fix): per block refused even alone and not yet
   * read for every account, the accounts read there already (their logs are in the record), the accounts refused there
   * alone, and whether any account's filtered read there answered. Each attempt reads only accounts not read before,
   * so every tick makes progress on the block; a restart forgets it and reads the block again from the cursor.
   */
  private progress = new Map<bigint, { done: Set<string>; refused: Set<string>; answered: boolean }>();

  /**
   * RT-20261129-11 review: the accounts the last scan left out of a block because their OWN mints there are more than
   * the provider returns even read alone, or because they were set aside and their own pass ran out of reads there
   * (see `readFiltered`). Reset at each scan; each is also handed to `onWindow` with its block.
   */
  selfFlooded(): readonly { block: bigint; account: Address }[] {
    return [...this.flooded];
  }

  /**
   * RT-20261126-20 (review W8-R2): whether the record can vouch for what it holds — false before this process's first
   * scan finishes and after any scan that threw (a read refused for its deadline, a block held or passed over, an
   * aborted tick); true after one that returned. In memory, as `passed` is.
   *
   * RT-20261129-11, triage bypass 4 (the record was held behind discovery's cursor and kept vouching from its last whole
   * read): it also vouches only while what it covers (`noteCoverage`: the last block read for every registered account)
   * reaches the head of the CURRENT tick (`noteHead`) — the head a dispatch in this tick plans against (triage bypass 6:
   * against the previous tick's head, an open minted between the last read and this tick's dispatch was a vouched
   * stranger's for one dispatch). A record behind that head, for any reason — the blocks since the last read, a scan
   * stopped by its per-tick budget, a read that threw, a tick that never reached it — does not vouch until it catches
   * up, and the monitor warns when it lags. A dispatch reads the account's own mints since the record's cursor itself
   * (`KeeperDispatcher.ownMintsSince`) and then needs only `wholeToCoverage`.
   */
  vouching(): boolean {
    if (!this.lastScanWhole || this.covered === null) return false;
    return this.lastHead === null || this.covered >= this.lastHead;
  }
  private lastScanWhole = false;

  /**
   * Triage bypass 6: the record's last reads held nothing back (no read refused or thrown, no block passed over), though
   * what they cover may stop short of this tick's head — so a dispatch that reads the account's own mints from the
   * record's cursor to its head itself may vouch for it (`KeeperDispatcher.ownMintsSince`).
   */
  wholeToCoverage(): boolean {
    return this.lastScanWhole && this.covered !== null;
  }
  /**
   * The last block the record has read for every registered account (in memory; see `vouching`). Null from the start
   * of each read (`scan`, `scanRegistered`) until the monitor notes it: a read that throws leaves it null.
   */
  private covered: bigint | null = null;
  /** The head of the current tick (`noteHead`). */
  private lastHead: bigint | null = null;

  /** The monitor's head at the start of each tick: `vouching` compares coverage with it. */
  noteHead(head: bigint): void {
    if (this.lastHead === null || head > this.lastHead) this.lastHead = head;
  }

  /** What the record covers after this tick's reads: the last block read for every registered account. */
  noteCoverage(through: bigint | null): void {
    this.covered = through;
  }

  /** True when the coverage last noted lags `head` (the monitor's warn). */
  lagging(head: bigint): boolean {
    return this.covered === null || this.covered < head;
  }

  /**
   * RT-20261129-11, triage bypass 4: past discovery's cursor, the record reads `LpMinted` filtered to the accounts
   * ALREADY registered, so a held discovery cursor no longer freezes their record (review F1's concern — an account's
   * mints read before it is registered are dropped — does not apply to them, and the registered set only grows).
   *
   * RT-20261129-11, triage bypass 5 (one shared mark, reset whenever an account was added: one new account per tick
   * restarted the read for everyone, and it never reached a later mint): the mark is PER ACCOUNT — the last block past
   * discovery's cursor read for that account. A new account starts at discovery's cursor; the others resume where they
   * were. In memory: a restart starts every account over at discovery's cursor.
   */
  private aheadOf = new Map<string, bigint>();

  /** The blocks currently passed over (in memory, oldest first). */
  passedOver(): readonly bigint[] {
    return [...this.passed];
  }

  /** The accounts currently set aside (in memory, lower-cased; see `setAside`). */
  setAsideAccounts(): readonly Address[] {
    return [...this.setAside] as Address[];
  }

  constructor(
    private readonly client: PublicClient,
    readonly venue: Address,
    private readonly opts: {
      chunkBlocks: number;
      deadlineMs: number;
      /**
       * RT-20261129-11 review: the accounts whose mints the record keeps (the store's registered accounts). `LpMinted`'s
       * account topic is indexed and is the venue's `msg.sender`, so a block refused even alone is read again filtered
       * to these accounts: a stranger's flood is excluded and the block reads. Absent: no filtered read (the pass-over
       * alone bounds the record).
       */
      accounts?: () => readonly Address[];
    }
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
   * that cannot be read. Such a block is read once more filtered to the record's own accounts (`opts.accounts`, the
   * review's fix: a stranger's flood is excluded by the topic filter, so it reads; registered accounts flooding it with
   * their own mints are set aside and read last, triage bypass 2 — see `readFiltered`); only when that read is refused
   * too (a node that is down), or runs out of reads before every account not set aside is read, is the block passed
   * over: the record reads on past it (a later unstaked own position is
   * still recorded — a held cursor would starve every one), its cursor holds before it, the block is read again every
   * tick, and the scan throws `LpMintPassedOverError` every tick until it reads. At most one block is newly passed over
   * per tick and `LP_MINT_MAX_PASSED` in all; a refusal after that ends the scan, so a node that is simply down costs
   * two leftmost split paths, never 2^k reads. Refused reads never bump the watchdog, so their time since the last read
   * that succeeded is held to one read deadline in all (`LpMintRefusedError`), as discovery's are.
   */
  async scan(
    from: bigint,
    to: bigint,
    /** `leftOut`: accounts whose mints in a block of this window are NOT in `found` (their record there is incomplete). */
    onWindow: (found: LpMint[], lastBlock: bigint, leftOut: readonly { block: bigint; account: Address }[]) => Promise<void>,
    signal?: AbortSignal,
    /** Wall-clock time (ms) after which no new window is started; the rest is read next time from the cursor. */
    stopAtMs = Number.POSITIVE_INFINITY,
    /**
     * RT-20261129-11 (triage bypass 3): called after every filtered read that answers inside a block's sweep, so a long
     * sweep that is making progress is not taken for a stalled tick (the monitor passes its watchdog's bump).
     */
    onProgress?: () => void
  ): Promise<{ found: number; through: bigint }> {
    this.lastScanWhole = false;
    this.covered = null;
    if (this.passed[0] !== from) {
      this.passed = [];
      this.aheadThrough = from - 1n;
    }
    for (const b of [...this.progress.keys()]) if (b < from) this.progress.delete(b);
    let found = 0;
    let through = from - 1n;
    let refusedMs = 0;
    let lastCause: unknown = null;
    let newlyPassed = 0;
    const selfFlooded: { block: bigint; account: Address }[] = [];
    this.flooded = selfFlooded;

    const read = async (start: bigint, end: bigint, accounts?: readonly Address[]) => {
      if (refusedMs >= this.opts.deadlineMs) throw new LpMintRefusedError(start, end, lastCause);
      const t0 = Date.now();
      try {
        const logs = await withDeadline(`eth_getLogs LpMinted(${start}-${end}${accounts ? `, ${accounts.length} account(s)` : ""})`, this.opts.deadlineMs - refusedMs, signal, () =>
          this.client.getLogs({
            address: this.venue,
            event: lpMintedEvent,
            ...(accounts ? { args: { account: [...accounts] } } : {}),
            fromBlock: start,
            toBlock: end,
            strict: true,
          })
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
    /**
     * RT-20261129-11 review: a block the provider refuses even alone, read again filtered to the record's accounts, in
     * groups of `LP_MINT_ACCOUNT_GROUP`. Only an account can emit `LpMinted` under its own topic, so a stranger's flood
     * cannot refuse these reads; a refused group is split down to one account. An account refused alone — twice, so one
     * transient error never drops it — is flooding the block with its OWN mints. First, one read filtered to the zero
     * address (no account's topic) asks whether the node answers at all: a node that is down is never split, and the
     * block is passed over as before.
     *
     * RT-20261129-11, triage bypass 2 (registered attacker accounts, each flooding the block with its own mints, ran a
     * shared budget out and the WHOLE block was passed over, nine times), and its review W5-R1 (accounts each under the
     * cap, refused only together, answer alone — nobody is set aside, and a pass that starts over every tick never
     * ends): the reads go in two passes with a budget each (`LP_MINT_SPLIT_READS` beyond one per group, and the read
     * deadline), and the block's progress is kept across ticks (`progress`).
     *  1. Every account not set aside and not read in this block yet. The logs of every group that answers are handed
     *     to the record at once (`partial`), and those accounts are never read in this block again, so each attempt
     *     reads new accounts and the block is read through in finitely many ticks, however many accounts flood it. An
     *     account refused alone is set aside for good (in memory) once another account's read in this block has
     *     answered — so a node refusing every filtered read sets nobody aside — and its mints here are left out. When
     *     this pass runs out of reads the block is NOT read past: it is held (passed over, read again next tick), and no
     *     account of it is left out — the cursor stays before it until every account is read.
     *  2. The accounts set aside, read the same way with their own budget. One refused alone, or not reached when this
     *     pass runs out, is left out of this block — only an account proved to flood its own mints is ever left out.
     * Left-out accounts are returned with the logs (and handed to `onWindow`, which records them as incomplete: their
     * own positions there are not known, never "none"). `complete` false: the block is held, `partial` read so far this
     * attempt, by the accounts in `readNow`. Null when the node does not answer.
     *
     * RT-20261129-11, triage bypass 3 (a tick aborted mid-sweep dropped the logs read so far while the accounts stayed
     * marked read, so the block later completed without them): an account is marked read in `progress` only by the
     * caller, AFTER its logs are handed to `onWindow` and persisted (`commitRead`). An abort, or a failed write, leaves
     * it unmarked, and it is read again.
     */
    type Logs = { args?: Record<string, unknown> }[];
    const readFiltered = async (
      block: bigint
    ): Promise<{ complete: true; logs: Logs; leftOut: Address[] } | { complete: false; partial: Logs; readNow: Address[] } | null> => {
      const getter = this.opts.accounts;
      if (!getter) return null;
      const seen = new Set<string>();
      const accounts: Address[] = [];
      for (const a of getter()) {
        const k = a.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        accounts.push(k as Address);
      }
      if (accounts.length === 0) {
        this.progress.delete(block);
        return { complete: true, logs: [], leftOut: [] };
      }
      if (refusedMs >= this.opts.deadlineMs || (await read(block, block, [ZERO_ADDRESS])) === null) return null;
      let st = this.progress.get(block);
      if (!st) this.progress.set(block, (st = { done: new Set(), refused: new Set(), answered: false }));
      const state = st;
      /** Accounts whose logs this attempt read: marked in `state.done` only once delivered (see `commitRead`). */
      const readNow: Address[] = [];
      /** One pass over `list`: its logs, the accounts refused alone (twice), and the accounts not reached. */
      const sweep = async (list: readonly Address[], stopAtUnread: boolean) => {
        let budget = Math.ceil(list.length / LP_MINT_ACCOUNT_GROUP) + LP_MINT_SPLIT_READS;
        const logs: Logs = [];
        const refused: Address[] = [];
        const unread: Address[] = [];
        const spent = () => refusedMs >= this.opts.deadlineMs || budget <= 0;
        const attempt = async (group: readonly Address[]) => {
          if (spent()) return null;
          budget -= 1;
          return await read(block, block, group);
        };
        const readGroup = async (group: readonly Address[]): Promise<void> => {
          if (stopAtUnread && unread.length > 0) return;
          if (spent()) {
            unread.push(...group);
            return;
          }
          const got = (await attempt(group)) ?? (group.length === 1 ? await attempt(group) : null);
          if (got !== null) {
            logs.push(...got);
            state.answered = true;
            readNow.push(...group);
            onProgress?.();
            return;
          }
          if (spent()) {
            unread.push(...group);
            return;
          }
          if (group.length === 1) {
            refused.push(group[0]!);
            return;
          }
          const mid = Math.ceil(group.length / 2);
          await readGroup(group.slice(0, mid));
          await readGroup(group.slice(mid));
        };
        for (let i = 0; i < list.length; i += LP_MINT_ACCOUNT_GROUP) await readGroup(list.slice(i, i + LP_MINT_ACCOUNT_GROUP));
        return { logs, refused, unread };
      };
      const first = await sweep(
        accounts.filter((a) => !this.setAside.has(a) && !state.done.has(a) && !state.refused.has(a)),
        true
      );
      for (const a of first.refused) state.refused.add(a);
      // Proved only beside an account that answered: a node refusing every filtered read sets nobody aside.
      if (state.answered) for (const a of state.refused) this.setAside.add(a);
      if (first.unread.length > 0) return { complete: false, partial: first.logs, readNow };
      if (state.refused.size > 0 && !state.answered) {
        // Nobody answered: nothing is proved; the refused accounts are read again next time.
        state.refused.clear();
        return { complete: false, partial: first.logs, readNow };
      }
      const second = await sweep(
        accounts.filter((a) => this.setAside.has(a) && !state.done.has(a) && !state.refused.has(a)),
        false
      );
      const leftOut = [...accounts.filter((a) => state.refused.has(a)), ...second.refused, ...second.unread];
      this.progress.delete(block);
      return { complete: true, logs: [...first.logs, ...second.logs], leftOut };
    };
    /** After a held block's partial logs are persisted: its accounts read this attempt are never read there again. */
    const commitRead = (block: bigint, readNow: readonly Address[]) => {
      const st = this.progress.get(block);
      if (st) for (const a of readNow) st.done.add(a);
    };
    /** Hand a read range's mints to `onWindow`; `readTo` is the last block now read in order (the cursor's, if none is passed over). */
    const deliver = async (logs: { args?: Record<string, unknown> }[], readTo: bigint, leftOut: readonly { block: bigint; account: Address }[] = []) => {
      const window: LpMint[] = [];
      for (const log of logs) {
        const account = log.args?.account;
        const id = log.args?.positionId;
        // Decoded against the event's own topics (strict): an account or an id that is not there is not a mint.
        if (typeof account !== "string" || typeof id !== "bigint") continue;
        window.push({ account: account.toLowerCase() as Address, id });
      }
      const at = this.passed.length > 0 ? this.passed[0]! - 1n : readTo;
      await onWindow(window, at, leftOut);
      // Only after the window is persisted: a failed write must not leave memory ahead of the record.
      if (readTo > this.aheadThrough) this.aheadThrough = readTo;
      found += window.length;
      through = at;
      selfFlooded.push(...leftOut);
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
      if (end === start && newlyPassed === 0) {
        const filtered = await readFiltered(start);
        if (filtered?.complete) {
          await deliver(
            filtered.logs,
            end,
            filtered.leftOut.map((account) => ({ block: start, account }))
          );
          return;
        }
        // Held: what was read of it is recorded now; the cursor stays before it.
        if (filtered) {
          if (filtered.partial.length > 0) await deliver(filtered.partial, start - 1n);
          commitRead(start, filtered.readNow);
        }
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
      const whole = await read(block, block);
      if (whole !== null) this.progress.delete(block);
      const got = whole !== null ? { complete: true as const, logs: whole, leftOut: [] as Address[] } : await readFiltered(block);
      if (got === null) continue;
      if (!got.complete) {
        if (got.partial.length > 0) await deliver(got.partial, this.aheadThrough);
        commitRead(block, got.readNow);
        continue;
      }
      this.passed = this.passed.filter((b) => b !== block);
      await deliver(
        got.logs,
        this.aheadThrough,
        got.leftOut.map((account) => ({ block, account }))
      );
    }
    if (this.passed.length > 0) throw new LpMintPassedOverError(this.passed, lastCause);
    this.lastScanWhole = true;
    this.covered = through;
    return { found, through };
  }

  /**
   * RT-20261129-11, triage bypass 4: read [from, to] — the blocks past discovery's cursor — filtered to `accounts` (the
   * registered ones), in groups of `LP_MINT_ACCOUNT_GROUP`, each account resuming where its own read stopped
   * (`aheadOf`), so a new account never restarts the others' reads (triage bypass 5). Accounts read to the same block
   * are read together (a cohort); the cohort furthest BEHIND is read first, and its first window is read even past the
   * budget (triage bypass 6: a large cohort read first took the whole budget every tick and starved one behind it), so
   * every tick moves the lowest mark and coverage rises every tick. No new window is started past `stopAtMs` after
   * that first one. `onMints` is awaited per
   * group read with its mints (record them; the record's own cursor does not move: an account registered later has not
   * been read here). Returns the last block read for EVERY account (`to` when there are none).
   *
   * Only an account can emit `LpMinted` under its own topic, so a stranger's flood cannot refuse these reads. A refused
   * read is split — the blocks in halves down to one, then the group in halves down to one account — and an account
   * refused alone at one block, twice, while a read filtered to no account's topic (the zero address) answers at that
   * block, is flooding it with its OWN mints: it is handed to `onMints` as left out from that block (its record is then
   * incomplete, never "none"). When the node does not answer the zero-address read, or refused reads have taken one
   * read deadline since the last that answered, the read stops (`LpMintRefusedError`) and goes on next tick from where
   * it stopped.
   */
  async scanRegistered(
    from: bigint,
    to: bigint,
    accounts: readonly Address[],
    onMints: (found: LpMint[], leftOut: readonly { block: bigint; account: Address }[]) => Promise<void>,
    signal?: AbortSignal,
    stopAtMs = Number.POSITIVE_INFINITY,
    onProgress?: () => void
  ): Promise<{ found: number; through: bigint }> {
    this.covered = null;
    const set = new Set<string>();
    const list: Address[] = [];
    for (const a of accounts) {
      const k = a.toLowerCase();
      if (set.has(k)) continue;
      set.add(k);
      list.push(k as Address);
    }
    // Each account's mark: where its read stopped, never before discovery's cursor; a new account starts there.
    const marks = new Map<string, bigint>();
    for (const a of list) {
      const t = this.aheadOf.get(a);
      marks.set(a, t !== undefined && t >= from - 1n ? t : from - 1n);
    }
    this.aheadOf = marks;
    let found = 0;
    let refusedMs = 0;
    let lastCause: unknown = null;
    const read = async (start: bigint, end: bigint, group: readonly Address[]) => {
      if (refusedMs >= this.opts.deadlineMs) throw new LpMintRefusedError(start, end, lastCause);
      const t0 = Date.now();
      try {
        const logs = await withDeadline(`eth_getLogs LpMinted(${start}-${end}, ${group.length} account(s))`, this.opts.deadlineMs - refusedMs, signal, () =>
          this.client.getLogs({ address: this.venue, event: lpMintedEvent, args: { account: [...group] }, fromBlock: start, toBlock: end, strict: true })
        );
        refusedMs = 0;
        return logs as { args?: Record<string, unknown> }[];
      } catch (e) {
        if (signal?.aborted || e instanceof AbortedError) throw e;
        refusedMs += Date.now() - t0;
        lastCause = e;
        return null;
      }
    };
    const readGroup = async (start: bigint, end: bigint, group: readonly Address[]): Promise<void> => {
      const logs = await read(start, end, group);
      if (logs !== null) {
        const mints: LpMint[] = [];
        for (const log of logs) {
          const account = log.args?.account;
          const id = log.args?.positionId;
          if (typeof account !== "string" || typeof id !== "bigint") continue;
          mints.push({ account: account.toLowerCase() as Address, id });
        }
        await onMints(mints, []);
        found += mints.length;
        onProgress?.();
        return;
      }
      if (end > start) {
        const mid = start + (end - start) / 2n;
        await readGroup(start, mid, group);
        await readGroup(mid + 1n, end, group);
        return;
      }
      if (group.length > 1) {
        const mid = Math.ceil(group.length / 2);
        await readGroup(start, end, group.slice(0, mid));
        await readGroup(start, end, group.slice(mid));
        return;
      }
      // One account, one block: once more, then ask whether the node answers filtered reads at this block at all.
      const again = await read(start, end, group);
      if (again !== null) {
        await onMints(
          again.flatMap((log) => {
            const account = log.args?.account;
            const id = log.args?.positionId;
            return typeof account === "string" && typeof id === "bigint" ? [{ account: account.toLowerCase() as Address, id }] : [];
          }),
          []
        );
        onProgress?.();
        return;
      }
      if ((await read(start, end, [ZERO_ADDRESS])) === null) throw new LpMintRefusedError(start, end, lastCause);
      await onMints([], [{ block: start, account: group[0]! }]);
    };
    const step = BigInt(this.opts.chunkBlocks);
    // Cohorts: the accounts whose reads stopped at the same block.
    const cohorts = new Map<bigint, Address[]>();
    for (const a of list) {
      const t = marks.get(a)!;
      const c = cohorts.get(t);
      if (c) c.push(a);
      else cohorts.set(t, [a]);
    }
    // Triage bypass 6: the cohort furthest BEHIND first, and its first window even past the budget, so every tick moves
    // the lowest mark — no cohort, however large, can take the whole budget and hold another back.
    const order = [...cohorts.keys()].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    let windows = 0;
    outer: for (const mark of order) {
      const cohort = cohorts.get(mark)!;
      for (let start = mark + 1n; start <= to; start += step) {
        if (signal?.aborted || (windows > 0 && Date.now() >= stopAtMs)) break outer;
        windows += 1;
        const end = start + step - 1n < to ? start + step - 1n : to;
        for (let i = 0; i < cohort.length; i += LP_MINT_ACCOUNT_GROUP) await readGroup(start, end, cohort.slice(i, i + LP_MINT_ACCOUNT_GROUP));
        for (const a of cohort) this.aheadOf.set(a, end);
      }
    }
    let through = to;
    for (const t of this.aheadOf.values()) if (t < through) through = t;
    return { found, through };
  }
}
