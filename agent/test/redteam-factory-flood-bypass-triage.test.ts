// Red-team bypass probe (triage 2026-12-02) — RT-20261124-18 after d7b1588 / 7473cb3 / b41a804.
//
// The fix makes a debt-free account COLD (16 a tick) unless its last valuation was UNKNOWN. Item 111 kept a
// debt-free account out of UNKNOWN for a donated Morpho collateral; the Aave pool path (valuation.ts G2) still
// fails a debt-free account closed when a TRACKED reserve it holds as collateral has a price fault. Aave's
// supply(onBehalfOf) lets anyone put a few wei of WETH on every minted account (first supply turns collateral on).
// When WETH's Chainlink and Aave prices part by more than oracleDeviationBps (a depeg / an oracle incident), every
// minted account goes UNKNOWN, hence HOT, every tick, and the per-tick work grows with the flood again, interleaved
// with the real accounts that still need protecting (a cbBTC user here).
//
// (original header follows)
// Red-team proof — finding RT-20261124-18 (factory flood starves the keeper).
//
// Attacker: an outsider with only gas. OilskinAccountFactory.createAccount(owner)
// takes any owner, so a loop contract mints K accounts for made-up owners, each
// emitting AccountCreated. The keeper's HealthMonitor registers every one (one
// whole-store write each), then values and bookkeeps every one on EVERY tick
// (several RPC reads + one whole-store write each, even for NO_DEBT accounts
// whose state did not change). The per-tick cost grows with K forever.
//
// Passing = the attack fails: the keeper's per-tick store writes and RPC reads
// stay bounded whatever K is, while the real account's rung still fires.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeFunctionResult, getAddress, parseUnits } from "viem";
import { ladderFor } from "@zyo/shared";
/**
 * The 1.25 floor's ladder (warn < 1.23) these fixtures at HF 1.22 were written for; the shared default is the 1.13
 * floor's since Next up 89. A setup value only.
 */
const LADDER_125 = ladderFor(1.25);
import { accountCreatedEvent, strategyRouterAbi } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { RouterEntryHfReader } from "../src/services/entryHf.js";
import { KeeperStore, emptyState, type DispatchRecord, type StoreState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, WETH, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

/** The real KeeperStore with its disk I/O stubbed out (the test writes no files). */
type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore {
  constructor() {
    super("/redteam-in-memory/store.json");
    const self = this as unknown as StoreInternals;
    self.assertLockOurs = async () => {};
    self.persist = async () => {};
  }
  override async open(): Promise<void> {
    const self = this as unknown as StoreInternals;
    self.state = emptyState();
    self.locked = true;
  }
  override async close(): Promise<void> {
    (this as unknown as StoreInternals).locked = false;
  }
}

/** Counts every whole-store write (each mutate() serialises, validates, writes, fsyncs, copies .bak). */
class CountingStore extends MemoryStore {
  writes = 0;
  override mutate<T>(fn: (s: StoreState<Address, `0x${string}`>) => T): Promise<T> {
    this.writes += 1;
    return super.mutate(fn);
  }
}

/** Recording dispatcher (copied minimum from healthMonitor.test.ts). */
class FakeDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as `0x${string}` };
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

const CONFIG: MonitorConfig = {
  concurrency: 4,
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

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
function mockRouter(chain: MockChain): void {
  chain.contracts.set(ROUTER.toLowerCase(), (data) => {
    const { functionName } = decodeFunctionData({ abi: strategyRouterAbi, data });
    if (functionName !== "entryHfWad") throw new Error(`mock router: ${functionName} not mocked`);
    return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: parseUnits("0", 18) });
  });
}

/** Critical/warn events the monitor delivered (bypass probe). */
const alerts = { n: 0 };
let steadyAlerts = 0;
const spamAccount = (i: number) => getAddress("0x5a" + i.toString(16).padStart(38, "0")) as Address;
const spamOwner = (i: number) => getAddress("0xbad" + i.toString(16).padStart(37, "0")) as Address;

interface FloodResult {
  /** Store writes during the tick that discovers the flood. */
  discoveryTickWrites: number;
  /** Store writes during the next, steady-state tick (no new logs, nothing changed). */
  steadyTickWrites: number;
  /** RPC requests the steady-state tick made. */
  steadyTickRpc: number;
  /** Did the real account's first rung reach the dispatcher in the discovery tick? */
  realRungDispatched: boolean;
  registered: number;
}

