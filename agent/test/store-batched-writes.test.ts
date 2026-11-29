/**
 * Next up 33 (RT-20261124-18): the store's two batched writes — a discovery window's accounts with the cursor, and a
 * tick's account bookkeeping — each in ONE whole-store write, and both survive a reopen. Real files in a temp dir.
 */
import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeeperStore, StoreError } from "../src/store/keeperStore.js";
import { ACCOUNT_A, ACCOUNT_B, OWNER_A, OWNER_B } from "./fixtures.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-store-batch-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
const NOW = new Date("2026-11-29T01:00:00Z");
let n = 0;
const fresh = () => join(dir, `b${++n}.json`);

describe("keeper store — batched writes (Next up 33)", () => {
  it("registerAccounts: a window's accounts and the cursor in one write; a re-scanned window skips the known ones", async () => {
    const p = fresh();
    const s = new KeeperStore(p);
    await s.open();
    let writes = 0;
    const orig = s.mutate.bind(s);
    s.mutate = ((fn: never) => ((writes += 1), orig(fn))) as typeof s.mutate;
    const added = await s.registerAccounts(
      [
        { account: ACCOUNT_A, owner: OWNER_A, discoveredAtBlock: 5n },
        { account: ACCOUNT_B, owner: OWNER_B, discoveredAtBlock: 6n },
        { account: ACCOUNT_A, owner: OWNER_A, discoveredAtBlock: 5n }, // the same log twice in one window
      ],
      10n,
      NOW
    );
    assert.equal(writes, 1);
    assert.deepEqual(added, [ACCOUNT_A.toLowerCase(), ACCOUNT_B.toLowerCase()]);
    assert.equal(s.cursor, 10n);
    assert.deepEqual(await s.registerAccounts([{ account: ACCOUNT_A, owner: OWNER_A, discoveredAtBlock: 5n }], 10n, NOW), [], "re-scan: nothing new");
    await assert.rejects(s.registerAccounts([], 9n, NOW), StoreError, "the cursor never moves backwards");
    await s.close();
    const again = new KeeperStore(p);
    await again.open();
    assert.equal(again.listAccounts().length, 2, "persisted");
    await again.close();
  });

  it("updateAccounts: several patches in one write; an unregistered account refuses the whole write", async () => {
    const s = new KeeperStore(fresh());
    await s.open();
    await s.registerAccounts([{ account: ACCOUNT_A, owner: OWNER_A, discoveredAtBlock: 1n }], 1n, NOW);
    await s.updateAccounts([
      { account: ACCOUNT_A, patch: { lastValuation: "NO_DEBT", unknownStreak: 0 } },
      { account: ACCOUNT_A, patch: { unknownStreak: 2 } },
    ]);
    const a = s.listAccounts()[0]!;
    assert.equal(a.lastValuation, "NO_DEBT");
    assert.equal(a.unknownStreak, 2, "applied in order");
    await assert.rejects(s.updateAccounts([{ account: ACCOUNT_A, patch: { unknownStreak: 9 } }, { account: ACCOUNT_B, patch: { unknownStreak: 9 } }]), StoreError);
    assert.equal(s.listAccounts()[0]!.unknownStreak, 2, "nothing of a refused write applied");
    await s.close();
  });
});
