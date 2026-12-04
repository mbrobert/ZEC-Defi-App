/**
 * RT-20261129-11, triage bypass 2 (redteam/RT-20261129-11-bypass-triage-2 @ 04492d2): registered attacker accounts,
 * each flooding a block with its OWN `LpMinted` logs, ran the filtered reads' shared per-block budget out, so the whole
 * block was passed over and nine such blocks stopped the mint record. The fix reads a refused block in two passes: every
 * account not set aside first (running out there holds the block — it never leaves an account out), then the accounts
 * proved to flood (set aside, in memory, once found beside an account that answered) with their own budget. Only a
 * set-aside or self-flooding account is ever left out of a block, and the store marks it incomplete from there.
 *
 * The provider's cap is MODELLED at K = 10 results per response (RT-20261127-8's model, as the red team's proofs).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { LP_MINT_ACCOUNT_GROUP, LP_MINT_MAX_PASSED, LP_MINT_SPLIT_READS, LpMintScanner } from "../src/services/lpMints.js";
import { KeeperStore } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, ACCOUNT_B, newMockChain } from "./fixtures.js";
import { topicsMatch, type MockChain } from "./mockChain.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const OPTS = { chunkBlocks: 2000, deadlineMs: 500 };
const K = 10;

let dir = "";
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-lpmints-aside-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function provider(chain: MockChain, cap: number) {
  const state = { cap, reads: 0, refuseRealFilters: false };
  const inner = chain.request.bind(chain);
  chain.request = (async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      state.reads += 1;
      const q = (args.params as { fromBlock: `0x${string}`; toBlock: `0x${string}`; topics?: (`0x${string}` | `0x${string}`[] | null)[] }[])[0]!;
      const t1 = q.topics?.[1];
      if (state.refuseRealFilters && Array.isArray(t1) && !t1.every((t) => /^0x0{64}$/.test(String(t)))) throw Object.assign(new Error("mock: refused"), { code: -32005 });
      const from = BigInt(q.fromBlock);
      const to = BigInt(q.toBlock);
      const hits = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to && topicsMatch(l.topics, q.topics)).length;
      if (hits > state.cap) throw Object.assign(new Error(`query returned more than ${state.cap} results`), { code: -32005 });
    }
    return inner(args);
  }) as typeof chain.request;
  return state;
}

const addr = (prefix: string, i: number) => getAddress(`0x${prefix.repeat(18)}${i.toString(16).padStart(4, "0")}`) as Address;

/**
 * `blocks` blocks (100, 200, …) each flooded by `perBlock` registered attacker accounts with K + 1 own mints each;
 * `fresh`: a new set of attacker accounts in every block (else the same ones). The victim (ACCOUNT_A) mints id 7 at
 * `victimAt`. The record is a real KeeperStore, written as the health monitor writes it.
 */
