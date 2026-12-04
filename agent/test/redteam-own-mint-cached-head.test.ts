/**
 * Red team (triage verifier, RT-20261129-11 after 01117c0): the dispatch's own-mint read takes its head from viem's
 * block-number cache, so an open in the block after a cached head is a vouched stranger's in that dispatch.
 *
 * 01117c0 `KeeperDispatcher.ownMintsSince` reads the head with `client.getBlockNumber()` and no `cacheTime`, so viem
 * returns a head up to `client.cacheTime` old (the client's pollingInterval: 1,000 ms for viem's `base` chain, whose
 * blockTime is 2,000; 4,000 ms here, the mock client has no chain). Every other head read in the keeper passes
 * `cacheTime: 0` (`AaveReader.blockNumber`, services/chain.ts) — and that read also WRITES the cache. `positionsOf` is
 * read at `latest` BEFORE the head, so an id minted in a block after the cached head is enumerated but not in the
 * own-mint read; the read is "complete", `wholeToCoverage()` is true, so the record vouches and the account's real
 * unstaked id is marked `stranger`: probed last and counted as nothing. Not attacker-timed: the user's own open must
 * land within one cache period of the head the cache holds; one dispatch only (the next re-reads).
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

const L_MS = 1_000; // MODELLED latency of one eth_getLogs on the venue
const SMALL_N = 64; // one group: the hold scene, small
const HELD = 500n; // the block of K + 1 AccountCreated (discovery's cursor holds at 499)
const VICTIM_CREATED = 600n;
const VICTIM_OPEN = 700n;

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

async function scene(attackers: number, lateOpen = false, warmCache = false) {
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

    // Blocks 11..: the attacker's accounts, 10 a block (never over the cap), registered before the hold.
    for (let i = 0; i < attackers; i++) chain.emitAccountCreated(attacker(i), attacker(i), 11n + BigInt(Math.floor(i / 10)));
    chain.blockNumber = HELD - 1n;
    for (let t = 0; t < 3 && store.listAccounts().length < attackers; t++) await tick();
    assert.equal(store.listAccounts().length, attackers, "setup: the attacker's accounts are registered");
    assert.equal(store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), HELD - 1n, "setup: the mint record has been read to the head");

    // Block 500: K + 1 throwaway accounts in one block — discovery passes it over and its cursor holds at 499.
    for (let i = 0; i < K + 1; i++) chain.emitAccountCreated(getAddress(`0x0e0e${i.toString(16).padStart(36, "0")}`) as Address, getAddress(`0xf100d${i.toString(16).padStart(35, "0")}`) as Address, HELD);
    // One tick at block 550: the attacker cohort is read past the held cursor to the head (its mark moves to 550).
    chain.blockNumber = 550n;
    await tick();

    // Block 600: the victim creates its account (an honest user arriving during the hold); discovery registers it.
    chain.emitAccountCreated(OWNER_A, ACCOUNT_A, VICTIM_CREATED);
    chain.blockNumber = 650n;
    await tick();
    assert.ok(store.listAccounts().some((a) => a.account.toLowerCase() === ACCOUNT_A.toLowerCase()), "setup: the victim is registered");

    const open = () => {
      // 24 dust NPM positions sit ahead of the victim's open, which the venue could not stake.
      const npm: bigint[] = [];
      for (let i = 0; i < 24; i++) npm.push(1000n + BigInt(i));
      npm.push(REAL);
      for (const id of npm) oil.directStrangers.add(id);
      oil.defaultCloseYield = { usdc: 3n, other: 0n };
      oil.setCloseYield(REAL, REAL_VALUE, 0n);
      oil.setDirectPositions(ACCOUNT_A, npm.map((id) => ({ id, poolId: POOL_DIRECT })));
      oil.emitLpMinted(ACCOUNT_A, REAL, false);
    };
    chain.blockNumber = VICTIM_OPEN;
    if (!lateOpen) open();

    // Ticks at the head (the attacker does nothing more).
    for (let t = 0; t < 6; t++) {
      chain.blockNumber += 5n;
      await tick();
    }
    if (lateOpen) {
      // OBSERVATION: the open lands in the blocks between the last tick's read and the next tick's dispatch; the next
      // tick notes its head (healthMonitor.tick → noteHead) and dispatches before its own read of the record.
      chain.blockNumber += 5n;
      scanner.noteHead(chain.blockNumber);
      // A head read just before (the monitor's own, cacheTime 0) fills viem's block-number cache at this head.
      // (The scene's fake clock is moved back to real time first: viem dates its cache entry with `new Date()`.)
      fakeOffset = 0;
      if (warmCache) await client.getBlockNumber({ cacheTime: 0 });
      chain.blockNumber += 1n;
      open();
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
        wholeToCoverage: () => scanner.wholeToCoverage(),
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

describe("RT-20261129-11 after 01117c0: the own-mint read's cached head (Passing = the attack fails)", () => {
  it("control: an open in the block after the tick's head, no cached head — the own-mint read names it and the first emergency transaction closes it", async () => {
    const { oil, res } = await scene(SMALL_N, true, false);
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(!oil.positions.get(ACCOUNT_A.toLowerCase())!.some((p) => p.id === REAL));
  });

  it("the same open with the head cached one block earlier: the first emergency transaction still closes the $50,000 position", async () => {
    const { oil, scanner, store, res } = await scene(SMALL_N, true, true);
    const left = oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id);
    assert.ok(
      !left.includes(REAL),
      `the record holds the real id: ${store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL)}; vouching=${scanner.vouching()} wholeToCoverage=${scanner.wholeToCoverage()}; status ${res.status}; the emergency closed ${25 - left.length} ids and left the $50,000 position open`
    );
  });
});
