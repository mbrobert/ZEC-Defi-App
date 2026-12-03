/**
 * Red team vs 8124add (Next up 32): the "own first" order only knows the direct venue's STAKED ids. A position the
 * account opened but the venue could not stake (`SlipstreamLpVenue._stake` returns false when the gauge is not
 * activated or its emissionCap is 0 — Aero's Safe moves that with no timelock — or when the deposit reverts, item 73)
 * is an NPM token held by the account: on chain it is indistinguishable from a stranger's dust, `positionRange` says
 * "not staked", and it is ranked by probed value with the dust.
 *
 * Attack: watch the factory for new accounts (anyone may even create one for any owner) and mint 24 same-pool dust
 * positions worth a few units each to the account BEFORE its first LP open, so ERC-721 enumeration lists them ahead of
 * the real position. The keeper's 24-probe budget is spent on the dust (each probes positive), the real position stays
 * unprobed (rank -1), and the capped last resort closes 18 dust. ERC721Enumerable's swap-and-pop moves the tail into
 * the vacated front slots, so the real position keeps its index; 36 more dust in the tail and the Base keeper's three
 * sends of the episode (1 + maxRungRefires 2, no last-resort exception on Base) never reach it.
 *
 * Passing = the attack fails (the real position closes in the first emergency transaction / within the episode).
 */
import { describe, it, before, after } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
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
const REAL_VALUE = 50_000_000_000n; // $50,000
const CFG = {
  deadlineMs: 500,
  bandToleranceBps: 100,
  bandMaxToleranceBps: 500,
  txDeadlineS: 120,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  swapMaxSlippageBps: 100,
  maxValueProbes: 24, // the production default (config.ts)
  grantExpiryWarnS: 7 * 86_400,
};
const MAX_RUNG_REFIRES = 2; // the production default (config.ts); healthMonitor.reArmIneffective has no last-resort exception on Base

let dir = "";
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "rt11-reissue-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function record(seq: number, action = "emergency-unwind", rung = "emergency"): DispatchRecord {
  const now = "2026-09-05T01:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:${seq}:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq, action, rung, hf: 1.0, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
}

async function rig() {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.0));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL_DIRECT, SQRT_P);
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  // RE-ISSUE (setup only): the venue's mint record, as production wires it (keeper.ts ownMints + healthMonitor.readLpMints)
  const store = new KeeperStore(join(dir, `s${++n}.json`));
  await store.open();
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
  const valuation = async () => {
    const ctx = await reader.readReserveContexts();
    const snap = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
    const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  const scanner = new LpMintScanner(client, LP_VENUE_DIRECT_ADDR, { chunkBlocks: 2000, deadlineMs: 500 });
  const readRecord = async () => {
    const from = (store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR) ?? -1n) + 1n;
    if (from <= chain.blockNumber) await scanner.scan(from, chain.blockNumber, (m, last) => store.recordLpMints(LP_VENUE_DIRECT_ADDR, m, last));
  };
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  return { chain, oil, dispatcher, valuation, sink, store, readRecord };
}

/**
 * The account's NPM holdings in ERC721Enumerable order: `ahead` dust minted before the real open, the real
 * position (never staked: positionRange says false, exactly like a stranger's), then `tail` dust.
 */
function seed(oil: MockOilskin, ahead: number, tail: number): bigint[] {
  const npm: bigint[] = [];
  for (let i = 0; i < ahead; i++) npm.push(1000n + BigInt(i));
  npm.push(REAL);
  for (let i = 0; i < tail; i++) npm.push(5000n + BigInt(i));
  for (const id of npm) oil.directStrangers.add(id); // REAL too: an unstaked own position reads exactly like this
  oil.defaultCloseYield = { usdc: 3n, other: 0n }; // each dust id is worth 3 USDC units: every probe is positive
  oil.setCloseYield(REAL, REAL_VALUE, 0n);
  oil.setDirectPositions(ACCOUNT_A, npm.map((id) => ({ id, poolId: POOL_DIRECT })));
  oil.emitLpMinted(ACCOUNT_A, REAL, false); // RE-ISSUE (setup only): the venue's open emitted its mint log, staked = false
  return npm;
}

