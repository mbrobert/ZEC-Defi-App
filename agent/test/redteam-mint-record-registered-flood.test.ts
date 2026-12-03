/**
 * BYPASS (triage verifier, 2026-12-03) of 80047df (RT-20261129-11 review fix). Rig copied from lp-mint-scan-split.test.ts.
 *
 * 80047df reads a block the provider refuses even alone again, filtered to the registered accounts, and says that an
 * account flooding a block with its OWN mints is left out "and only its own record is the poorer". But the filtered
 * reads of one block share one budget (ceil(N / 64) + 1 + LP_MINT_SPLIT_READS = 64), and when it runs out the WHOLE
 * block is passed over (readFiltered returns null). Anyone can create OilskinAccounts (OilskinAccountFactory.createAccount
 * is permissionless; discovery registers them), and each such account may call the venue's open, so its LpMinted carries
 * its own (registered) topic. A handful of attacker accounts, each flooding the same block with its own mints, make
 * every group and sub-group on their paths refused and every leaf need two reads: the budget runs out, the block is
 * passed over. Nine such blocks (LP_MINT_MAX_PASSED = 8, then the ninth ends every scan) stop the record for good, and
 * every later unstaked own position sorts behind dust again (-11's starvation).
 *
 * The provider's cap is MODELLED at K = 10 results per response (RT-20261127-8's model, the same as the builder's own
 * lp-mint-scan-split.test.ts), counting only the logs a topic-filtered query matches.
 *
 * Passing = the attack fails (the victim's mint after the flooded blocks is recorded).
 */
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
const OPTS = { chunkBlocks: 2000, deadlineMs: 500 };
const K = 10;

function provider(chain: MockChain, cap: number) {
  const state = { cap, reads: 0 };
  const inner = chain.request.bind(chain);
  chain.request = (async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      state.reads += 1;
      const q = (args.params as { fromBlock: `0x${string}`; toBlock: `0x${string}`; topics?: (`0x${string}` | `0x${string}`[] | null)[] }[])[0]!;
      const from = BigInt(q.fromBlock);
      const to = BigInt(q.toBlock);
      const n = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to && topicsMatch(l.topics, q.topics)).length;
      if (n > state.cap) throw Object.assign(new Error(`query returned more than ${state.cap} results`), { code: -32005 });
    }
    return inner(args);
  }) as typeof chain.request;
  return state;
}

/** Attacker-created OilskinAccounts (registered by discovery like any other). */
const attackers = Array.from({ length: 64 }, (_, i) => getAddress(`0x${"ab".repeat(18)}${i.toString(16).padStart(4, "0")}`) as Address);

export async function scene(opts: { blocks: number; flooders: number; perFlooder: number }) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  const p = provider(chain, K);
  // Spread the flooders evenly over the 64-account group so each sits in its own sub-tree.
  const step = Math.floor(attackers.length / Math.max(1, opts.flooders));
  const flooders = Array.from({ length: opts.flooders }, (_, i) => attackers[i * step]!);
  let id = 100_000n;
  for (let b = 0; b < opts.blocks; b++) {
    chain.blockNumber = 100n * BigInt(b + 1);
    for (const f of flooders) for (let j = 0; j < opts.perFlooder; j++) oil.emitLpMinted(f, id++, false);
  }
  // the victim's unstaked open after the flooded blocks
  chain.blockNumber = 1_500n;
  oil.emitLpMinted(ACCOUNT_A, 7n, false);

  const record = { cursor: -1n, ids: new Set<bigint>() };
  const onWindow = async (found: LpMint[], last: bigint) => {
    record.cursor = last;
    for (const f of found) if (f.account === ACCOUNT_A.toLowerCase()) record.ids.add(f.id);
  };
  // the keeper's wiring (keeper.ts:320-324): every registered account, the victim's and the attacker's
  const registered = [ACCOUNT_A, ...attackers];
  const scanner = new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, { ...OPTS, accounts: () => registered });
  const errors: string[] = [];
  for (let t = 0; t < LP_MINT_MAX_PASSED + 4; t++) {
    try {
      if (record.cursor + 1n <= 1_999n) await scanner.scan(record.cursor + 1n, 1_999n, onWindow);
      errors.push("ok");
    } catch (e) {
      errors.push((e as Error).name);
    }
  }
  return { record, scanner, errors, reads: p.reads, mints: opts.blocks * opts.flooders * opts.perFlooder };
}

describe("bypass of 80047df (RT-20261129-11): registered attacker accounts exhaust the filtered-read budget (Passing = the attack fails)", () => {
  it("control: ONE self-flooding attacker account per block (the case 80047df handles) — the victim's mint is recorded", async () => {
    const s = await scene({ blocks: LP_MINT_MAX_PASSED + 1, flooders: 1, perFlooder: K + 1 });
    assert.ok(s.record.ids.has(7n), JSON.stringify({ errors: s.errors, passed: s.scanner.passedOver().map(String) }));
    assert.equal(s.record.cursor, 1_999n);
  });

  it("eight self-flooding attacker accounts in each of nine blocks: the victim's mint at block 1500 is still recorded", async () => {
    const s = await scene({ blocks: LP_MINT_MAX_PASSED + 1, flooders: 8, perFlooder: K + 1 });
    assert.ok(
      s.record.ids.has(7n),
      `${s.mints} attacker LpMinted (8 registered accounts x ${K + 1} x 9 blocks): the record is stuck at block ${s.record.cursor}, ` +
        `passed over ${JSON.stringify(s.scanner.passedOver().map(String))}, ticks ${JSON.stringify(s.errors)}, ${s.reads} getLogs — the victim's unstaked mint is not 'own'`
    );
  });
});
