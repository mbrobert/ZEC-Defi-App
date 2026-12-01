import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { getAddress, type Hex } from "viem";
import { HF_LADDER, ladderFor } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import type { KeeperEvent } from "../src/notify/notifier.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { readTickContexts, valueAccount } from "../src/services/accountValuer.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { VenueReader } from "../src/services/venues.js";
import { KeeperStore, emptyState, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, ACCOUNT_B, CBBTC, FACTORY, OWNER_A, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";
import { MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";

/**
 * RED TEAM — finding RT-20261124-17: disabling an asset silently switches off keeper protection on a
 * non-Aave (Morpho) venue.
 *
 * Attacker: whoever holds the CollateralRegistry owner key (setEnabled is immediate, no timelock),
 * or equally the honest founder pulling the documented "deny new positions, exits unaffected"
 * safety valve during an incident.
 *
 * The attack: setEnabled(asset, false) while users hold that asset as collateral with USDC debt on
 * a kind-"other" venue (Morpho). VenueReader.readContext reads liquidationThresholdBps only for
 * enabled assets and readAccount reads collateral() only for enabled assets, so the position
 * arrives with collateral = [] and non-dust debt. evaluateOtherVenue then returns UNKNOWN ("V4 …
 * zero collateral … escalate"), and HealthMonitor fails closed: no rung fires, so the position
 * drifts into Morpho liquidation. On chain the venue still answers collateral / threshold / HF for
 * the disabled asset (the mock does too, as the real MorphoBlueVenue does), and exits are allowed.
 *
 * Each test asserts the SAFE outcome. Passing = the attack fails (a disabled asset with debt is
 * still valued and still protected). Failing today = the attack works.
 */

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const ONE_BTC = 100_000_000n;
const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };
/** USDC debt (raw, 6 dp) that puts 1 cbBTC at exactly `hf` on the Morpho mock (price 79,600, LLTV 86 %). */
const morphoDebtForHf = (hf: number) => BigInt(Math.round(((79_600 * 0.86) / hf) * 1e6));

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

function world(setup?: (oil: MockOilskin, chain: MockChain) => void) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  setup?.(oil, chain);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  const value = async (account: Address = ACCOUNT_A) => {
    const ctx = await readTickContexts({ reader, venues });
    return valueAccount({ reader, venues }, account, ctx, chain.blockNumber, { nowS: chain.nowS, ...PARAMS });
  };
  return { chain, oil, client, reader, venues, value };
}

/** cbBTC on the Morpho venue with 1 cbBTC against `hf`-sized USDC debt, then the registry owner disables cbBTC. */
function disabledMorphoWorld(hf: number) {
  return world((oil) => {
    oil.setVenue(CBBTC, MORPHO_VENUE_ADDR);
    oil.setMorphoPosition(ACCOUNT_A, CBBTC, { collateral: ONE_BTC, debt: morphoDebtForHf(hf) });
    oil.setEnabled(CBBTC, false); // the attack: one instant registry-owner call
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
    ladder: ladderFor(1.25),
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
  return { store, dispatcher, monitor, escalations, events, tick: () => monitor.tick(watchdog.beginTick()) };
}

describe("RT-20261124-17 — a disabled asset with debt on a Morpho venue is still watched", () => {
  it("control: the venue itself still answers for the disabled asset (exits and liquidations are live on chain)", async () => {
    const w = disabledMorphoWorld(1.15);
    const ctx = await readTickContexts({ reader: w.reader, venues: w.venues });
    const morpho = ctx.venues!.venues.find((v) => v.kind !== "aave")!;
    assert.ok(morpho, "the Morpho venue is still in the keeper's context");
    const a = morpho.assets.find((x) => x.symbol === "cbBTC");
    assert.ok(a, "the disabled cbBTC is still routed to the Morpho venue");
    assert.equal(a!.enabled, false);
  });

  it("valuation: 1 cbBTC at HF 1.15 on Morpho, cbBTC disabled, is still valued OK at ~1.15 (not UNKNOWN)", async () => {
    const w = disabledMorphoWorld(1.15);
    const av = await w.value();
    const why = av.valuation.kind === "UNKNOWN" ? av.valuation.reasons.join("; ") : "";
    assert.equal(
      av.valuation.kind,
      "OK",
      `ATTACK WORKED: disabling cbBTC made a live Morpho position with debt unvaluable (${av.valuation.kind}: ${why}) — the keeper cannot protect it`
    );
    if (av.valuation.kind === "OK") assert.ok(Math.abs(av.valuation.hf - 1.15) < 1e-3, `HF ${av.valuation.hf}`);
  });

  it("monitor: the `repay` rung still fires at HF 1.15 on Morpho after cbBTC is disabled", async () => {
    const w = disabledMorphoWorld(1.15);
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    const r = await monitorRig(w);
    const rep = await r.tick();
    assert.equal(rep.outcomes.length, 1);
    assert.equal(
      rep.outcomes[0].valuation,
      "OK",
      `ATTACK WORKED: after setEnabled(cbBTC,false) the monitor valued the Morpho position ${rep.outcomes[0].valuation} and fails closed`
    );
    assert.equal(rep.outcomes[0].fired, "repay", `ATTACK WORKED: no rung fired at HF 1.15 (fired=${String(rep.outcomes[0].fired)}) — protection switched off`);
    assert.equal(r.dispatcher.calls.length, 1, `ATTACK WORKED: the keeper dispatched ${r.dispatcher.calls.length} protective actions at HF 1.15`);
  });

  it("monitor: a price crash to HF ≈ 0.68 on a disabled asset still fires the emergency unwind", async () => {
    const w = disabledMorphoWorld(1.15);
    w.chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
    w.oil.setMorphoPrice(CBBTC, 47_000_00000000n);
    w.chain.reserves.get(CBBTC.toLowerCase())!.chainlink!.answer = 47_000_00000000n;
    const r = await monitorRig(w);
    const rep = await r.tick();
    assert.equal(
      r.dispatcher.calls.at(-1)?.record.action,
      "emergency-unwind",
      `ATTACK WORKED: an underwater Morpho position (HF ≈ 0.68) on the disabled asset got no emergency unwind (valuation ${rep.outcomes[0]?.valuation}, fired=${String(rep.outcomes[0]?.fired)}) — left to Morpho liquidators`
    );
  });
});
