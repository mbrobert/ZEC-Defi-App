/**
 * RT-20261129-11 (MASTER-PLAN Next up 119, founder's answers 2026-11-29): an account's own LP position that the direct
 * venue minted but could not stake is still the account's own — the venue's `LpMinted` log says so, and only the venue
 * can emit it, for the account that called `open`. The red team's scene (dust minted to the account before its open, so
 * ERC-721 enumeration lists it first) with the venue's mint record modeled: the real position closes in the first
 * transaction of every rung, and over the episode. A stranger cannot borrow the record.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { HF_LADDER } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { LpMintScanner } from "../src/services/lpMints.js";
import { KeeperStore, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, ACCOUNT_B, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL_DIRECT = ("0x" + "0".repeat(24) + "d1".repeat(20)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const REAL = 7n;
const REAL_VALUE = 50_000_000_000n;
const CFG = { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };
const MAX_RUNG_REFIRES = 2;

let dir = "";
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-lpmints-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function record(seq: number, action = "emergency-unwind", rung = "emergency"): DispatchRecord {
  const now = "2026-09-05T01:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:${seq}:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq, action, rung, hf: 1.0, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
}

async function rig(opts: { readRecord?: boolean } = {}) {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.0));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL_DIRECT, SQRT_P);
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const store = new KeeperStore(join(dir, `s${++n}.json`));
  await store.open();
  // discovery registers the accounts first; the record keeps only registered accounts' mints (review F1)
  await store.registerAccounts([ACCOUNT_A, ACCOUNT_B].map((account) => ({ account, owner: account, discoveredAtBlock: 1n })), 1n, new Date());
  const sink = memorySink();
  const notifier = { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) };
  const dispatcher = new KeeperDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    router: ROUTER,
    lpVenue: LP_VENUE,
    lpVenueDirect: LP_VENUE_DIRECT_ADDR,
    ownMints: { ids: (a) => store.lpMintsOf(a, LP_VENUE_DIRECT_ADDR), through: () => store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR) },
    usdc: USDC,
    reader,
    venues: null,
    ladder: HF_LADDER,
    log: new Logger(sink.sink, "debug"),
    config: CFG,
    now: () => new Date(Number(chain.nowS) * 1000),
    notifier,
  });
  const scanner = new LpMintScanner(client, LP_VENUE_DIRECT_ADDR, { chunkBlocks: 1000, deadlineMs: 500 });
  /** What the health monitor does at the end of each tick: read the venue's log into the store. */
  const readRecord = async () => {
    const from = (store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR) ?? -1n) + 1n;
    if (from <= chain.blockNumber) await scanner.scan(from, chain.blockNumber, (m, last) => store.recordLpMints(LP_VENUE_DIRECT_ADDR, m, last));
  };
  const valuation = async () => {
    const ctx = await reader.readReserveContexts();
    const snap = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
    const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  return { chain, oil, store, dispatcher, valuation, sink, readRecord, opts };
}

/** The red team's pad (a937e41's `seed`): `ahead` dust before the real open, the real (never staked) position, `tail` dust. */
function seed(oil: MockOilskin, ahead: number, tail: number): bigint[] {
  const npm: bigint[] = [];
  for (let i = 0; i < ahead; i++) npm.push(1000n + BigInt(i));
  npm.push(REAL);
  for (let i = 0; i < tail; i++) npm.push(5000n + BigInt(i));
  for (const id of npm) oil.directStrangers.add(id);
  oil.defaultCloseYield = { usdc: 3n, other: 0n };
  oil.setCloseYield(REAL, REAL_VALUE, 0n);
  oil.setDirectPositions(ACCOUNT_A, npm.map((id) => ({ id, poolId: POOL_DIRECT })));
  return npm;
}

function swapAndPop(npm: bigint[], closedInOrder: bigint[]): bigint[] {
  const out = [...npm];
  for (const id of closedInOrder) {
    const i = out.indexOf(id);
    if (i < 0) continue;
    const last = out.pop()!;
    if (last !== id) out[i] = last;
  }
  return out;
}

const openIds = (oil: MockOilskin) => oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id);

