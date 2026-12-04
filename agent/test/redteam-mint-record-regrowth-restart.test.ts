/**
 * Red team (triage verifier, RT-20261129-11 after e2cd4c8): the registered set grows every tick, so `scanRegistered`
 * starts over from discovery's held cursor every tick and never reaches the victim's mint.
 *
 * e2cd4c8 reads LpMinted past a held discovery cursor filtered to the registered accounts, resuming where the last read
 * of the SAME accounts stopped (`LpMintScanner.ahead`, in memory). When an account is added, it starts over from
 * `disc + 1`. Each tick it reads `ceil(window / chunkBlocks) x ceil(N / 64)` getLogs, oldest block first, inside one
 * per-tick budget (`dispatchDeadlineMs`, production 60 s, checked between chunks). Anyone can create an OilskinAccount
 * (permissionless factory; discovery registers it): the attacker
 *   1. holds discovery's cursor with one block of AccountCreated over the provider's cap (RT-20261127-8's model, K = 10,
 *      as 9afb70d), and has N accounts registered (here 1,280, created before the hold, so groups = 21);
 *   2. waits until the window past the held block is more than one tick reads (here 40,000 blocks ~ 22 h on Base);
 *   3. creates ONE new account per tick: every tick starts over from the held block, and the read never reaches the
 *      blocks the victim's unstaked open was minted in.
 * The record then never vouches (degrades correctly), but the real id is never "own" either: it is "possibly own" next to
 * the dust minted before it, in enumeration order -- a937e41's starvation, exactly.
 *
 * MODELLED: each eth_getLogs on the venue takes L = 250 ms (a fake clock: Date.now advances by L per venue read; the
 * watchdog runs on the real clock). Discovery's reads are not slowed (they run before the budget starts).
 * Production constants: dispatchDeadlineMs 60,000, discoveryChunkBlocks 2,000, maxValueProbes 24, LP_MINT_ACCOUNT_GROUP 64.
 *
 * Passing = the attack fails (the $50,000 unstaked own position closes in the first emergency transaction).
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
  dispatchDeadlineMs: 60_000, // the production default (config.ts)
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

const L_MS = 250; // MODELLED latency of one eth_getLogs on the venue
const ATTACKER_ACCOUNTS = 1_280; // registered before the hold: ceil((1 + 1,280 + growth) / 64) = 21 groups
const HELD = 150n; // the block of K + 1 AccountCreated (discovery's cursor holds at 149)
const HEAD = 40_150n; // ~22 h of 2 s blocks past the held block
const VICTIM_OPEN = 39_000n;

const realNow = Date.now.bind(Date);
let fakeOffset = 0;
function slowVenueReads(chain: MockChain): { venueReads: number } {
  const stats = { venueReads: 0 };
  const inner = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_getLogs") {
      const q = (args.params as { address?: string }[])[0]!;
      if (q.address && q.address.toLowerCase() === LP_VENUE_DIRECT_ADDR.toLowerCase()) {
        stats.venueReads += 1;
        fakeOffset += L_MS;
      }
    }
    return inner(args);
  };
  return stats;
}

async function scene(regrow: boolean) {
  fakeOffset = 0;
  Date.now = () => realNow() + fakeOffset;
  try {
    const chain = newMockChain();
    const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
    oil.install([ACCOUNT_A]);
    oil.poolPrices.set(POOL_DIRECT, SQRT_P);
    const cap = capGetLogs(chain, K);
    const slow = slowVenueReads(chain);
    const client = chain.publicClient();
    const store = new KeeperStore(join(dir, `s${++n}.json`));
    await store.open();
    const sink = memorySink();
    const log = new Logger(sink.sink, "warn");
    const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
    const discovery = new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: CHUNK, deadlineMs: 500 });
    const scanner = new LpMintScanner(client, LP_VENUE_DIRECT_ADDR, { chunkBlocks: CHUNK, deadlineMs: 500, accounts: () => store.listAccounts().map((a) => a.account) });
    const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 }, now: realNow });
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
    const attacker = (i: number) => getAddress(`0xa77a${i.toString(16).padStart(36, "0")}`) as Address;

    // Block 10: the victim's account; blocks 11..138: the attacker's 1,280 accounts (10 a block, never over the cap).
    chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 10n);
    for (let i = 0; i < ATTACKER_ACCOUNTS; i++) chain.emitAccountCreated(attacker(i), attacker(i), 11n + BigInt(Math.floor(i / 10)));
    chain.blockNumber = HELD - 1n;
    for (let t = 0; t < 3 && store.listAccounts().length < ATTACKER_ACCOUNTS + 1; t++) await tick();
    assert.equal(store.listAccounts().length, ATTACKER_ACCOUNTS + 1, "setup: the victim's and the attacker's accounts are registered");
    assert.equal(store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), HELD - 1n, "setup: the mint record has been read to the head");

    // Block 150: K + 1 throwaway accounts in one block — discovery passes it over and its cursor holds at 149.
    for (let i = 0; i < K + 1; i++) chain.emitAccountCreated(getAddress(`0x0e0e${i.toString(16).padStart(36, "0")}`) as Address, getAddress(`0xf100d${i.toString(16).padStart(35, "0")}`) as Address, HELD);

    // Block 39,000: 24 dust NPM positions sit ahead of the victim's open, which the venue could not stake.
    chain.blockNumber = VICTIM_OPEN;
    const npm: bigint[] = [];
    for (let i = 0; i < 24; i++) npm.push(1000n + BigInt(i));
    npm.push(REAL);
    for (const id of npm) oil.directStrangers.add(id);
    oil.defaultCloseYield = { usdc: 3n, other: 0n };
    oil.setCloseYield(REAL, REAL_VALUE, 0n);
    oil.setDirectPositions(ACCOUNT_A, npm.map((id) => ({ id, poolId: POOL_DIRECT })));
    oil.emitLpMinted(ACCOUNT_A, REAL, false);

    // Ticks at the head; when `regrow`, the attacker creates one more account before each (one account per tick).
    chain.blockNumber = HEAD;
    for (let t = 0; t < 6; t++) {
      chain.blockNumber += 5n;
      if (regrow) chain.emitAccountCreated(attacker(100_000 + t), attacker(100_000 + t), chain.blockNumber - 1n);
      await tick();
    }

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
    return { chain, oil, store, scanner, cap, slow, res, sink, discovery };
  } finally {
    Date.now = realNow;
  }
}

describe("RT-20261129-11 after e2cd4c8: a registered set that grows every tick restarts the past-discovery read (Passing = the attack fails)", () => {
  it("control: the same hold and window, no new account per tick — the read resumes, reaches the victim's mint, and the first emergency transaction closes it", async () => {
    const { oil, store, scanner, discovery, res } = await scene(false);
    assert.equal(store.cursor, HELD - 1n, "discovery's cursor is held");
    assert.deepEqual(discovery.passedOver(), [HELD]);
    assert.ok(store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL), "the record holds the real id");
    assert.equal(scanner.vouching(), true);
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(!oil.positions.get(ACCOUNT_A.toLowerCase())!.some((p) => p.id === REAL));
  });

  it("one new attacker account per tick: the first emergency transaction still closes the $50,000 position", async () => {
    const { oil, store, scanner, discovery, slow, res } = await scene(true);
    assert.equal(store.cursor, HELD - 1n, "discovery's cursor is held");
    assert.deepEqual(discovery.passedOver(), [HELD]);
    assert.equal(res.status, "SENT", JSON.stringify(res));
    const left = oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id);
    assert.ok(
      !left.includes(REAL),
      `registered ${store.listAccounts().length}; the record holds the real id: ${store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL)}; ` +
        `vouching=${scanner.vouching()}; venue reads ${slow.venueReads}; the emergency closed ${25 - left.length} dust ids and left the $50,000 position open`
    );
  });
});