async function scene(opts: { blocks: number; perBlock: number; fresh: boolean; victimAt: bigint; extraRegistered?: number }) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  const p = provider(chain, K);
  const attackers: Address[] = [];
  let id = 100_000n;
  for (let b = 0; b < opts.blocks; b++) {
    chain.blockNumber = 100n * BigInt(b + 1);
    for (let f = 0; f < opts.perBlock; f++) {
      const i = opts.fresh ? b * opts.perBlock + f : f;
      const a = addr("ab", i);
      if (!attackers.includes(a)) attackers.push(a);
      for (let j = 0; j <= K; j++) oil.emitLpMinted(a, id++, false);
    }
    if (chain.blockNumber === opts.victimAt) oil.emitLpMinted(ACCOUNT_A, 7n, false);
  }
  if (opts.victimAt > 100n * BigInt(opts.blocks)) {
    chain.blockNumber = opts.victimAt;
    oil.emitLpMinted(ACCOUNT_A, 7n, false);
  }
  // Innocent registered accounts that mint nothing, so the attackers sit among real groups.
  const quiet = Array.from({ length: opts.extraRegistered ?? 0 }, (_, i) => addr("cd", i));
  const registered = [ACCOUNT_A, ...attackers, ...quiet];
  const store = new KeeperStore(join(dir, `s${++n}.json`));
  await store.open();
  await store.registerAccounts(registered.map((account) => ({ account, owner: account, discoveredAtBlock: 1n })), 1n, new Date());
  const scanner = new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, { ...OPTS, accounts: () => registered });
  const leftOut: { block: bigint; account: Address }[] = [];
  const tick = async (head: bigint): Promise<string> => {
    const from = (store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR) ?? -1n) + 1n;
    if (from > head) return "idle";
    try {
      await scanner.scan(from, head, (m, last, out) => {
        leftOut.push(...out);
        return store.recordLpMints(LP_VENUE_DIRECT_ADDR, m, last, out);
      });
      return "ok";
    } catch (e) {
      return (e as Error).name;
    }
  };
  return { chain, oil, p, store, scanner, attackers, quiet, tick, leftOut };
}

const has7 = (store: KeeperStore) => store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(7n);