describe("RT-20261129-11: the venue's mint record makes an unstaked own position the account's own", () => {
  it("24 dust minted before the open: the first emergency transaction closes the real position", async () => {
    const r = await rig();
    seed(r.oil, 24, 0);
    r.oil.emitLpMinted(ACCOUNT_A, REAL, false);
    await r.readRecord();
    assert.ok(r.store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL));
    const res = await r.dispatcher.dispatch({ record: record(1), valuation: await r.valuation() });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(!openIds(r.oil).includes(REAL));
  });

  for (const [action, rung] of [["repay", "repay"], ["derisk", "derisk"], ["emergency-unwind", "emergency"]] as const) {
    it(`${action}: 42 dust ahead and 200 behind — the rung's first transaction closes the real position`, async () => {
      const r = await rig();
      seed(r.oil, 42, 200);
      r.oil.emitLpMinted(ACCOUNT_A, REAL, false);
      await r.readRecord();
      const res = await r.dispatcher.dispatch({ record: record(1, action, rung), valuation: await r.valuation() });
      assert.equal(res.status, "SENT", JSON.stringify(res));
      assert.ok(!openIds(r.oil).includes(REAL), `${action}: the real position was left open`);
    });
  }

  it("24 ahead + 36 behind: the real position closes within the Base episode's sends", async () => {
    const r = await rig();
    let npm = seed(r.oil, 24, 36);
    r.oil.emitLpMinted(ACCOUNT_A, REAL, false);
    await r.readRecord();
    let closedReal = false;
    for (let send = 1; send <= 1 + MAX_RUNG_REFIRES && !closedReal; send++) {
      const beforeIds = new Set(openIds(r.oil));
      const res = await r.dispatcher.dispatch({ record: record(send), valuation: await r.valuation() });
      assert.equal(res.status, "SENT", JSON.stringify(res));
      const afterIds = new Set(openIds(r.oil));
      const closed = npm.filter((id) => beforeIds.has(id) && !afterIds.has(id));
      closedReal = closed.includes(REAL);
      npm = swapAndPop(npm, closed);
      r.oil.setDirectPositions(ACCOUNT_A, npm.map((id) => ({ id, poolId: POOL_DIRECT })));
    }
    assert.ok(closedReal);
  });

  it("review F2: the real position is not in the venue's listing at all (pushed past its window) — it is found and closed first", async () => {
    const r = await rig();
    seed(r.oil, 24, 0);
    // the venue lists only the dust: the real id is held by the account but past `positionsOf`'s window
    r.oil.directUnlisted.add(REAL);
    r.oil.emitLpMinted(ACCOUNT_A, REAL, false);
    await r.readRecord();
    const res = await r.dispatcher.dispatch({ record: record(1), valuation: await r.valuation() });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(!openIds(r.oil).includes(REAL), "the unlisted own position was closed in the first transaction");
  });

  it("a mint the venue made for ANOTHER account does not make the id this account's own", async () => {
    const r = await rig();
    seed(r.oil, 42, 0);
    r.oil.emitLpMinted(ACCOUNT_B, REAL, false); // the indexed account topic is B's
    await r.readRecord();
    assert.ok(!r.store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL));
    assert.ok(r.store.lpMintsOf(ACCOUNT_B, LP_VENUE_DIRECT_ADDR).has(REAL));
  });

  it("an LpMinted from any other contract is not the venue's record", async () => {
    const r = await rig();
    seed(r.oil, 42, 0);
    r.oil.emitLpMinted(ACCOUNT_A, REAL, false, getAddress("0x00000000000000000000000000000000000bad01") as Address);
    await r.readRecord();
    assert.equal(r.store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).size, 0);
  });

  it("before the record is read, own falls back to the staked prefix — the dispatch goes ahead and says so", async () => {
    const r = await rig();
    seed(r.oil, 24, 0);
    r.oil.emitLpMinted(ACCOUNT_A, REAL, false); // emitted, never read
    const res = await r.dispatcher.dispatch({ record: record(1), valuation: await r.valuation() });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(r.sink.lines.some((l) => /mint record has not been read yet/.test(l)), "the fallback is logged");
  });
});

describe("RT-20261129-11: the scanner's per-tick budget (review F3)", () => {
  it("past its budget it starts no new window and says how far it read; the rest is read next time from that point", async () => {
    const r = await rig();
    const scanner = new LpMintScanner(r.chain.publicClient(), LP_VENUE_DIRECT_ADDR, { chunkBlocks: 100, deadlineMs: 500 });
    const windows: bigint[] = [];
    const spent = await scanner.scan(0n, 999n, async (_m, last) => void windows.push(last), undefined, Date.now() - 1);
    assert.deepEqual(spent, { found: 0, through: -1n });
    assert.equal(windows.length, 0);
    const all = await scanner.scan(0n, 999n, async (_m, last) => void windows.push(last));
    assert.equal(all.through, 999n);
    assert.equal(windows.length, 10);
  });
});

describe("RT-20261129-11: the store's mint record", () => {
  const V = LP_VENUE_DIRECT_ADDR;
  const V2 = getAddress("0x0000000000000000000000000000000000000e18") as Address;
  it("a store from before the record loads; windows add each id once, only for registered accounts, and the cursor never moves back", async () => {
    const s = new KeeperStore(join(dir, `old${++n}.json`));
    await s.open();
    assert.equal(s.lpMintsCursorFor(V), null);
    await s.registerAccounts([{ account: ACCOUNT_A, owner: ACCOUNT_A, discoveredAtBlock: 1n }], 1n, new Date());
    await s.recordLpMints(V, [{ account: ACCOUNT_A, id: 5n }, { account: ACCOUNT_A, id: 5n }, { account: ACCOUNT_B, id: 9n }], 100n);
    await s.recordLpMints(V, [{ account: ACCOUNT_A.toUpperCase().replace("0X", "0x"), id: 5n }, { account: ACCOUNT_A, id: 6n }], 200n);
    assert.deepEqual([...s.lpMintsOf(ACCOUNT_A, V)].sort(), [5n, 6n]);
    assert.equal(s.lpMintsOf(ACCOUNT_B, V).size, 0, "an unregistered account's mints are not kept (anyone can call the venue's open)");
    assert.equal(s.lpMintsCursorFor(V), 200n);
    await assert.rejects(() => s.recordLpMints(V, [], 150n), /cannot move backwards/);
  });

  it("another venue's record starts over (a new router): the old one is never read for it", async () => {
    const s = new KeeperStore(join(dir, `v${++n}.json`));
    await s.open();
    await s.registerAccounts([{ account: ACCOUNT_A, owner: ACCOUNT_A, discoveredAtBlock: 1n }], 1n, new Date());
    await s.recordLpMints(V, [{ account: ACCOUNT_A, id: 5n }], 100n);
    assert.equal(s.lpMintsCursorFor(V2), null);
    assert.equal(s.lpMintsOf(ACCOUNT_A, V2).size, 0);
    await s.recordLpMints(V2, [{ account: ACCOUNT_A, id: 6n }], 50n);
    assert.deepEqual([...s.lpMintsOf(ACCOUNT_A, V2)], [6n]);
    assert.equal(s.lpMintsCursorFor(V), null);
  });
});
