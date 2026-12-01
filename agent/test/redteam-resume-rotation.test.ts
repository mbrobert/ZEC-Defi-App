import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeFunctionResult, getAddress, parseUnits, type Hex } from "viem";
import { HF_LADDER } from "@zyo/shared";
import { accountCreatedEvent, strategyRouterAbi } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { RouterEntryHfReader } from "../src/services/entryHf.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, OWNER_B, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

/**
 * Red team RT-20261126-11 — the resume rotation slides by ONE record per tick, not by the budget.
 *
 * Attacker: an outsider with gas and dust collateral. Each Sybil OilskinAccount borrows at max LTV
 * (HF ≈ 1.03, under the floor ladder's 1.05 emergency rung), grants the keeper, and holds no LP and
 * no idle USDC, so its emergency plan is NOTHING → REFUSED (not permanent). The last-resort rung is
 * never abandoned, so these records sit in the resume set for the whole episode and are escalated
 * critical on every resume once attempts ≥ maxDispatchAttempts (healthMonitor.ts resumePending).
 *
 * The victim's first emergency attempt is held (TWAP guard: REFUSED waiting). Its retry lives only
 * on the resume path; its record has the highest seq (index L−1), and resumePending takes
 * rotate(candidates, tickCount).slice(0, 25) with tickCount advancing by 1, so the victim is not
 * resumed until tickCount mod L ≥ L−25: with 100 Sybils, ~74 ticks (~37 min at a 30 s poll).
 *
 * Every assertion states the SAFE outcome. Passing = the attack fails.
 */

/** The real KeeperStore with its disk I/O stubbed out (the test writes no files). */
type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore {
  constructor() {
    super("/redteam-rt11-in-memory/store.json");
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

const VICTIM = ACCOUNT_A.toLowerCase();
const NOTHING_REASON = "no LP value to close and no idle USDC to repay — only the owner can add collateral or repay";

/** Sybils: always NOTHING → REFUSED. Victim: first call held by the TWAP guard, then CONFIRMED. */
class FakeDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  victimCalls = 0;
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    if (intent.record.account !== VICTIM) return { status: "REFUSED", reason: NOTHING_REASON };
    return this.victimCalls++ === 0
      ? { status: "REFUSED", waiting: true, reason: "SpotFarFromTwap — waiting for the average to catch up" }
      : { status: "CONFIRMED", txHash: ("0x" + "22".repeat(32)) as Hex };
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

/** The mock StrategyRouter: entryHfWad = 0 for everyone (no recorded entry HF → floor ladder). */
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
function mockRouter(chain: MockChain): void {
  chain.contracts.set(ROUTER.toLowerCase(), (data) => {
    const { functionName } = decodeFunctionData({ abi: strategyRouterAbi, data });
    if (functionName !== "entryHfWad") throw new Error(`mock router: ${functionName} not mocked`);
    return encodeFunctionResult({ abi: strategyRouterAbi, functionName, result: parseUnits("0", 18) });
  });
}

async function rig() {
  const chain = newMockChain();
  mockRouter(chain);
  const store = new MemoryStore();
  await store.open();
  const sink = memorySink();
  const client = chain.publicClient();
  const dispatcher = new FakeDispatcher();
  const escalations: { account: Address; reasons: string[]; streak: number }[] = [];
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
    log: new Logger(sink.sink, "debug"),
    config: CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: (e) => escalations.push(e),
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { chain, store, dispatcher, escalations, tick: () => monitor.tick(watchdog.beginTick()) };
}

const sybil = (i: number) => getAddress(`0xacc1${i.toString(16).padStart(36, "0")}`) as Address;

/** N Sybils' emergency records exist (tick 1), then the victim's emergency is held (tick 2). */
async function scene(nSybils: number) {
  const r = await rig();
  for (let i = 0; i < nSybils; i++) {
    r.chain.emitAccountCreated(OWNER_B, sybil(i), 10n);
    cbBtcPosition(r.chain, sybil(i), debtForHf(1.03));
  }
  r.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 10n);
  cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.6));
  await r.tick(); // tick 1: every Sybil fires emergency → REFUSED (NOTHING)
  const sybilRecords = r.store.listDispatches({ status: "REFUSED" }).filter((d) => d.account !== VICTIM);
  assert.equal(sybilRecords.length, nSybils, "precondition: every Sybil holds a REFUSED emergency record");
  cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.03)); // the crash reaches the victim
  await r.tick(); // tick 2: victim's emergency fires fresh and is held by the TWAP guard
  assert.equal(r.dispatcher.victimCalls, 1, "precondition: the victim's emergency fired once and was held");
  return r;
}

