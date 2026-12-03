/**
 * RT-20261126-36 (Next up 62), beyond the red team's proof: when the monitor retires a retrying record because the owner
 * re-recorded the ladder, its rung is re-armed in the same write, so the SAME tick judges the account on the new ladder —
 * and fires afresh, at the new level, when the account is still under it. The rig is redteam-resume-stale-ladder's.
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

describe("RT-20261126-36: a retired record's rung is judged afresh on the owner's new ladder", () => {
  it("entry 2.00 → 1.90 with HF 1.55 (under the new repay rung 1.58): the old record is superseded and a new repay fires at disarm 1.66 in the same tick", async () => {
    const r = await monitorRig();
    r.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    r.entryHfs.set(A, 2.0);
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.6));
    r.dispatcher.script.push(() => ({ status: "REFUSED", reason: "cannot read LP state" }));
    await r.tick();
    const old = r.store.listDispatches({ account: ACCOUNT_A }).find((d) => d.action === "repay");
    assert.ok(old, "setup: the 2.00 ladder's repay fired");
    assert.equal(old.entryHf, 2.0, "the record carries the entry HF it fired under");

    r.entryHfs.set(A, 1.9);
    cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.55));
    await r.tick();
    assert.equal(r.store.getDispatch(old.key)?.status, "SUPERSEDED");
    assert.match(r.store.getDispatch(old.key)?.error ?? "", /re-recorded this account's ladder/);
    const fresh = r.dispatcher.calls.slice(1).map((c) => c.record);
    assert.equal(fresh.some((c) => c.key === old.key), false, "the retired record is not dispatched");
    const again = fresh.find((c) => c.action === "repay");
    assert.ok(again, "a fresh repay fired in the same tick");
    assert.equal(again.disarmHf, 1.66);
    assert.equal(again.entryHf, 1.9);
  });
});
