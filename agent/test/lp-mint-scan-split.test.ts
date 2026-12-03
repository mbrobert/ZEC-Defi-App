/**
 * RT-20261129-11 (bypass of 26b2ec5, redteam/RT-20261129-11-bypass-triage @ 7ea025d): the direct venue's mint record
 * must keep moving when a range holds more `LpMinted` logs than the provider returns. A refused range is split down to
 * a single block (RT-20261127-8's rule for discovery); a block refused even alone is passed over — read again every
 * tick, the cursor held before it, the ids after it still recorded — and a node that is simply down costs a bounded
 * number of reads. The provider's cap is MODELLED (K logs per response), as the red team's proofs model it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { LP_MINT_MAX_PASSED, LpMintPassedOverError, LpMintRefusedError, LpMintScanner, type LpMint } from "../src/services/lpMints.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const OPTS = { chunkBlocks: 2000, deadlineMs: 500 };

/** A provider that refuses any getLogs whose result would exceed `cap` logs, or every getLogs while `down`. */
function provider(chain: MockChain, cap: number) {
  const state = { cap, down: false, reads: 0 };
  const inner = chain.request.bind(chain);
  chain.request = (async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      state.reads += 1;
      if (state.down) throw Object.assign(new Error("mock: node down"), { code: -32000 });
      const q = (args.params as { fromBlock: `0x${string}`; toBlock: `0x${string}` }[])[0]!;
      const from = BigInt(q.fromBlock);
      const to = BigInt(q.toBlock);
      const n = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to).length;
      if (n > state.cap) throw Object.assign(new Error(`query returned more than ${state.cap} results`), { code: -32005 });
    }
    return inner(args);
  }) as typeof chain.request;
  return state;
}

function scene() {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  /** `count` LpMinted from strangers' contracts in one block. */
  const flood = (block: bigint, count: number, tag: number) => {
    chain.blockNumber = block;
    for (let i = 0; i < count; i++) {
      const minter = getAddress(`0x${"ab".repeat(17)}${tag.toString(16).padStart(2, "0")}${i.toString(16).padStart(4, "0")}`) as Address;
      oil.emitLpMinted(minter, BigInt(tag * 1_000 + i), false);
    }
  };
  const mint = (block: bigint, id: bigint) => {
    chain.blockNumber = block;
    oil.emitLpMinted(ACCOUNT_A, id, false);
  };
  // The persisted record, as the store keeps it: ids for the account, a cursor that never moves back.
  const record = { cursor: -1n, ids: new Set<bigint>() };
  const onWindow = async (found: LpMint[], last: bigint) => {
    assert.ok(last >= record.cursor, `the cursor moved back (${record.cursor} → ${last})`);
    record.cursor = last;
    for (const f of found) if (f.account === ACCOUNT_A.toLowerCase()) record.ids.add(f.id);
  };
  /** One tick's record read (healthMonitor.readLpMints): from the cursor to `head`; the error, or null. */
  const tick = async (scanner: LpMintScanner, head: bigint): Promise<unknown> => {
    if (record.cursor + 1n > head) return null;
    try {
      await scanner.scan(record.cursor + 1n, head, onWindow);
      return null;
    } catch (e) {
      return e;
    }
  };
  const scanner = () => new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, OPTS);
  return { chain, flood, mint, record, tick, scanner };
}