describe("RT-20261129-11 triage bypass 2: flooding attacker accounts are set aside and never cost another account its read", () => {
  it("eight FRESH attacker accounts in each of nine blocks (72 in all): the victim's mint at 1500 is recorded, and only attackers are ever left out", async () => {
    const s = await scene({ blocks: LP_MINT_MAX_PASSED + 1, perBlock: 8, fresh: true, victimAt: 1_500n });
    const ticks: string[] = [];
    for (let t = 0; t < 40 && !(has7(s.store) && s.store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR) === 1_999n); t++) ticks.push(await s.tick(1_999n));
    assert.ok(has7(s.store), `ticks ${JSON.stringify(ticks)}`);
    assert.equal(s.store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), 1_999n, `ticks ${JSON.stringify(ticks)}`);
    assert.ok(ticks.length <= 2 * (LP_MINT_MAX_PASSED + 1), `${ticks.length} ticks: ${JSON.stringify(ticks)}`);
    const attackers = new Set(s.attackers.map((a) => a.toLowerCase()));
    assert.ok(s.leftOut.length > 0 && s.leftOut.every((x) => attackers.has(x.account)), JSON.stringify(s.leftOut.map((x) => x.account)));
    assert.ok(s.scanner.setAsideAccounts().every((a) => attackers.has(a)));
    assert.equal(s.store.lpMintsIncompleteFrom(ACCOUNT_A, LP_VENUE_DIRECT_ADDR), null, "the victim's record is whole");
    assert.equal(s.store.lpMintsIncompleteFrom(s.attackers[0]!, LP_VENUE_DIRECT_ADDR), 100n, "an attacker is marked incomplete from the first block it flooded");
  });

  it("the victim's own mint INSIDE a block flooded by eight registered attacker accounts is recorded", async () => {
    const s = await scene({ blocks: 1, perBlock: 8, fresh: false, victimAt: 100n, extraRegistered: 60 });
    const ticks: string[] = [];
    for (let t = 0; t < 10 && !has7(s.store); t++) ticks.push(await s.tick(1_999n));
    assert.ok(has7(s.store), `ticks ${JSON.stringify(ticks)}`);
    assert.equal(s.store.lpMintsIncompleteFrom(ACCOUNT_A, LP_VENUE_DIRECT_ADDR), null);
  });

  it(`more flooders than one pass can isolate (${LP_MINT_ACCOUNT_GROUP * 2} in one block): each attempt sets more aside, the block is held — never read past with an account left out — and the victim's mint is recorded`, async () => {
    const s = await scene({ blocks: 1, perBlock: LP_MINT_ACCOUNT_GROUP * 2, fresh: false, victimAt: 100n, extraRegistered: 3 });
    const ticks: string[] = [];
    const cursors: string[] = [];
    for (let t = 0; t < 60 && !has7(s.store); t++) {
      ticks.push(await s.tick(1_999n));
      cursors.push(String(s.store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR)));
    }
    assert.ok(has7(s.store), `ticks ${JSON.stringify(ticks)}`);
    // While the block is held the cursor stays before it; it is never read past with the victim unread.
    const firstPast = cursors.findIndex((c) => c !== "null" && BigInt(c) >= 100n);
    assert.ok(firstPast < 0 || firstPast === cursors.length - 1, JSON.stringify(cursors));
    const attackers = new Set(s.attackers.map((a) => a.toLowerCase()));
    assert.ok(s.leftOut.every((x) => attackers.has(x.account)));
    assert.equal(s.store.lpMintsIncompleteFrom(ACCOUNT_A, LP_VENUE_DIRECT_ADDR), null);
    for (const q of s.quiet) assert.equal(s.store.lpMintsIncompleteFrom(q, LP_VENUE_DIRECT_ADDR), null);
  });

  it("set-aside accounts' own pass running out of reads leaves only them out of the block: the block is read past and they are marked incomplete", async () => {
    // Block 100 sets 80 flooders aside (over several ticks); at block 200 they flood again — their pass (budget
    // ⌈80/64⌉ + LP_MINT_SPLIT_READS) cannot read them all, yet the victim's mint there is recorded at once.
    const s = await scene({ blocks: 2, perBlock: 80, fresh: false, victimAt: 200n });
    for (let t = 0; t < 60 && s.scanner.setAsideAccounts().length < 80; t++) await s.tick(150n);
    assert.equal(s.scanner.setAsideAccounts().length, 80);
    const r0 = s.p.reads;
    const res = await s.tick(1_999n);
    assert.equal(res, "ok");
    assert.ok(has7(s.store));
    assert.equal(s.store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), 1_999n);
    const at200 = s.leftOut.filter((x) => x.block === 200n);
    assert.equal(at200.length, 80, "every set-aside flooder is left out of block 200 (refused, or not reached)");
    // whole range + split path to block 200 + probe + one group for the victim + the set-aside pass's budget
    assert.ok(s.p.reads - r0 <= 2 * 12 + 1 + 1 + Math.ceil(80 / LP_MINT_ACCOUNT_GROUP) + LP_MINT_SPLIT_READS, `${s.p.reads - r0} reads`);
  });

  it("a node that answers only the probe sets nobody aside: the block is passed over and no account is left out or marked", async () => {
    const s = await scene({ blocks: 1, perBlock: 1, fresh: false, victimAt: 1_500n, extraRegistered: 3 });
    s.p.refuseRealFilters = true;
    const res = await s.tick(1_999n);
    assert.equal(res, "LpMintPassedOverError");
    assert.deepEqual(s.scanner.setAsideAccounts(), []);
    assert.equal(s.leftOut.length, 0);
    assert.ok(has7(s.store), "the mint after the held block is recorded");
    assert.equal(s.store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), 99n);
    s.p.refuseRealFilters = false;
    assert.equal(await s.tick(1_999n), "ok");
    assert.equal(s.store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), 1_999n);
    assert.deepEqual(s.leftOut.map((x) => x.account), [s.attackers[0]!.toLowerCase()]);
  });

  it("a lone registered account flooding its own mints, with no other account answering, is never concluded to flood: the block is held", async () => {
    const s = await scene({ blocks: 1, perBlock: 1, fresh: false, victimAt: 1_500n });
    const lone = new LpMintScanner(s.chain.publicClient(), LP_VENUE_DIRECT_ADDR, { ...OPTS, accounts: () => [s.attackers[0]!] });
    const out: unknown[] = [];
    await assert.rejects(() => lone.scan(0n, 1_999n, async (_m, _l, o) => void out.push(...o)), { name: "LpMintPassedOverError" });
    assert.deepEqual(lone.setAsideAccounts(), []);
    assert.deepEqual(out, []);
  });
});

