import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rename as fsRename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeeperStore, StoreWriteError, isFatalStoreError, type KeeperStoreOptions } from "../src/store/keeperStore.js";
import { ACCOUNT_A, ACCOUNT_B, OWNER_A, OWNER_B } from "./fixtures.js";

/**
 * Next up (found beside RT-20261126-32): `persist()` wraps every failure up to the fsync in a StoreWriteError, but
 * the rename that publishes the new store and the read-back that verifies it threw RAW Node errors (EACCES, EIO,
 * EXDEV…). `isFatalStoreError` knows only the store's own classes, so a keeper that could no longer record what it
 * did saw an ordinary error, logged it, and kept acting — the one thing the fatal path exists to stop ("a keeper
 * that cannot record what it did must not act"). A failed rename also left its temp file behind.
 */
const NOW = new Date("2026-11-27T12:00:00Z");

function errno(code: string, syscall: string): NodeJS.ErrnoException {
  const e = new Error(`${code}: simulated ${syscall} failure`) as NodeJS.ErrnoException;
  e.code = code;
  e.syscall = syscall;
  return e;
}

async function rig(fsOps: KeeperStoreOptions["fsOps"]) {
  const dir = await mkdtemp(join(tmpdir(), "store-rawfs-"));
  const path = join(dir, "keeper.json");
  const s = new KeeperStore(path, { fsOps });
  await s.open();
  return { dir, path, s };
}

describe("raw filesystem errors after the fsync poison the store (Next up, beside RT-20261126-32)", () => {
  it("a rename that fails (EACCES) is a fatal StoreWriteError; the store on disk, the state in memory and the directory are as before", async () => {
    let failRename = false;
    const { dir, path, s } = await rig({
      rename: async (from, to) => {
        if (failRename) throw errno("EACCES", "rename");
        return fsRename(from, to);
      },
    });
    try {
      await s.registerAccount({ account: ACCOUNT_A, owner: OWNER_A, discoveredAtBlock: 1n }, NOW);
      const good = await readFile(path, "utf8");

      failRename = true;
      const err = await s.registerAccount({ account: ACCOUNT_B, owner: OWNER_B, discoveredAtBlock: 2n }, NOW).then(
        () => assert.fail("the write must not report success"),
        (e: unknown) => e
      );
      assert.ok(err instanceof StoreWriteError, `got ${String(err)}`);
      assert.match(String((err as Error).message), /EACCES/, "the cause is carried, not swallowed");
      assert.ok(isFatalStoreError(err), "a keeper's fatal check must see it");
      assert.ok(isFatalStoreError(s.fatal), "the store poisons itself");

      // Every later write repeats the poison rather than trying again on a store it cannot publish.
      failRename = false;
      await assert.rejects(s.registerAccount({ account: ACCOUNT_B, owner: OWNER_B, discoveredAtBlock: 2n }, NOW), StoreWriteError);

      assert.equal(await readFile(path, "utf8"), good, "the good store is untouched");
      assert.equal(s.listAccounts().length, 1, "no phantom account in memory");
      const leftovers = (await readdir(dir)).filter((f) => f.includes(".tmp."));
      assert.deepEqual(leftovers, [], "the failed rename's temp file is removed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a read-back after the rename that fails (EIO) is a fatal StoreWriteError", async () => {
    let failRead = false;
    const { dir, s } = await rig({
      readFile: async (p) => {
        if (failRead) throw errno("EIO", "read");
        return readFile(p, "utf8");
      },
    });
    try {
      await s.registerAccount({ account: ACCOUNT_A, owner: OWNER_A, discoveredAtBlock: 1n }, NOW);
      failRead = true;
      const err = await s.registerAccount({ account: ACCOUNT_B, owner: OWNER_B, discoveredAtBlock: 2n }, NOW).then(
        () => assert.fail("the write must not report success"),
        (e: unknown) => e
      );
      assert.ok(err instanceof StoreWriteError, `got ${String(err)}`);
      assert.match(String((err as Error).message), /EIO/);
      assert.ok(isFatalStoreError(s.fatal));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("control: with the real filesystem nothing changes — writes land and the store is not poisoned", async () => {
    const { dir, path, s } = await rig(undefined);
    try {
      await s.registerAccount({ account: ACCOUNT_A, owner: OWNER_A, discoveredAtBlock: 1n }, NOW);
      await s.registerAccount({ account: ACCOUNT_B, owner: OWNER_B, discoveredAtBlock: 2n }, NOW);
      assert.equal(s.fatal, null);
      assert.equal(JSON.parse(await readFile(path, "utf8")).accounts.length, 2);
    } finally {
      await s.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