describe("RT-20261129-11 bypass: a flooded LpMinted block never stops the mint record", () => {
  it("a range over the cap is split to the block: nothing is passed over when each block alone reads", async () => {
    const s = scene();
    const p = provider(s.chain, 10);
    for (let b = 0; b < 6; b++) s.flood(700n + BigInt(b), 6, b + 1); // 36 logs in 6 blocks: any 2 blocks are over 10
    s.mint(1_500n, 7n);
    assert.equal(await s.tick(s.scanner(), 1_999n), null);
    assert.equal(s.record.cursor, 1_999n);
    assert.ok(s.record.ids.has(7n));
    assert.ok(p.reads > 1, "the range was refused and split");
  });

  it("a block refused even alone is passed over: the ids after it are recorded, the cursor holds before it, and it is read again every tick until it reads", async () => {
    const s = scene();
    const p = provider(s.chain, 10);
    s.flood(900n, 11, 1);
    s.mint(1_100n, 7n);
    const scanner = s.scanner();
    const e1 = await s.tick(scanner, 1_100n);
    assert.ok(e1 instanceof LpMintPassedOverError && e1.blocks.join() === "900", String(e1));
    assert.equal(s.record.cursor, 899n, "the cursor holds before the block it could not read");
    assert.ok(s.record.ids.has(7n), "the mint after the flooded block is recorded");
    // The next tick reads only the passed-over block again — one read — and says so again.
    const r0 = p.reads;
    const e2 = await s.tick(scanner, 1_100n);
    assert.ok(e2 instanceof LpMintPassedOverError, String(e2));
    assert.equal(p.reads - r0, 1);
    // A later mint is read on the same tick as the retry.
    s.mint(1_150n, 8n);
    assert.ok((await s.tick(scanner, 1_150n)) instanceof LpMintPassedOverError);
    assert.ok(s.record.ids.has(8n));
    // The provider's cap is raised: the block reads, and the cursor moves past everything read.
    p.cap = 100;
    assert.equal(await s.tick(scanner, 1_150n), null);
    assert.equal(s.record.cursor, 1_150n);
  });

  it("a restart forgets the passed-over block and reads on from the persisted cursor", async () => {
    const s = scene();
    provider(s.chain, 10);
    s.flood(900n, 11, 1);
    s.mint(1_100n, 7n);
    assert.ok((await s.tick(s.scanner(), 1_100n)) instanceof LpMintPassedOverError);
    s.mint(1_200n, 8n);
    const e = await s.tick(s.scanner(), 1_200n);
    assert.ok(e instanceof LpMintPassedOverError, String(e));
    assert.equal(s.record.cursor, 899n);
    assert.ok(s.record.ids.has(8n));
  });

  it("one block is newly passed over per tick and LP_MINT_MAX_PASSED in all; past that the record waits at the next one", async () => {
    const s = scene();
    provider(s.chain, 10);
    const flooded = Array.from({ length: LP_MINT_MAX_PASSED + 1 }, (_, i) => 100n * BigInt(i + 1));
    flooded.forEach((b, i) => s.flood(b, 11, i + 1));
    s.mint(1_500n, 7n);
    const scanner = s.scanner();
    const passedPerTick: number[] = [];
    for (let t = 0; t < LP_MINT_MAX_PASSED; t++) {
      const e = await s.tick(scanner, 1_999n);
      // The scan stops at the next flooded block (a refusal after one was passed over this tick) until the last one.
      assert.ok(e instanceof LpMintRefusedError || e instanceof LpMintPassedOverError, String(e));
      passedPerTick.push(scanner.passedOver().length);
    }
    assert.deepEqual(passedPerTick, Array.from({ length: LP_MINT_MAX_PASSED }, (_, i) => i + 1));
    assert.equal(s.record.ids.has(7n), false, "the record has not read past the last flooded block");
    const last = await s.tick(scanner, 1_999n);
    assert.ok(last instanceof LpMintRefusedError, String(last));
    assert.equal(scanner.passedOver().length, LP_MINT_MAX_PASSED);
    assert.equal(s.record.cursor, flooded[0]! - 1n);
  });

  it("a node that is down costs two leftmost split paths, never 2^k reads; when it is back the record reads everything", async () => {
    const s = scene();
    const p = provider(s.chain, 10);
    s.mint(1_500n, 7n);
    p.down = true;
    const scanner = s.scanner();
    const e = await s.tick(scanner, 1_999n);
    assert.ok(e instanceof LpMintRefusedError, String(e));
    assert.ok(p.reads <= 2 * 12, `${p.reads} reads for a down node (⌈log2 2000⌉ + 1 = 12 per path)`);
    p.down = false;
    assert.equal(await s.tick(scanner, 1_999n), null);
    assert.equal(s.record.cursor, 1_999n);
    assert.ok(s.record.ids.has(7n));
  });
});
