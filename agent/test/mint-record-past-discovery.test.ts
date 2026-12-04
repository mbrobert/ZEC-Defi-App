/**
 * RT-20261129-11, triage bypass 4 — the fix's two ends, each without the other's help:
 *  (1) past discovery's cursor the mint record reads `LpMinted` filtered to the accounts already registered, so a
 *      discovery that is held (here: its scan always fails) no longer freezes their record;
 *  (2) a record that lags the head by more than a tick does not vouch (`LpMintScanner.vouching`), with a warn.
 * The scene is the bypass proof's (redteam-mint-record-discovery-held.test.ts @ 9afb70d), with discovery held by a
 * failing scan instead of a flood, so the discovery pass-over plays no part.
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
import { GRANT_SELECTORS, accountCreatedEvent } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { LpMintScanner } from "../src/services/lpMints.js";
import { KeeperStore, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL_DIRECT = ("0x" + "0".repeat(24) + "d1".repeat(20)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const REAL = 7n;
const REAL_VALUE = 50_000_000_000n; // $50,000
const K = 10; // the modelled provider's per-response log cap (RT-20261127-8's model)
const CHUNK = 2_000; // production default discoveryChunkBlocks (config.ts); keeper.ts uses it for the mint scanner too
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
const MONITOR: MonitorConfig = {
  concurrency: 2,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: 0n,
  unknownEscalationStreak: 2,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 5_000,
  maxRecordStalls: 3,
  maxRungRefires: 2,
  clockDriftMaxS: 120,
};

let dir = "";
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "rt11-disc-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A provider that refuses any getLogs whose result (same address, any topics) would exceed `cap` logs. */
function capGetLogs(chain: MockChain, cap: number): { refused: string[] } {
  const refused: string[] = [];
  const inner = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      const q = (args.params as { address?: string; fromBlock: `0x${string}`; toBlock: `0x${string}` }[])[0]!;
      const from = BigInt(q.fromBlock);
      const to = BigInt(q.toBlock);
      const cnt = chain.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to && (!q.address || l.address.toLowerCase() === q.address.toLowerCase())).length;
      if (cnt > cap) {
        refused.push(`${q.address}:${from}-${to}`);
        throw Object.assign(new Error(`query returned more than ${cap} results`), { code: -32005 });
      }
    }
    return inner(args);
  };
  return { refused };
}

class IdleDispatcher implements Dispatcher {
  async dispatch(_i: DispatchIntent): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as `0x${string}` };
  }
  async confirm(r: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: r.txHash! };
  }
}

function record(seq: number): DispatchRecord {
  const now = "2026-09-05T01:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:${seq}:emergency-unwind`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq, action: "emergency-unwind", rung: "emergency", hf: 1.0, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
}

