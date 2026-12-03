/**
 * RED TEAM — RT-20261126-36: a retrying keeper dispatch carries the OLD ladder's disarm level past the
 * owner's re-record (D9) and unwinds a position that is healthy on its new ladder.
 *
 * Attacker: none is needed — the owner's ordinary D9 action (a partial repay, a Close of one LP, a collateral
 * withdraw) while a protective record is still retrying after a transient refusal. An outsider can make the
 * first attempt fail on purpose (RT-20261124-12 / -23) and wait for the owner to act.
 *
 * Scene: entry HF 2.00 → ladder repay 1.64 (disarm 1.73). HF falls to 1.60, the repay rung fires and is
 * REFUSED (transient). The owner repays a little: HF 1.62, and the router re-records entryHfWad = 1.62. On
 * ladderFor(1.62) (warn 1.56, repay 1.40) nothing is crossed. Next tick, resumePending re-dispatches the old
 * record before any evaluation, and worldCheck compares 1.62 only with the frozen disarm 1.73 → it unwinds.
 *
 * Passing = the attack fails. Today the two "stale" tests fail; the controls pass.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, decodeFunctionData, encodeFunctionResult, getAddress, parseUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { HF_LADDER, ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS, accountCreatedEvent, strategyRouterAbi } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { RouterEntryHfReader } from "../src/services/entryHf.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { MockOilskin } from "./mockOilskin.js";

/** KeeperStore with its disk layer stubbed out: state lives in memory only (the test writes no files). */
class MemStore extends KeeperStore {
  constructor() {
    super("/nonexistent/redteam-mem-store.json");
    const self = this as unknown as Record<string, unknown>;
    self.persist = async () => undefined;
    self.assertLockOurs = async () => undefined;
    self.assertUntampered = async () => undefined;
  }
  override async open(): Promise<void> {
    const self = this as unknown as Record<string, unknown>;
    self.state = emptyState();
    self.locked = true;
  }
}

/** Recording dispatcher (from healthMonitor.test.ts), scripted per call; default CONFIRMED. */
class FakeDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  script: ((i: DispatchIntent) => DispatchResult)[] = [];
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    const fn = this.script.shift();
    if (fn) return fn(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as Hex };
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

const CONFIG: MonitorConfig = {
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

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;

async function monitorRig() {
  const chain: MockChain = newMockChain();
  const entryHfs = new Map<string, number>();
  chain.contracts.set(ROUTER.toLowerCase(), (data) => {
    const { functionName, args } = decodeFunctionData({ abi: strategyRouterAbi, data });
    if (functionName !== "entryHfWad") throw new Error(`mock router: ${functionName} not mocked`);
    const hf = entryHfs.get((args as [Address])[0].toLowerCase()) ?? 0;
    return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: parseUnits(hf.toString(), 18) });
  });
  const store = new MemStore();
  await store.open();
  const client = chain.publicClient();
  const dispatcher = new FakeDispatcher();
  const monitor = new HealthMonitor({
    reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 300 }),
    discovery: new AccountDiscovery(client, {
      factory: FACTORY,
      event: accountCreatedEvent,
      argNames: { owner: "owner", account: "account" },
      chunkBlocks: 1000,
      deadlineMs: 300,
    }),
    store,
    ladder: HF_LADDER,
    entryHf: new RouterEntryHfReader(client, ROUTER, { deadlineMs: 300 }),
    dispatcher,
    log: new Logger(memorySink().sink, "debug"),
    config: CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { chain, entryHfs, store, dispatcher, tick: () => monitor.tick(watchdog.beginTick()) };
}

const A = ACCOUNT_A.toLowerCase();

/** Ticks 1: entry 2.00, HF 1.60 → the repay rung fires and its first attempt is REFUSED. */
async function sceneRefusedRepay() {
  const r = await monitorRig();
  r.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  r.entryHfs.set(A, 2.0);
  cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.6));
  r.dispatcher.script.push(() => ({ status: "REFUSED", reason: "cannot read LP state" }));
  await r.tick();
  const rec = r.store.listDispatches({ account: ACCOUNT_A }).find((d) => d.action === "repay");
  assert.ok(rec, "setup: the 2.00 ladder's repay rung fired at HF 1.60");
  assert.equal(rec.status, "REFUSED", "setup: the first attempt was refused");
  assert.equal(rec.disarmHf, 1.73, "setup: the 2.00 ladder's repay disarm travels on the record");
  assert.equal(r.dispatcher.calls.length, 1);
  return { r, key: rec.key };
}

