/**
 * Red team (triage verifier, RT-20261129-11 after 8900ca9): a tick aborted in the middle of a filtered sweep loses the
 * mints of every account the sweep had already read, for good.
 *
 * `readFiltered` marks an account `done` in the block's in-memory `progress` as soon as its group's read answers
 * (lpMints.ts, `for (const a of group) state.done.add(a)`), but the logs are only handed to `onWindow` after the whole
 * sweep returns. The tick's AbortSignal (the progress watchdog fires after `watchdogStallMs` with no `bump()`, and
 * nothing in readFiltered bumps) makes the next `read` throw AbortedError, which `scan` re-throws: the logs collected
 * so far are dropped, while `progress.done` (kept across ticks, the scanner lives as long as the process) still says
 * those accounts were read. Next tick they are skipped; the block completes without their logs; the cursor is
 * persisted past it, so even a restart does not read it again. The non-flooding victim's mint is neither recorded nor
 * marked incomplete.
 *
 * The attacker's part: flood the victim's block (any account may call the venue's `open`), and make the sweep long
 * enough that the watchdog fires during it (the number of registered accounts and how they split is theirs — every
 * read is unbumped). The test models the watchdog by aborting the tick's signal at the read after the victim's group
 * answered.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { LpMintScanner, type LpMint } from "../src/services/lpMints.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, newMockChain } from "./fixtures.js";
import { topicsMatch, type MockChain } from "./mockChain.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const K = 10;
const VICTIM_TOPIC = `0x000000000000000000000000${ACCOUNT_A.slice(2).toLowerCase()}`;

function provider(chain: MockChain, cap: number, beforeRead: () => void, onAnswered: (q: { topics?: unknown[] }) => void) {
  const inner = chain.request.bind(chain);
  chain.request = (async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      beforeRead();
      const q = (args.params as { fromBlock: `0x${string}`; toBlock: `0x${string}`; topics?: (`0x${string}` | `0x${string}`[] | null)[] }[])[0]!;
      const from = BigInt(q.fromBlock), to = BigInt(q.toBlock);
      const n = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to && topicsMatch(l.topics, q.topics)).length;
      if (n > cap) throw Object.assign(new Error(`query returned more than ${cap} results`), { code: -32005 });
      const out = await inner(args);
      onAnswered(q);
      return out;
    }
    return inner(args);
  }) as typeof chain.request;
}
const attackers = Array.from({ length: 63 }, (_, i) => getAddress(`0x${"ab".repeat(18)}${i.toString(16).padStart(4, "0")}`) as Address);

async function scene(abortMidSweep: boolean) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  let controller = new AbortController();
  let armed = abortMidSweep;
  let fireNext = false;
  provider(
    chain,
    K,
    () => {
      // The watchdog fires while the sweep is still reading: the read AFTER the victim's group answered is cut off.
      if (fireNext) {
        fireNext = false;
        controller.abort(new Error("watchdog: no progress for 60000ms"));
      }
    },
    (q) => {
      const acct = q.topics?.[1];
      const named = Array.isArray(acct) ? acct.map((x) => String(x).toLowerCase()) : acct ? [String(acct).toLowerCase()] : [];
      if (armed && named.includes(VICTIM_TOPIC)) {
        armed = false;
        fireNext = true;
      }
    }
  );
  // Block 100: the victim's ONE unstaked mint (it floods nothing) beside 63 attacker accounts x 6 mints (378 > K).
  chain.blockNumber = 100n;
  oil.emitLpMinted(ACCOUNT_A, 7n, false);
  let id = 100_000n;
  for (const f of attackers) for (let j = 0; j < 6; j++) oil.emitLpMinted(f, id++, false);
  chain.blockNumber = 1_999n;

  const record = { cursor: -1n, ids: new Set<bigint>(), incomplete: new Map<string, bigint>() };
  const onWindow = async (found: LpMint[], last: bigint, leftOut: readonly { block: bigint; account: Address }[]) => {
    record.cursor = last;
    for (const f of found) if (f.account === ACCOUNT_A.toLowerCase()) record.ids.add(f.id);
    for (const l of leftOut) if (!record.incomplete.has(l.account)) record.incomplete.set(l.account, l.block);
  };
  const registered = [ACCOUNT_A, ...attackers];
  const scanner = new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, { chunkBlocks: 2000, deadlineMs: 500, accounts: () => registered });
  const outcomes: string[] = [];
  for (let t = 0; t < 40 && record.cursor < 1_999n; t++) {
    try {
      await scanner.scan(record.cursor + 1n, 1_999n, onWindow, controller.signal);
      outcomes.push("ok");
    } catch (e) {
      outcomes.push((e as Error).name);
    }
    if (controller.signal.aborted) controller = new AbortController(); // the next tick's handle
  }
  return { record, outcomes };
}

describe("RT-20261129-11 after 8900ca9: a tick aborted mid-sweep", () => {
  it("control: no abort — the victim's mint inside the flooded block is recorded", async () => {
    const s = await scene(false);
    assert.equal(s.record.cursor, 1_999n);
    assert.ok(s.record.ids.has(7n), JSON.stringify({ outcomes: s.outcomes }));
  });
  it("aborted once after the victim's group answered: its mint is recorded, or it is marked incomplete", async () => {
    const s = await scene(true);
    assert.equal(s.record.cursor, 1_999n, "the record read past block 100");
    const marked = s.record.incomplete.has(ACCOUNT_A.toLowerCase());
    assert.ok(
      s.record.ids.has(7n) || marked,
      `victim's mint at block 100 lost and not marked incomplete; cursor ${s.record.cursor}; ticks ${JSON.stringify(s.outcomes)}`
    );
  });
});
