import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex } from "viem";
import { ladderFor } from "@zyo/shared";
/**
 * The 1.25 floor's ladder (repay < 1.16) these victims at HF 1.15 were written for; the shared default is the 1.13
 * floor's since Next up 89. A setup value only: every assertion is the red team's.
 */
const LADDER_125 = ladderFor(1.25);
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import type { KeeperEvent } from "../src/notify/notifier.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { VenueReader } from "../src/services/venues.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import { MAX_UINT256, type Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, ACCOUNT_B, CBBTC, FACTORY, OWNER_A, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";

/**
 * Red team RT-20261124-9 — an outsider switches keeper protection off for any account by donating dust of
 * an Aave reserve the keeper does not track (UNTRACKED_COLLATERAL, triggered by a third party).
 *
 * Attacker: anyone with Base gas and a few cents of an untracked Aave v3 reserve (wstETH, cbETH,
 * …). Aave v3 auto-enables collateral on a first supply made `onBehalfOf` another address (or an
 * aToken transfer to a zero balance) when the reserve has LTV > 0 and is not isolated. The pool's
 * getUserAccountData then reports more collateral than the reserves the keeper values, and
 * evaluateSnapshot (valuation.ts G3) fails the whole account closed: no ladder, no dispatch.
 *
 * The donation is modelled with the mock pool's getUserAccountData override (the same seam
 * fixC3-availability.test.ts uses); the on-chain auto-enable is an unverified precondition.
 * Refuters' corrections applied: on a Morpho-only account dust suffices; on an Aave account the
 * attacker must give more than hfToleranceBps (1 %) of the victim's collateral, so case (c) uses 2 %.
 *
 * Every assertion states the SAFE outcome. Passing = the attack fails.
 */

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const ONE_BTC = 100_000_000n;
const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };
const morphoDebtForHf = (hf: number) => BigInt(Math.round(((79_600 * 0.86) / hf) * 1e6));

/** The real KeeperStore with its disk I/O stubbed out (the test writes no files). */
type StoreInternals = { locked: boolean; state: unknown; assertLockOurs: () => Promise<void>; persist: () => Promise<void> };
class MemoryStore extends KeeperStore {
  constructor() {
    super("/redteam-t03-in-memory/store.json");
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

function world(setup?: (oil: MockOilskin, chain: MockChain) => void) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  setup?.(oil, chain);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  return { chain, oil, client, reader, venues };
}

function morphoWorld(hf: number) {
  return world((oil) => {
    oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
    oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(hf) });
  });
}

class FakeDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as Hex };
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

const MONITOR_CONFIG: MonitorConfig = {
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

async function monitorRig(w: ReturnType<typeof world>) {
  const store = new MemoryStore();
  await store.open();
  const sink = memorySink();
  const dispatcher = new FakeDispatcher();
  const escalations: { account: Address; reasons: string[] }[] = [];
  const events: KeeperEvent[] = [];
  const monitor = new HealthMonitor({
    reader: w.reader,
    venues: w.venues,
    discovery: new AccountDiscovery(w.client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
    store,
    ladder: LADDER_125,
    dispatcher,
    log: new Logger(sink.sink, "debug"),
    config: MONITOR_CONFIG,
    now: () => new Date(Number(w.chain.nowS) * 1000),
    onEscalate: (e) => escalations.push(e),
    notifier: {
      failures: 0,
      channels: ["test"],
      hasPersonChannel: true,
      deliver: async (e) => {
        events.push(e);
        return { personReached: true };
      },
    },
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { store, dispatcher, escalations, events, tick: () => monitor.tick(watchdog.beginTick()) };
}

const why = (r: { escalations: { reasons: string[] }[]; events: KeeperEvent[] }) =>
  [...r.escalations.flatMap((e) => e.reasons), ...r.events.map((e) => String((e as { kind?: unknown }).kind ?? ""))].join(" | ");

describe("RT-20261124-9 — a third party's dust donation of an untracked Aave reserve must not switch protection off", () => {
  it("(a) pure: an account with no debt and $0.00001 of untracked collateral is NO_DEBT, not UNKNOWN", () => {
    const v = evaluateSnapshot(
      {
        account: ACCOUNT_A,
        totalCollateralBase: 1_000n, // $0.00001 of donated wstETH
        totalDebtBase: 0n,
        currentLiquidationThresholdBps: 7500n,
        healthFactorWad: MAX_UINT256,
        reserves: [],
        unreadableReserves: [],
        blockNumber: 1n,
      },
      { nowS: 1n, ...PARAMS }
    );
    const why = v.kind === "UNKNOWN" ? v.reasons.join(" | ") : "";
    assert.equal(v.kind, "NO_DEBT", `attacker's dust donation made the account fail closed: ${why}`);
  });

  it("(b) Morpho victim at HF 1.15: a dust donation on Aave must not stop the `repay` rung", async () => {
    // Control: without the donation this rig fires repay (venueReader.test.ts "rungs fire on a Morpho position").
    const control = morphoWorld(1.15);
    control.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const rc = await monitorRig(control);
    const repc = await rc.tick();
    assert.equal(repc.outcomes[0].fired, "repay", "control: the undonated Morpho position fires repay");
    await rc.store.close();

    const w = morphoWorld(1.15);
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    // Attacker: Pool.supply(wstETH, dust, victimAccount) — Aave auto-enables it as collateral.
    w.chain.overrides.set(ACCOUNT_A.toLowerCase(), { totalCollateralBase: 1_000n, currentLiquidationThreshold: 7500n });
    const r = await monitorRig(w);
    const rep = await r.tick();
    assert.equal(rep.outcomes.length, 1);
    assert.equal(
      rep.outcomes[0].valuation,
      "OK",
      `attacker's ~$0.00001 donation turned the Morpho victim's valuation into ${rep.outcomes[0].valuation} (protection OFF); keeper said: ${why(r)}`
    );
    assert.equal(rep.outcomes[0].fired, "repay", `attacker's dust donation suppressed the repay rung (fired=${rep.outcomes[0].fired})`);
    assert.equal(r.dispatcher.calls[0]?.record.action, "repay", "attacker's dust donation stopped the keeper dispatching any repay");
    await r.store.close();
  });

  it("(c) Aave victim at HF 1.15: a 2 % donation of an untracked reserve must not stop the `repay` rung", async () => {
    const w = world((_, chain) => cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15)));
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    // The pool's view after the attacker supplies wstETH worth 2 % of the victim's collateral (LT 79 %).
    const [coll, debt, , lt] = w.chain.accountData(ACCOUNT_A);
    const donated = (coll * 2n) / 100n;
    const totalColl = coll + donated;
    const poolLt = (coll * lt + donated * 7900n) / totalColl;
    const poolHf = (totalColl * poolLt * 10n ** 18n) / (debt * 10_000n);
    w.chain.overrides.set(ACCOUNT_A.toLowerCase(), { totalCollateralBase: totalColl, currentLiquidationThreshold: poolLt, healthFactor: poolHf });
    const r = await monitorRig(w);
    const rep = await r.tick();
    assert.equal(rep.outcomes.length, 1);
    assert.equal(
      rep.outcomes[0].valuation,
      "OK",
      `attacker's 2 % donation turned the Aave victim's valuation into ${rep.outcomes[0].valuation} (protection OFF); keeper said: ${why(r)}`
    );
    assert.equal(rep.outcomes[0].fired, "repay", `attacker's donation suppressed the repay rung (fired=${rep.outcomes[0].fired})`);
    assert.equal(r.dispatcher.calls[0]?.record.action, "repay", "attacker's donation stopped the keeper dispatching any repay");
    await r.store.close();
  });
});
