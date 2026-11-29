/**
 * The perps keeper's journal of signed sends (RT-20261128-1, fifth design, approved by the founder 2026-11-29).
 *
 * Every transaction the keeper signs on HyperEVM — a protect, a zero-value self-transfer that fills a hole, a canceller
 * — is written here, raw bytes and fees included, BEFORE it is broadcast. "What is under nonce n?" is then answered by
 * the keeper's own record, never inferred from the node's pending count (which a lagging or lying RPC can answer
 * wrong in either direction, and which four earlier designs failed on):
 *   - a send the node dropped is re-broadcast as ITSELF (identical bytes can only land once — never a second protect);
 *   - a nonce with no entry below the keeper's own sends is a hole nobody owns, so a self-transfer there cannot sit
 *     beside a protect;
 *   - which version under a nonce mined is told by the receipt of one of its journaled hashes.
 * `floor`: every nonce below it is known mined (a receipt was read at or above it — EVM nonces mine in order); entries
 * below it are pruned and holes below it are never filled. `next`: the lowest nonce the keeper has not signed under.
 * Signed bytes are public once broadcast; nothing here is secret.
 */
import type { Address, Hex } from "../types/evm.js";

export interface PerpSendVersion {
  nonce: number;
  hash: Hex;
  raw: Hex;
  /** maxFeePerGas and maxPriorityFeePerGas, decimal strings. */
  maxFee: string;
  tip: string;
  kind: "protect" | "filler" | "canceller";
  /** The dispatch record it was signed for; absent on a hole filler. */
  key?: string;
  account?: Address;
  /** The head block when it was signed (decimal string). */
  atBlock: string;
  /** A protect's intent as persisted for the record when this version was signed (what `confirm` judges against). */
  perp?: { rung: number; topUpE6: string; reduceSz: string; sziBefore: string; spotE6Before: string };
}

export interface PerpSendJournalState {
  next: number;
  floor: number;
  sends: PerpSendVersion[];
}

export interface PerpSendJournal {
  /** null before the keeper has ever signed (the first allocation seeds from the node's latest nonce). */
  state(): PerpSendJournalState | null;
  /**
   * Persist one signed version before it is broadcast; `next` moves past its nonce. Rejecting fails the send closed.
   * `exempt`: the last resort, never refused by the cap.
   */
  add(v: PerpSendVersion, o?: { exempt?: boolean }): Promise<void>;
  /**
   * Every nonce below `floor` is mined. Only ever called with n + 1 where a journaled version under n has a receipt the
   * keeper read (EVM nonces mine in order) — never on a node's word alone (RT-20261128-1 v5.1, review C1).
   */
  raiseFloor(floor: number): Promise<void>;
  /** Move `next` (never the floor) up to `n`: the holes between stay above the floor, so they stay fillable. */
  advanceNext(n: number): Promise<void>;
  /** At startup, before any send: an empty journal starts at `next`, floor 0 (no-op once it has state). */
  seed(next: number): Promise<void>;
}

/** Cap on stored versions: past it the oldest entries above the floor are kept and the record refuses to grow. */
export const MAX_JOURNAL_VERSIONS = 512;

export function applyAdd(s: PerpSendJournalState | null, v: PerpSendVersion, o: { exempt?: boolean } = {}): PerpSendJournalState {
  // unseeded: nothing below the first send is known mined (floor 0); holes are only ever filled from the node's latest up
  const st: PerpSendJournalState = s ? { next: s.next, floor: s.floor, sends: [...s.sends] } : { next: v.nonce, floor: 0, sends: [] };
  // the cap counts only what is unjudged — versions at or above the floor (attacker #1: on the normal path the floor rises
  // with every receipt read, so ordinary use never reaches it); the last resort is never refused by it
  const live = st.sends.filter((x) => x.nonce >= st.floor).length;
  if (!o.exempt && live >= MAX_JOURNAL_VERSIONS) throw new Error(`the perps send journal holds ${live} unjudged versions above nonce ${st.floor} — refusing to sign more until they are judged`);
  if (v.nonce < st.floor) throw new Error(`refusing to journal a send under nonce ${v.nonce}: every nonce below ${st.floor} is mined`);
  // only the newest version under a nonce is ever re-broadcast: the older ones keep their hash and fees (a receipt may
  // name any of them) and drop their bytes
  st.sends = st.sends.map((x) => (x.nonce === v.nonce && x.raw !== "0x" ? { ...x, raw: "0x" as Hex } : x));
  st.sends.push(v);
  if (v.nonce + 1 > st.next) st.next = v.nonce + 1;
  return st;
}

export function applyNext(s: PerpSendJournalState | null, n: number): PerpSendJournalState | null {
  if (!s || n <= s.next) return s;
  return { ...s, next: n, sends: [...s.sends] };
}

/** Versions are kept this many nonces below the floor, so a record judged a few ticks late still finds its own. */
export const JOURNAL_KEEP_BELOW_FLOOR = 64;

export function applyFloor(s: PerpSendJournalState | null, floor: number): PerpSendJournalState | null {
  if (!s || floor <= s.floor) return s;
  return { next: Math.max(s.next, floor), floor, sends: s.sends.filter((x) => x.nonce >= floor - JOURNAL_KEEP_BELOW_FLOOR) };
}

/** In process only — a restart forgets it (the lost-store residual). The default for tests and observe-only wiring. */
export class MemoryPerpSendJournal implements PerpSendJournal {
  private s: PerpSendJournalState | null = null;
  state(): PerpSendJournalState | null {
    return this.s && { next: this.s.next, floor: this.s.floor, sends: [...this.s.sends] };
  }
  async add(v: PerpSendVersion, o?: { exempt?: boolean }): Promise<void> {
    this.s = applyAdd(this.s, v, o);
  }
  async raiseFloor(floor: number): Promise<void> {
    this.s = applyFloor(this.s, floor);
  }
  async advanceNext(n: number): Promise<void> {
    this.s = applyNext(this.s, n);
  }
  async seed(next: number): Promise<void> {
    this.s ??= { next, floor: 0, sends: [] };
  }
}

/** The store-backed journal: the same rules, written through the keeper store's mutate queue. */
export function storePerpSendJournal(store: {
  snapshotPerpSends(): PerpSendJournalState | null;
  mutate<T>(fn: (s: { perpSends?: PerpSendJournalState }) => T): Promise<T>;
}): PerpSendJournal {
  return {
    state: () => store.snapshotPerpSends(),
    add: (v, o) =>
      store.mutate((s) => {
        s.perpSends = applyAdd(s.perpSends ?? null, v, o);
      }),
    raiseFloor: (floor) =>
      store.mutate((s) => {
        const next = applyFloor(s.perpSends ?? null, floor);
        if (next) s.perpSends = next;
      }),
    advanceNext: (n) =>
      store.mutate((s) => {
        const next = applyNext(s.perpSends ?? null, n);
        if (next) s.perpSends = next;
      }),
    seed: (next) =>
      store.mutate((s) => {
        s.perpSends ??= { next, floor: 0, sends: [] };
      }),
  };
}
