/**
 * RT-20261126-34 (second triage bypass, review W9-R1/R2): the stored records whose keeper sends may still be held under
 * a nonce, for `KeeperDispatcher.heldSends` — every record that persisted a send (any status but CONFIRMED), each with
 * the write that records a re-priced version ON IT before that version is broadcast (129002f's rule).
 *
 * The write MERGES (review W9-R2): it reads the record's versions inside the store's own mutation and appends the new
 * ones, so two re-prices of one nonce can never leave the record without a version the node may hold — an overwrite
 * with [V0, V2] lost V1, the one that mined.
 */
import type { PersistSentVersions } from "./types.js";
import type { DispatchRecord, KeeperStore, SentVersionRecord } from "../store/keeperStore.js";

export function mergeVersions(before: readonly SentVersionRecord[], after: readonly SentVersionRecord[]): SentVersionRecord[] {
  const out: SentVersionRecord[] = [];
  const seen = new Set<string>();
  for (const v of [...before, ...after]) {
    const h = v.hash.toLowerCase();
    if (seen.has(h)) continue;
    seen.add(h);
    out.push(v);
  }
  return out;
}

export function heldSendsFromStore(store: KeeperStore, now: () => Date = () => new Date()): () => { record: DispatchRecord; persist: PersistSentVersions }[] {
  return () =>
    store
      .listDispatches()
      .filter((d) => d.sentNonce !== undefined && d.status !== "CONFIRMED")
      .map((d) => ({
        record: d,
        persist: async (info) => {
          await store.mutate((s) => {
            const x = s.dispatches.find((r) => r.key === d.key);
            if (!x) throw new Error(`dispatch ${d.key} vanished`);
            const before = x.sentNonce === info.nonce ? (x.sentVersions ?? []) : [];
            x.sentNonce = info.nonce;
            x.sentTxHash = info.txHash;
            x.sentVersions = mergeVersions(before, info.versions);
            x.updatedAt = now().toISOString();
          });
        },
      }));
}