async function scene(opts: { aheadRefused: boolean }) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL_DIRECT, SQRT_P);
  const cap = capGetLogs(chain, K);
  const client = chain.publicClient();
  const store = new KeeperStore(join(dir, `s${++n}.json`));
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "debug");
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const discovery = new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: CHUNK, deadlineMs: 500 });
  // As keeper.ts wires it: the record's filtered re-read names the store's registered accounts.
  const scanner = new LpMintScanner(client, LP_VENUE_DIRECT_ADDR, { chunkBlocks: CHUNK, deadlineMs: 500, accounts: () => store.listAccounts().map((a) => a.account) });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new HealthMonitor({
    reader,
    discovery,
    lpMints: scanner,
    store,
    ladder: HF_LADDER,
    entryHf: null,
    dispatcher: new IdleDispatcher(),
    log,
    config: MONITOR,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: () => undefined,
    onFatal: () => undefined,
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const tick = () => monitor.tick(watchdog.beginTick());

  // Block 10: the victim's account is created; the keeper registers it and reads the (empty) mint record to the head.
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 10n);
  chain.blockNumber = 100n;
  await tick();
  assert.equal(store.listAccounts().length, 1, "setup: the victim's account is registered");
  assert.equal(store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), 100n, "setup: the mint record has been read to the head");

  // From here discovery is held: every scan fails before it reads anything (the cursor stays at 100).
  discovery.scan = async () => {
    throw new Error("mock: discovery held");
  };
  // The mint record's filtered reads past discovery's cursor are refused when asked (a node refusing topic filters).
  if (opts.aheadRefused) {
    const inner = chain.request.bind(chain);
    chain.request = async (args: { method: string; params?: unknown }) => {
      if (args.method === "eth_getLogs") {
        const q = (args.params as { address?: string; topics?: unknown[]; fromBlock: `0x${string}` }[])[0]!;
        if (q.address?.toLowerCase() === LP_VENUE_DIRECT_ADDR.toLowerCase() && Array.isArray(q.topics) && q.topics[1] != null && BigInt(q.fromBlock) > 100n)
          throw Object.assign(new Error("mock: filtered read refused"), { code: -32005 });
      }
      return inner(args);
    };
  }

  // Block 200: 24 dust NPM positions were minted to the account before its open; the venue could not stake the open.
  chain.blockNumber = 200n;
  const npm: bigint[] = [];
  for (let i = 0; i < 24; i++) npm.push(1000n + BigInt(i));
  npm.push(REAL);
  for (const id of npm) oil.directStrangers.add(id);
  oil.defaultCloseYield = { usdc: 3n, other: 0n };
  oil.setCloseYield(REAL, REAL_VALUE, 0n);
  oil.setDirectPositions(ACCOUNT_A, npm.map((id) => ({ id, poolId: POOL_DIRECT })));
  oil.emitLpMinted(ACCOUNT_A, REAL, false); // the venue's mint log for the victim's own open, staked = false

  // Hours of ticks later (five here), the head at 3,000.
  chain.blockNumber = 3_000n;
  for (let t = 0; t < 5; t++) await tick();

  const wasVouching = scanner.vouching();
  // The price falls: the emergency rung, through the production dispatcher wired as keeper.ts wires it.
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.0));
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const dispatcher = new KeeperDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    router: ROUTER,
    lpVenue: LP_VENUE,
    lpVenueDirect: LP_VENUE_DIRECT_ADDR,
    ownMints: {
      ids: (a) => store.lpMintsOf(a, LP_VENUE_DIRECT_ADDR),
      through: () => store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR),
      incompleteFrom: (a) => store.lpMintsIncompleteFrom(a, LP_VENUE_DIRECT_ADDR),
      vouching: () => scanner.vouching(),
    },
    usdc: USDC,
    reader,
    venues: null,
    ladder: HF_LADDER,
    log,
    config: CFG,
    now: () => new Date(Number(chain.nowS) * 1000),
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const ctx = await reader.readReserveContexts();
  const snap = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
  const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
  if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
  const res = await dispatcher.dispatch({ record: record(1), valuation: v });
  return { chain, oil, store, scanner, cap, res, sink, wasVouching };
}

describe("RT-20261129-11, triage bypass 4: the mint record does not wait for a held discovery cursor", () => {
  it("(1) discovery held at block 100: the victim's unstaked open at block 200 is still recorded as its own, the record vouches, and the first emergency transaction closes it", async () => {
    const { oil, store, res, wasVouching } = await scene({ aheadRefused: false });
    assert.equal(store.cursor, 100n, "discovery's cursor is held");
    assert.equal(store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), 100n, "the record's own cursor never passes discovery's");
    assert.ok(store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL), "the filtered read past discovery's cursor recorded the registered account's mint");
    assert.equal(wasVouching, true, "it covers the head for every registered account");
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(!oil.positions.get(ACCOUNT_A.toLowerCase())!.some((p) => p.id === REAL));
  });

  it("(2) discovery held and the filtered reads refused: the record lags the head, so it does not vouch, and the lag is warned", async () => {
    const { store, sink, wasVouching } = await scene({ aheadRefused: true });
    assert.equal(store.cursor, 100n);
    assert.ok(!store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL), "setup: the mint is not recorded");
    assert.equal(wasVouching, false, "a record that lags the head never vouches");
    assert.ok(sink.lines.some((l) => l.includes("vouch")), "the lag is said");
  });
});

