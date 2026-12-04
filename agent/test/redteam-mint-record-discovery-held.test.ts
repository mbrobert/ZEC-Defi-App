/**
 * Red team (triage verifier) vs fe863e4 — RT-20261129-11, a fourth bypass: the mint record never reads past DISCOVERY's
 * cursor (`HealthMonitor.readLpMints`, `to = min(store.cursor, head)`; review F1 of 26b2ec5), and an outsider can hold
 * discovery's cursor for good with one block of AccountCreated logs over the provider's cap (RT-20261127-8, still Open;
 * its planned fix, Next up 68, bisects to the block and keeps the cursor there with an escalation — "a skipped account is
 * never protected"). Then no registered account's later mint is ever recorded, so an unstaked own position minted after
 * that block is not "own" and sorts behind dust exactly as in a937e41 — the -11 fixes' scanner (held blocks, set-aside
 * flooders, committed progress) is never even called: `from > to` returns before `scan`, and the scanner keeps
 * vouching from its last whole read.
 *
 * Everything runs through the production pieces: HealthMonitor ticks (discovery + readLpMints, LpMintScanner wired with
 * `accounts` as keeper.ts does) and KeeperDispatcher with keeper.ts's `ownMints` (ids, through, incompleteFrom, vouching).
 * The provider cap is MODELLED (K = 10 logs per getLogs, RT-20261127-8's model, as every earlier -11 proof used).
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

async function scene(flood: boolean) {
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

  // Block 150: the attacker creates 11 throwaway accounts in one block (the factory is permissionless).
  if (flood) for (let i = 0; i < K + 1; i++) chain.emitAccountCreated(getAddress(`0x0e0e${i.toString(16).padStart(36, "0")}`) as Address, getAddress(`0xf100d${i.toString(16).padStart(35, "0")}`) as Address, 150n);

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
  return { chain, oil, store, scanner, cap, res, sink };
}

describe("bypass of fe863e4 (RT-20261129-11): a held DISCOVERY cursor freezes the mint record (Passing = the attack fails)", () => {
  it("control: no account flood — the record holds the real id and the first emergency transaction closes it", async () => {
    const { oil, store, cap, res } = await scene(false);
    assert.equal(cap.refused.length, 0);
    assert.ok(store.lpMintsOf(ACCOUNT_A, LP_VENUE_DIRECT_ADDR).has(REAL));
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.ok(!oil.positions.get(ACCOUNT_A.toLowerCase())!.some((p) => p.id === REAL));
  });

  it("11 AccountCreated in one block (cap 10), then the victim's unstaked open: the first emergency transaction still closes the $50,000 position", async () => {
    const { oil, store, scanner, cap, res } = await scene(true);
    assert.ok(cap.refused.length > 0, "the flooded discovery window was refused");
    assert.equal(res.status, "SENT", JSON.stringify(res));
    const left = oil.positions.get(ACCOUNT_A.toLowerCase())!.map((p) => p.id);
    assert.ok(
      !left.includes(REAL),
      `discovery's cursor is held at ${store.cursor} and the mint record at ${store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR)} (head 3000; ` +
        `scanner vouching=${scanner.vouching()}, passed over ${JSON.stringify(scanner.passedOver().map(String))}), so the real id is not 'own'; ` +
        `the emergency closed ${25 - left.length} dust ids and left the $50,000 position open`
    );
  });
});