/** ERC721Enumerable._removeTokenFromOwnerEnumeration: the last token moves into the removed slot. */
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

describe("red team vs 8124add: an own position the venue could not stake is starved by pre-seeded dust (Passing = the attack fails)", () => {
  it("24 dust minted before the open: the first emergency transaction closes the $50,000 position", async () => {
    const r = await rig();
    seed(r.oil, 24, 0);
    await r.readRecord(); // RE-ISSUE (setup only): the keeper read the record (end of the previous tick)
    const res = await r.dispatcher.dispatch({ record: record(1), valuation: await r.valuation() });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    const left = r.oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id);
    assert.ok(
      !left.includes(REAL),
      `the emergency transaction closed ${25 - left.length} ids, all of them a stranger's 3-unit dust; the account's own $50,000 position ` +
        `(never staked, so not 'own') was left open behind 24 positive-probed dust ids. Before 8124add this 25-id close was one transaction that included it.`
    );
  });

  it("24 ahead + 36 in the tail (60 dust, ~$1 of gas): within the Base episode's 1 + maxRungRefires sends the real position closes", async () => {
    const r = await rig();
    let npm = seed(r.oil, 24, 36);
    await r.readRecord(); // RE-ISSUE (setup only): the keeper read the record (end of the previous tick)
    let closedReal = false;
    for (let send = 1; send <= 1 + MAX_RUNG_REFIRES; send++) {
      const before = new Set(r.oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id));
      const res = await r.dispatcher.dispatch({ record: record(send), valuation: await r.valuation() });
      assert.equal(res.status, "SENT", `send ${send}: ${JSON.stringify(res)}`);
      const after = new Set(r.oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id));
      const closed = npm.filter((id) => before.has(id) && !after.has(id)); // ascending index = the tx's stable order
      if (closed.includes(REAL)) {
        closedReal = true;
        break;
      }
      npm = swapAndPop(npm, closed);
      r.oil.setDirectPositions(ACCOUNT_A, npm.map((id) => ({ id, poolId: POOL_DIRECT })));
    }
    assert.ok(
      closedReal,
      `after ${1 + MAX_RUNG_REFIRES} capped emergency sends (the whole Base budget for the episode) the $50,000 position is still open ` +
        `(${npm.length - 1} dust left): swap-and-pop refilled the slots ahead of it from the tail, so it was never probed`
    );
  });

  for (const [action, rung] of [["repay", "repay"], ["derisk", "derisk"], ["emergency-unwind", "emergency"]] as const) {
    it(`${action}: 42 dust ahead (24 probed positive, 18 past the probe budget) — the rung's first transaction closes the $50,000 position`, async () => {
      const r = await rig();
      seed(r.oil, 42, 200);
    await r.readRecord(); // RE-ISSUE (setup only): the keeper read the record (end of the previous tick)
      const res = await r.dispatcher.dispatch({ record: record(1, action, rung), valuation: await r.valuation() });
      assert.equal(res.status, "SENT", JSON.stringify(res));
      const left = r.oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id);
      assert.ok(!left.includes(REAL), `${action}: closed ${243 - left.length} dust ids and left the account's own $50,000 position open`);
    });
  }

  it("control: the same pad with the position STAKED (the venue's own record) closes it first — the gap is the unstaked case only", async () => {
    const r = await rig();
    seed(r.oil, 42, 200);
    await r.readRecord(); // RE-ISSUE (setup only): the keeper read the record (end of the previous tick)
    r.oil.directStrangers.delete(REAL); // staked: listed in the record prefix and positionRange says staked
    const res = await r.dispatcher.dispatch({ record: record(1), valuation: await r.valuation() });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(!r.oil.positions.get(ACCOUNT_A.toLowerCase())!.some((p) => p.id === REAL));
  });
});
