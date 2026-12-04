/** Review of 2480483: attacker accounts that each emit FEWER mints than the cap (alone they answer; any two together are refused). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { LP_MINT_MAX_PASSED, LpMintScanner, type LpMint } from "../src/services/lpMints.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, newMockChain } from "./fixtures.js";
import { topicsMatch, type MockChain } from "./mockChain.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const K = 10;
function provider(chain: MockChain, cap: number) {
  const state = { reads: 0 };
  const inner = chain.request.bind(chain);
  chain.request = (async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      state.reads += 1;
      const q = (args.params as { fromBlock: `0x${string}`; toBlock: `0x${string}`; topics?: (`0x${string}` | `0x${string}`[] | null)[] }[])[0]!;
      const from = BigInt(q.fromBlock), to = BigInt(q.toBlock);
      const n = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to && topicsMatch(l.topics, q.topics)).length;
      if (n > cap) throw Object.assign(new Error(`query returned more than ${cap} results`), { code: -32005 });
    }
    return inner(args);
  }) as typeof chain.request;
  return state;
}
const attackers = Array.from({ length: 64 }, (_, i) => getAddress(`0x${"ab".repeat(18)}${i.toString(16).padStart(4, "0")}`) as Address);

async function scene(o: { blocks: number; flooders: number; perFlooder: number; victimAt: bigint }) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  const p = provider(chain, K);
  const flooders = attackers.slice(0, o.flooders);
  let id = 100_000n;
  for (let b = 0; b < o.blocks; b++) {
    chain.blockNumber = 100n * BigInt(b + 1);
    if (chain.blockNumber === o.victimAt) oil.emitLpMinted(ACCOUNT_A, 7n, false);
    for (const f of flooders) for (let j = 0; j < o.perFlooder; j++) oil.emitLpMinted(f, id++, false);
  }
  if (o.victimAt === 1_500n) { chain.blockNumber = 1_500n; oil.emitLpMinted(ACCOUNT_A, 7n, false); }
  const record = { cursor: -1n, ids: new Set<bigint>(), incomplete: new Map<string, bigint>() };
  const onWindow = async (found: LpMint[], last: bigint, leftOut: readonly { block: bigint; account: Address }[]) => {
    record.cursor = last;
    for (const f of found) if (f.account === ACCOUNT_A.toLowerCase()) record.ids.add(f.id);
    for (const l of leftOut) if (!record.incomplete.has(l.account)) record.incomplete.set(l.account, l.block);
  };
  const registered = [ACCOUNT_A, ...attackers];
  const scanner = new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, { chunkBlocks: 2000, deadlineMs: 500, accounts: () => registered });
  const errors: string[] = [];
  for (let t = 0; t < 40; t++) {
    try { if (record.cursor + 1n <= 1_999n) await scanner.scan(record.cursor + 1n, 1_999n, onWindow); errors.push("ok"); }
    catch (e) { errors.push((e as Error).name); }
  }
  return { record, scanner, errors, reads: p.reads };
}

describe("review of 2480483: half-flooding attacker accounts (each answers alone)", () => {
  it("64 accounts x 6 mints in each of nine blocks: the victim's mint at 1500 is recorded within 40 ticks", async () => {
    const s = await scene({ blocks: LP_MINT_MAX_PASSED + 1, flooders: 64, perFlooder: 6, victimAt: 1_500n });
    assert.ok(s.record.ids.has(7n), JSON.stringify({ cursor: String(s.record.cursor), passed: s.scanner.passedOver().map(String), aside: s.scanner.setAsideAccounts().length, errors: [...new Set(s.errors)], reads: s.reads }));
  });
  it("64 accounts x 6 mints in ONE block that also holds the victim's mint: recorded, or marked incomplete", async () => {
    const s = await scene({ blocks: 1, flooders: 64, perFlooder: 6, victimAt: 100n });
    const marked = s.record.incomplete.has(ACCOUNT_A.toLowerCase() as Address);
    assert.ok(s.record.ids.has(7n) || marked, JSON.stringify({ cursor: String(s.record.cursor), passed: s.scanner.passedOver().map(String), aside: s.scanner.setAsideAccounts().length, errors: [...new Set(s.errors)], reads: s.reads }));
  });
  it("40 accounts x 6 mints in each of nine blocks", async () => {
    const s = await scene({ blocks: LP_MINT_MAX_PASSED + 1, flooders: 40, perFlooder: 6, victimAt: 1_500n });
    assert.ok(s.record.ids.has(7n), JSON.stringify({ cursor: String(s.record.cursor), passed: s.scanner.passedOver().map(String), aside: s.scanner.setAsideAccounts().length, errors: [...new Set(s.errors)], reads: s.reads }));
  });
});
