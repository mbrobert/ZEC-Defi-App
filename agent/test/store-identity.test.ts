/**
 * BACKLOG K-5 (2026-11-23): a keeper store says what it belongs to — the keeper, the chain, the factory /
 * program / venue its records depend on, and the first block discovery scans — and a keeper pointed at a store
 * that belongs to something else is refused, by the field that differs, instead of silently mixing records
 * (or, for an earlier discovery start, silently skipping the blocks the persisted cursor is already past).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeeperStore, StoreError, StoreIdentityError, type StoreIdentity } from "../src/store/keeperStore.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-store-identity-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const fresh = () => join(dir, `i${++n}.json`);

const PERPS: StoreIdentity = { keeper: "perps", chain: "998", anchors: { factory: "0x5e000000000000000000000000000000000000fa", venue: "0x5e00000000000000000000000000000000000001" }, discoveryFromBlock: "1000" };

async function opened(path: string): Promise<KeeperStore> {
  const s = new KeeperStore(path);
  await s.open();
  return s;
}

const refused = (field: string) => (e: unknown) => e instanceof StoreIdentityError && e.field === field;

describe("KeeperStore.bindIdentity", () => {
  it("a new store records the identity, and it survives a reopen", async () => {
    const p = fresh();
    const s = await opened(p);
    assert.deepEqual(await s.bindIdentity(PERPS), { adopted: true });
    await s.close();
    const t = await opened(p);
    assert.deepEqual(t.identity, PERPS);
    assert.deepEqual(await t.bindIdentity(PERPS), { adopted: false }, "the same keeper: nothing to write");
    await t.close();
  });

  it("another keeper, another chain, another factory or venue: refused by the field that differs", async () => {
    const s = await opened(fresh());
    await s.bindIdentity(PERPS);
    await assert.rejects(s.bindIdentity({ ...PERPS, keeper: "base" }), refused("keeper"));
    await assert.rejects(s.bindIdentity({ ...PERPS, chain: "999" }), refused("chain"));
    await assert.rejects(s.bindIdentity({ ...PERPS, anchors: { ...PERPS.anchors, factory: "0x" + "ab".repeat(20) } }), refused("factory"));
    await assert.rejects(s.bindIdentity({ ...PERPS, anchors: { ...PERPS.anchors, venue: "0x" + "cd".repeat(20) } }), refused("venue"));
    assert.deepEqual(s.identity, PERPS, "a refusal writes nothing");
    await s.close();
  });

  it("before anything is scanned, the recorded start follows the configuration either way; once scanned, an earlier start is refused and a later one changes nothing", async () => {
    const s = await opened(fresh());
    await s.bindIdentity(PERPS); // 1000
    await s.bindIdentity({ ...PERPS, discoveryFromBlock: "5000" }); // no cursor: discovery would start at 5000
    assert.equal(s.identity!.discoveryFromBlock, "5000", "the record follows what discovery will actually do");
    await s.bindIdentity({ ...PERPS, discoveryFromBlock: "900" }); // still nothing scanned: an earlier start is a correction
    assert.equal(s.identity!.discoveryFromBlock, "900");
    await s.setCursor(6000n); // scanned 900..6000
    await assert.rejects(s.bindIdentity({ ...PERPS, discoveryFromBlock: "800" }), (e: unknown) => refused("discoveryFromBlock")(e) && /up to 6000.*would never scan the blocks between/.test((e as Error).message));
    assert.deepEqual(await s.bindIdentity({ ...PERPS, discoveryFromBlock: "7000" }), { adopted: false });
    assert.equal(s.identity!.discoveryFromBlock, "900", "the cursor is past a later start: nothing changes");
    await s.close();
  });

  it("RI-keepers-1: a run refused before it scanned, a later start, then the first start again — the skipped range is refused, not accepted", async () => {
    const s = await opened(fresh());
    await s.bindIdentity(PERPS); // run 1 binds 1000, then fails before scanning
    await s.bindIdentity({ ...PERPS, discoveryFromBlock: "5000" }); // run 2 scans from 5000
    await s.setCursor(6000n);
    await assert.rejects(s.bindIdentity(PERPS), refused("discoveryFromBlock"), "run 3 asking for 1000 would skip 1000..4999");
    await s.close();
  });

  it("an anchor or a discovery start the store does not record yet is added, never compared", async () => {
    const s = await opened(fresh());
    await s.bindIdentity({ keeper: "perps", chain: "998", anchors: { factory: PERPS.anchors.factory! } });
    await s.bindIdentity(PERPS);
    assert.deepEqual(s.identity, PERPS);
    await s.close();
  });

  it("a store written before K-5 (no identity) adopts the keeper's on its next open", async () => {
    const p = fresh();
    const s = await opened(p);
    await s.setCursor(1234n); // an old store with history in it
    await s.close();
    assert.equal(JSON.parse(await readFile(p, "utf8")).identity, undefined);
    const t = await opened(p);
    assert.deepEqual(await t.bindIdentity(PERPS), { adopted: true });
    assert.equal(t.cursor, 1234n, "its history is kept");
    await t.close();
  });

  it("a malformed identity on disk fails the open, like any malformed record", async () => {
    const p = fresh();
    const s = await opened(p);
    await s.close();
    const doc = JSON.parse(await readFile(p, "utf8"));
    doc.identity = { keeper: "perps", chain: 998, anchors: {} };
    await writeFile(p, JSON.stringify(doc));
    // either refused, or recovered from the backup — never opened on the malformed identity
    let t: KeeperStore | null = null;
    try {
      t = await opened(p);
    } catch (e) {
      assert.ok(e instanceof StoreError, String(e));
    }
    if (t) {
      assert.equal(t.recoveredFromBackup, true);
      assert.equal(t.identity, null);
      await t.close();
    }
  });
});