const victimEmergency = (r: Awaited<ReturnType<typeof rig>>) =>
  r.store.listDispatches({}).filter((d) => d.account === VICTIM && d.action === "emergency-unwind");

describe("RT-20261126-11 — Sybil last-resort records must not starve a victim's emergency retry", () => {
  it("control: with 10 Sybils (fewer than the 25 budget) the victim's held emergency is retried and CONFIRMED next tick", async () => {
    const r = await scene(10);
    await r.tick();
    assert.equal(r.dispatcher.victimCalls, 2);
    assert.deepEqual(victimEmergency(r).map((d) => d.status), ["CONFIRMED"]);
    await r.store.close();
  });

  it("with 100 Sybils the victim's held emergency is still retried and CONFIRMED within 10 ticks (stride = budget gives every record a turn every ceil(101/25) = 5 ticks)", async () => {
    const r = await scene(100);
    for (let t = 0; t < 10; t++) await r.tick();
    assert.ok(
      r.dispatcher.victimCalls >= 2,
      `DEFECT: the victim's last-resort emergency was never retried in 10 ticks (dispatch calls: ${r.dispatcher.victimCalls}) — ` +
        "100 cheap Sybil records slid the stride-1 resume window past it; at index 100 it waits ~74 ticks (~37 min)"
    );
    // Changed by the founder's choice (2026-11-30, Next up 34): the proof expected exactly one CONFIRMED record, but
    // a victim reached early stays under the rung and the keeper's re-fire rule (maxRungRefires in CONFIG) correctly
    // fires its last resort again. The defect is a HELD record; every one is CONFIRMED and none is held.
    const statuses = victimEmergency(r).map((d) => d.status);
    assert.ok(
      statuses.length >= 1 && statuses.every((s) => s === "CONFIRMED"),
      `DEFECT: the victim's emergency unwind is still held (REFUSED waiting) while Sybil records consume the resume budget: ${JSON.stringify(statuses)}`
    );
    await r.store.close();
  });

  it("a Sybil last-resort record the keeper cannot act on is escalated critical at most once per maxDispatchAttempts resumes", async () => {
    const r = await scene(100);
    for (let t = 0; t < 10; t++) await r.tick();
    const resumes = new Map<string, number>();
    for (const c of r.dispatcher.calls) {
      if (c.record.account === VICTIM) continue;
      resumes.set(c.record.account, (resumes.get(c.record.account) ?? 0) + 1);
    }
    let worst = { account: "", escalations: 0, resumes: 0 };
    let total = 0;
    for (const [account, calls] of resumes) {
      const n = r.escalations.filter((e) => e.account === account && e.reasons.some((x) => x.includes("still retrying"))).length;
      total += n;
      const allowed = Math.ceil((calls - 1) / CONFIG.maxDispatchAttempts);
      if (n - allowed > worst.escalations - Math.ceil(worst.resumes / CONFIG.maxDispatchAttempts)) worst = { account, escalations: n, resumes: calls - 1 };
    }
    assert.ok(
      worst.escalations <= Math.ceil(worst.resumes / CONFIG.maxDispatchAttempts),
      `DEFECT: Sybil ${worst.account} raised ${worst.escalations} critical "still retrying" escalations in ${worst.resumes} resumes ` +
        `(${total} across the fleet in 10 ticks) — a critical flood on every resume buries real alerts`
    );
    await r.store.close();
  });
});