describe("LpMintScanner.vouching follows coverage against the current tick's head (triage bypass 6)", () => {
  it("vouches only while coverage reaches the head this tick plans against; again once caught up; never after a read that threw", async () => {
    const chain = newMockChain();
    const scanner = new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, { chunkBlocks: CHUNK, deadlineMs: 500 });
    chain.blockNumber = 100n;
    await scanner.scan(0n, 100n, async () => undefined);
    scanner.noteHead(100n);
    scanner.noteCoverage(100n);
    assert.equal(scanner.vouching(), true);
    scanner.noteHead(110n); // the next tick starts: the record has not read blocks 101-110 yet
    assert.equal(scanner.vouching(), false);
    assert.equal(scanner.lagging(110n), true);
    scanner.noteCoverage(110n);
    assert.equal(scanner.vouching(), true);
    scanner.noteHead(105n); // a head that goes backwards changes nothing
    assert.equal(scanner.vouching(), true);
    scanner.noteCoverage(null); // a read that threw
    assert.equal(scanner.vouching(), false);
  });
});

describe("RT-20261129-11, triage bypass 5: past discovery's cursor each account resumes from its own mark", () => {
  it("a new account starts at discovery's cursor; the accounts read before resume where they stopped; the furthest behind is read first", async () => {
    const chain = newMockChain();
    const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
    oil.install([ACCOUNT_A]);
    const reads: { from: bigint; to: bigint; accounts: number }[] = [];
    const inner = chain.request.bind(chain);
    chain.request = async (args: { method: string; params?: unknown }) => {
      if (args.method === "eth_getLogs") {
        const q = (args.params as { address?: string; topics?: unknown[]; fromBlock: `0x${string}`; toBlock: `0x${string}` }[])[0]!;
        if (q.address?.toLowerCase() === LP_VENUE_DIRECT_ADDR.toLowerCase()) {
          const t1 = q.topics?.[1];
          reads.push({ from: BigInt(q.fromBlock), to: BigInt(q.toBlock), accounts: Array.isArray(t1) ? t1.length : t1 ? 1 : 0 });
        }
      }
      return inner(args);
    };
    const scanner = new LpMintScanner(chain.publicClient(), LP_VENUE_DIRECT_ADDR, { chunkBlocks: 1_000, deadlineMs: 500 });
    const newcomer = getAddress("0x" + "ab".repeat(20)) as Address;
    const ids: bigint[] = [];
    const onMints = async (m: { id: bigint }[]) => void ids.push(...m.map((x) => x.id));
    // Tick 1: ACCOUNT_A read past discovery's cursor (100) to 3,100.
    let r = await scanner.scanRegistered(101n, 3_100n, [ACCOUNT_A], onMints);
    assert.equal(r.through, 3_100n);
    // Tick 2: a new account is registered; the head is 3,600. ACCOUNT_A reads only 3,101-3,600; the newcomer from 101.
    chain.blockNumber = 3_600n;
    oil.emitLpMinted(ACCOUNT_A, REAL, false);
    reads.length = 0;
    r = await scanner.scanRegistered(101n, 3_600n, [ACCOUNT_A, newcomer], onMints);
    assert.equal(r.through, 3_600n);
    // Triage bypass 6: the account furthest behind (the newcomer, from discovery's cursor) is read first; the account read
    // before resumes from its own mark, never from discovery's cursor.
    assert.equal(reads[0]!.from, 101n, "the newcomer is read first, from discovery's cursor");
    assert.deepEqual(reads.at(-1), { from: 3_101n, to: 3_600n, accounts: 1 }, "the account read before resumes from its own mark");
    assert.equal(reads.filter((x) => x.from <= 3_100n && x.to >= 3_101n).length, 0, "no window spans the old mark");
    assert.ok(ids.includes(REAL));
    // Triage bypass 6: a tick whose budget is spent still reads one window of the cohort furthest behind, so coverage
    // rises every tick.
    r = await scanner.scanRegistered(101n, 6_000n, [ACCOUNT_A, newcomer], onMints, undefined, 0);
    assert.equal(r.through, 4_600n);
    r = await scanner.scanRegistered(101n, 6_000n, [ACCOUNT_A, newcomer], onMints, undefined, 0);
    assert.equal(r.through, 5_600n);
  });
});
