/**
 * Next up 110: the hot/cold schedule's shared state (`monitors/hotCold.ts`), which the Base and perps monitors both
 * keep. Pure; no chain.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HotColdState, MAX_SCAN_BLOCKS, SCAN_OVERLAP_BLOCKS } from "../src/monitors/hotCold.js";

const never = () => false;
const quiet = () => {};
const scanOf = (m: Record<string, bigint>) => async () => new Map(Object.entries(m));

describe("HotColdState", () => {
  it("a restart values everyone; the cursor moves once that tick is written, and an account that failed in it is held hot", async () => {
    const h = new HotColdState();
    h.beginTick();
    assert.equal(await h.readNames(1_000n, new Set(["0xa", "0xb"]), scanOf({}), never, quiet), true);
    h.afterTick({ valued: ["0xa"], failed: ["0xb"], written: false, aborted: false, head: 1_000n, seq: 1, settleBlocks: 0 });
    assert.equal(h.signalCursor, null, "not written: the cursor stays");
    h.beginTick();
    assert.equal(await h.readNames(1_001n, new Set(["0xa", "0xb"]), scanOf({}), never, quiet), true);
    h.afterTick({ valued: ["0xa"], failed: ["0xb"], written: true, aborted: false, head: 1_001n, seq: 2, settleBlocks: 0 });
    assert.equal(h.signalCursor, 1_001n, "one failing account does not pin everyone-mode");
    assert.equal(h.named.get("0xb"), 1_001n, "the account that failed is held hot");
    h.beginTick();
    assert.equal(await h.readNames(1_002n, new Set(["0xa", "0xb"]), scanOf({}), never, quiet), false, "scanning again");
  });

  it("the scan re-reads the overlap; an over-long range or a failed read values everyone", async () => {
    const h = new HotColdState();
    h.signalCursor = 5_000n;
    let asked: [bigint, bigint] | null = null;
    await h.readNames(5_010n, new Set(), async (f, t) => ((asked = [f, t]), new Map()), never, quiet);
    assert.deepEqual(asked, [5_000n - SCAN_OVERLAP_BLOCKS + 1n, 5_010n]);
    assert.equal(h.signalCursor, 5_010n);
    assert.equal(await h.readNames(5_010n + MAX_SCAN_BLOCKS + 1n, new Set(), scanOf({}), never, quiet), true);
    let told = 0;
    assert.equal(await h.readNames(5_020n, new Set(), async () => { throw new Error("refused"); }, never, () => told++), true);
    assert.equal(told, 1);
  });

  it("names are kept only for known accounts, and spent only past the settle window once written", async () => {
    const h = new HotColdState();
    h.signalCursor = 100n;
    await h.readNames(110n, new Set(["0xa"]), scanOf({ "0xa": 105n, "0xstranger": 106n }), never, quiet);
    assert.deepEqual([...h.named.keys()], ["0xa"], "a name for an address no one registered is not held");
    h.afterTick({ valued: ["0xa"], failed: [], written: true, aborted: false, head: 110n, seq: 1, settleBlocks: 10 });
    assert.ok(h.named.has("0xa"), "inside the settle window (105 + 10 > 110): kept");
    h.afterTick({ valued: ["0xa"], failed: [], written: false, aborted: false, head: 120n, seq: 2, settleBlocks: 10 });
    assert.ok(h.named.has("0xa"), "past the window but not written: kept");
    h.afterTick({ valued: ["0xa"], failed: [], written: true, aborted: true, head: 120n, seq: 3, settleBlocks: 10 });
    assert.ok(h.named.has("0xa"), "aborted: kept");
    h.afterTick({ valued: ["0xa"], failed: [], written: true, aborted: false, head: 115n, seq: 4, settleBlocks: 10 });
    assert.equal(h.named.has("0xa"), false, "105 + 10 ≤ 115, written: spent");
    await h.readNames(116n, new Set(["0xa"]), scanOf({ "0xa": 105n }), never, quiet);
    assert.equal(h.named.has("0xa"), false, "the overlap re-reading the spent event does not take it again");
    await h.readNames(117n, new Set(["0xa"]), scanOf({ "0xa": 117n }), never, quiet);
    assert.ok(h.named.has("0xa"), "a new event is taken");
  });
});