describe("RT-20261129-11 triage bypass 3: a held block's accounts are marked read only after their logs are persisted", () => {
  it("a write that fails while the victim's logs are handed over leaves it unread: it is read again and recorded; a sweep reports its progress", async () => {
    const chain = newMockChain();
    const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
    provider(chain, K);
    const attackers = Array.from({ length: 63 }, (_, i) => addr("ab", i));
    chain.blockNumber = 100n;
    oil.emitLpMinted(ACCOUNT_A, 7n, false);
    let id = 100_000n;
    for (const a of attackers) for (let j = 0; j < 6; j++) oil.emitLpMinted(a, id++, false); // each under the cap alone
    const registered = [ACCOUNT_A, ...attackers];
    const scanner = new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, { ...OPTS, accounts: () => registered });
    const record = { cursor: -1n, ids: new Set<bigint>() };
    let failOnce = true;
    let progress = 0;
    const onWindow = async (found: { account: Address; id: bigint }[], last: bigint) => {
      if (failOnce && found.some((f) => f.id === 7n)) {
        failOnce = false;
        throw new Error("mock: store write failed");
      }
      record.cursor = last;
      for (const f of found) if (f.account === ACCOUNT_A.toLowerCase()) record.ids.add(f.id);
    };
    const outcomes: string[] = [];
    for (let t = 0; t < 40 && record.cursor < 1_999n; t++) {
      try {
        await scanner.scan(record.cursor + 1n, 1_999n, onWindow, undefined, Number.POSITIVE_INFINITY, () => void progress++);
        outcomes.push("ok");
      } catch (e) {
        outcomes.push((e as Error).message);
      }
    }
    assert.equal(failOnce, false, "the write failed once");
    assert.equal(record.cursor, 1_999n, JSON.stringify(outcomes));
    assert.ok(record.ids.has(7n), JSON.stringify(outcomes));
    assert.ok(progress > 0, "every answered filtered read is reported to the watchdog");
  });
});

describe("RT-20261129-11 triage bypass 2: the store's incomplete marks", () => {
  const V = LP_VENUE_DIRECT_ADDR;
  it("one mark per registered account, at the first block left out; an unregistered account is never marked; the mark survives a reload and a malformed one is refused", async () => {
    const path = join(dir, `inc${++n}.json`);
    const s = new KeeperStore(path);
    await s.open();
    await s.registerAccounts([{ account: ACCOUNT_A, owner: ACCOUNT_A, discoveredAtBlock: 1n }], 1n, new Date());
    await s.recordLpMints(V, [], 300n, [{ account: ACCOUNT_A, block: 300n }, { account: ACCOUNT_B, block: 250n }]);
    await s.recordLpMints(V, [], 400n, [{ account: ACCOUNT_A.toUpperCase().replace("0X", "0x"), block: 350n }]);
    assert.equal(s.lpMintsIncompleteFrom(ACCOUNT_A, V), 300n);
    assert.equal(s.lpMintsIncompleteFrom(ACCOUNT_B, V), null);
    await s.close();
    const s2 = new KeeperStore(path);
    await s2.open();
    assert.equal(s2.lpMintsIncompleteFrom(ACCOUNT_A, V), 300n);
    assert.equal(s2.lpMintsIncompleteFrom(ACCOUNT_A, getAddress("0x0000000000000000000000000000000000000e18")), null);
    await s2.close();
    const doc = JSON.parse(await readFile(path, "utf8"));
    doc.lpMints.incomplete[ACCOUNT_A.toLowerCase()] = "-1";
    const bad = join(dir, `bad${++n}.json`);
    await writeFile(bad, JSON.stringify(doc));
    await assert.rejects(() => new KeeperStore(bad).open(), /lpMints\.incomplete/);
  });
});