/** One keeper with ACCOUNT_A under the first rung plus K attacker-minted accounts. */
async function flood(K: number, dust = false, wethFault = false): Promise<FloodResult> {
  const chain = newMockChain();
  mockRouter(chain);
  const store = new CountingStore();
  await store.open();
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 5_000 });
  const discovery = new AccountDiscovery(client, {
    factory: FACTORY,
    event: accountCreatedEvent,
    argNames: { owner: "owner", account: "account" },
    chunkBlocks: 2000,
    deadlineMs: 5_000,
  });
  const dispatcher = new FakeDispatcher();
  const sink = memorySink();
  const watchdog = new ProgressWatchdog({ stallMs: 60_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new HealthMonitor({
    reader,
    discovery,
    store,
    ladder: LADDER_125,
    entryHf: new RouterEntryHfReader(client, ROUTER, { deadlineMs: 5_000 }),
    dispatcher,
    log: new Logger(sink.sink, "error"),
    config: CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: () => {},
    onFatal: () => {},
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => { alerts.n += 1; return { personReached: true }; } },
  });

  // The real user: a cbBTC position just under the first rung (floor ladder 1.23).
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.22));
  // The attacker: K accounts for made-up owners, no position, no grant.
  for (let i = 1; i <= K; i++) chain.emitAccountCreated(spamOwner(i), spamAccount(i), 2n);
  // Bypass knobs: a few wei of WETH supplied onBehalfOf each minted account (collateral on, no debt) ...
  if (dust) for (let i = 1; i <= K; i++) chain.setPosition(spamAccount(i), { collateral: [{ asset: WETH, amount: 1_000n }], debt: [] });
  // ... and a market-wide WETH price fault: Chainlink 5 % below Aave's price (> oracleDeviationBps 300).
  if (wethFault) {
    const r = chain.reserves.get(WETH.toLowerCase())!;
    r.chainlink = { ...r.chainlink!, answer: (r.aavePrice * 95n) / 100n };
  }

  const w0 = store.writes;
  await monitor.tick(watchdog.beginTick());
  const discoveryTickWrites = store.writes - w0;
  const realRungDispatched = dispatcher.calls.some((c) => c.record.key.startsWith(ACCOUNT_A.toLowerCase() + ":"));
  const registered = store.listAccounts().length;

  // Steady state: nothing new on chain, nothing changed for any account.
  const w1 = store.writes;
  const rpc1 = chain.calls.length;
  let rpcRequests = 0;
  const origRequest = chain.request.bind(chain);
  chain.request = (async (args: { method: string; params?: unknown }) => {
    rpcRequests += 1;
    return origRequest(args);
  }) as typeof chain.request;
  await monitor.tick(watchdog.beginTick());
  const steadyTickWrites = store.writes - w1;
  const steadyTickRpc = Math.max(rpcRequests, chain.calls.length - rpc1);
  const a0 = alerts.n;
  await monitor.tick(watchdog.beginTick());
  steadyAlerts = alerts.n - a0;
  await store.close();
  return { discoveryTickWrites, steadyTickWrites, steadyTickRpc, realRungDispatched, registered };
}

describe("RT-20261124-18 bypass — donated tracked collateral + a WETH price fault makes the flood hot again", () => {
  it("control: dust alone (no price fault) stays cold — the d7b1588 bound holds", async () => {
    const base = await flood(0, true, false);
    const small = await flood(150, true, false);
    const big = await flood(300, true, false);
    console.log("[control]", JSON.stringify({ base: base.steadyTickRpc, small: small.steadyTickRpc, big: big.steadyTickRpc }));
    const SLACK = 10;
    assert.ok(big.realRungDispatched);
    assert.ok(big.steadyTickRpc - small.steadyTickRpc <= Math.max(SLACK * 5, small.steadyTickRpc - base.steadyTickRpc) / 2);
  });
  it("control: the price fault alone (no dust on the minted accounts) stays cold", async () => {
    const base = await flood(0, false, true);
    const small = await flood(150, false, true);
    const big = await flood(300, false, true);
    console.log("[control fault]", JSON.stringify({ base: base.steadyTickRpc, small: small.steadyTickRpc, big: big.steadyTickRpc }));
    const SLACK = 10;
    assert.ok(big.realRungDispatched);
    assert.ok(big.steadyTickRpc - small.steadyTickRpc <= Math.max(SLACK * 5, small.steadyTickRpc - base.steadyTickRpc) / 2);
  });
  it("attack: dust + a WETH price fault — steady-tick RPC must stay bounded (the original proof's outcome 4)", async () => {
    const base = await flood(0, true, true);
    const small = await flood(150, true, true);
    const big = await flood(300, true, true);
    console.log("[attack]", JSON.stringify({ base: base.steadyTickRpc, small: small.steadyTickRpc, big: big.steadyTickRpc, bigWrites: big.steadyTickWrites, bigAlertsNextQuietTick: steadyAlerts }));
    assert.ok(big.realRungDispatched, "harness: the real cbBTC account still fires");
    const SLACK = 10;
    assert.ok(
      big.steadyTickRpc - small.steadyTickRpc <= Math.max(SLACK * 5, small.steadyTickRpc - base.steadyTickRpc) / 2,
      `attacker achieved: steady-tick RPC requests grow with the flood ` +
        `(0 → ${base.steadyTickRpc}, 150 → ${small.steadyTickRpc}, 300 → ${big.steadyTickRpc})`
    );
  });
});