describe("RT-20261126-36 — monitor: a retrying record outlives the owner's D9 re-record", () => {
  it("after the owner re-records entry HF 1.62 (nothing crossed on ladderFor(1.62)), the stale repay record is NOT re-dispatched", async () => {
    const { r, key } = await sceneRefusedRepay();
    // Owner's partial repay: HF 1.62, router re-records the entry HF to 1.62.
    const fresh = ladderFor(1.62);
    assert.ok(fresh.every((x) => 1.62 > x.hf), "setup: on the owner's new ladder no rung is crossed at 1.62");
    r.entryHfs.set(A, 1.62);
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.62));
    await r.tick();
    const resumed = r.dispatcher.calls.slice(1).filter((c) => c.record.key === key);
    assert.equal(
      resumed.length,
      0,
      `ATTACK WORKED: the keeper re-dispatched the old 2.00-ladder repay (disarm ${resumed[0]?.record.disarmHf}) ` +
        `against an account at HF 1.62 that is healthy on the ladder the owner just recorded`
    );
    assert.equal(r.store.getDispatch(key)?.status, "SUPERSEDED", "the stale record must be retired, not left to unwind later");
  });

  it("control: with the entry HF unchanged at 2.00, HF 1.62 is still under the 1.73 disarm and the record resumes", async () => {
    const { r, key } = await sceneRefusedRepay();
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.62));
    await r.tick();
    assert.equal(r.dispatcher.calls[1]?.record.key, key, "the retry is legitimate while the owner's ladder has not changed");
  });
});

// ---- dispatcher level: what the resumed record does on chain ----------------------------------------------

const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = {
  deadlineMs: 1_000,
  bandToleranceBps: 100,
  bandMaxToleranceBps: 500,
  txDeadlineS: 120,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  swapMaxSlippageBps: 100,
  maxValueProbes: 24,
  grantExpiryWarnS: 7 * 86_400,
};

function staleRepay(): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return {
    key: `${A}:1:1:repay`,
    account: A as Address,
    episode: 1,
    seq: 1,
    action: "repay",
    rung: "repay",
    hf: 1.6,
    disarmHf: 1.73,
    status: "REFUSED",
    attempts: 1,
    error: "cannot read LP state",
    createdAt: now,
    updatedAt: now,
  };
}

async function dispatcherRig(hf: number, entryHf: number) {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(hf));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n]) oil.setCloseYield(id, 12_000_000_000n); // $12,000 each
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  // The router also answers the owner's re-recorded entry HF, so a fixed dispatcher has something to read.
  const inner = chain.contracts.get(ROUTER.toLowerCase())!;
  chain.contracts.set(ROUTER.toLowerCase(), (data, from) => {
    try {
      const d = decodeFunctionData({ abi: strategyRouterAbi, data });
      if (d.functionName === "entryHfWad")
        return encodeFunctionResult({ abi: strategyRouterAbi, functionName: "entryHfWad", result: parseUnits(entryHf.toString(), 18) });
    } catch {
      /* not a router-ABI call: the mock's own handler decides */
    }
    return inner(data, from);
  });
  const client = chain.publicClient();
  const dispatcher = new KeeperDispatcher({
    client,
    wallet: createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() }),
    keeper: KEEPER,
    router: ROUTER,
    lpVenue: LP_VENUE,
    usdc: USDC,
    reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 }),
    ladder: HF_LADDER,
    log: new Logger(memorySink().sink, "debug"),
    config: CFG,
    now: () => new Date(Number(chain.nowS) * 1000),
  });
  const idsLeft = () => (oil.positions.get(A) ?? []).map((p) => Number(p.id));
  return { oil, dispatcher, idsLeft };
}

describe("RT-20261126-36 — dispatcher: the resumed stale record unwinds the owner's LP", () => {
  it("a resumed 2.00-ladder repay record (disarm 1.73) does not unwind an account the owner re-recorded at 1.62", async () => {
    const r = await dispatcherRig(1.62, 1.62);
    const res = await r.dispatcher.dispatch({ record: staleRepay(), valuation: null });
    assert.equal(
      r.oil.txFrom.length,
      0,
      `ATTACK WORKED: the keeper broadcast an unwind (status ${res.status}) sized to the retired 1.73 disarm; ` +
        `LP ids left ${JSON.stringify(r.idsLeft())} of [1,2,3,4]`
    );
    assert.deepEqual(r.idsLeft(), [1, 2, 3, 4], "ATTACK WORKED: part of the owner's LP was closed and swapped to repay");
    assert.equal(res.status, "SUPERSEDED", `the stale record must be superseded, got ${JSON.stringify(res)}`);
  });

  it("control: with the entry HF still 2.00 the same resumed record unwinds (the retry is legitimate)", async () => {
    const r = await dispatcherRig(1.62, 2.0);
    const res = await r.dispatcher.dispatch({ record: staleRepay(), valuation: null });
    assert.ok(r.oil.txFrom.length > 0, `control: expected a broadcast, got ${JSON.stringify(res)}`);
  });
});
