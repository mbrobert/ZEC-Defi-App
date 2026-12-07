/**
 * RT-20261127-16 (Suspected) and its review. The keeper derives the maintenance rate from `maxLeverage` as tier 0 of
 * the market's margin table (`maintenanceMarginRateBps`; ZEC's table 52, "tiered 10x (2)",
 * docs/VERIFIED-PERPS-FACTS-2026-09-14.md §6). The table id was decoded and never checked, so a Hyperliquid re-tiering
 * that kept `maxLeverage` left the valuation OK on a rate that may no longer apply, with no one told.
 *
 * The first fix made that UNKNOWN. The review found it worse than the gap: UNKNOWN stops every rung, the last resort
 * included, while the venue's `protect` recomputes the distance on the same tier-0 rate and does not read the table —
 * so the withheld protect would have gone through — and on chain 999 the startup cross-check refused to start until a
 * release. Now the move is a CAUTION: the verdict stays OK on the venue's own numbers, the ladder acts, a person is
 * told (critical, once per change), and on chain 999 the table is held to the facts' 52 on every valuation, so a
 * restart after the move keeps naming it instead of refusing to start.
 *
 * The keeper side only: the venue's own `_live` does not read the table either (a follow-up item).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, toHex, type Hex } from "viem";
import { HYPERLIQUID } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { checkVenueAgainstFacts, rateMarginTableId, venueFactsCautions } from "../src/perps/keeper.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { evaluatePerps, type PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { FakeHyperEvm, MARK, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE, sceneSnapshot } from "./perpsFixtures.js";

const P: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };
const FACTS_PARAMS = { ...PARAMS, usdcWeiDecimals: HYPERLIQUID.usdc.weiDecimals, usdcEvmDecimals: HYPERLIQUID.usdc.evmDecimals, usdcTokenIndex: HYPERLIQUID.usdc.tokenIndex };
const cautionsOf = (v: ReturnType<typeof evaluatePerps>): string[] | null => (v.kind === "OK" ? v.cautions : null);

describe("RT-20261127-16: a re-tiered margin table is a caution, and the ladder still acts", () => {
  it("control: the scene at the deployed table is OK with no caution", () => {
    const v = evaluatePerps(sceneSnapshot(), P);
    assert.equal(v.kind, "OK");
    assert.deepEqual(cautionsOf(v), []);
  });

  it("a snapshot whose margin table moved, same leverage, is OK on the venue's own numbers and names the move", () => {
    const control = evaluatePerps(sceneSnapshot(), P);
    const v = evaluatePerps(sceneSnapshot({ assetInfo: { marginTableId: 53 } }), P);
    assert.equal(v.kind, "OK", "the ladder must still be able to act: protect recomputes this distance and does not read the table");
    if (v.kind !== "OK" || control.kind !== "OK") return;
    assert.equal(v.distanceBps, control.distanceBps, "the distance is the one protect recomputes");
    assert.equal(v.hfBps, control.hfBps);
    assert.match(v.cautions.join(";"), /P1 caution: .*margin table 53, not 52/);
  });

  it("with another rule failing, both cautions join the UNKNOWN's reasons", () => {
    // maxLeverage 5 is no longer a rule failure (RT-20261203-6): it is a live-rate caution like the table. P2 fails.
    const v = evaluatePerps(sceneSnapshot({ assetInfo: { marginTableId: 53, maxLeverage: 5 }, oracle: (MARK * 9n) / 10n }), P);
    assert.equal(v.kind, "UNKNOWN");
    if (v.kind === "UNKNOWN") {
      assert.match(v.reasons.join(";"), /P2 /);
      assert.match(v.reasons.join(";"), /margin table 53, not 52/);
      assert.match(v.reasons.join(";"), /P1 live maxLeverage 5/);
    }
  });

  it("the rate's table can be held apart from the startup read (chain 999 after a restart): still named", () => {
    const restarted = sceneSnapshot({ assetInfo: { marginTableId: 53 } });
    restarted.params = { ...restarted.params, marginTableId: 53 }; // the startup read already saw 53
    assert.deepEqual(cautionsOf(evaluatePerps(restarted, P)), [], "against the startup read alone the move is invisible");
    const v = evaluatePerps(restarted, { ...P, rateMarginTableId: 52 });
    assert.equal(v.kind, "OK");
    assert.match((cautionsOf(v) ?? []).join(";"), /margin table 53, not 52/);
  });

  it("end to end: FakeHyperEvm answering perpAssetInfo with another marginTableId and the same leverage reads OK with the caution", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, null);
    const reader = new PerpsReader(evm.chain.publicClient(), VENUE, { deadlineMs: 2_000, independent: null });
    const params = await reader.venueParams(); // startup: table 52
    assert.equal(params.marginTableId, 52, "the startup read records the table");
    const head = { number: evm.chain.blockNumber, timestamp: evm.nowS };
    assert.equal(evaluatePerps(await reader.snapshot(PERP_ACCOUNT_A, head), P).kind, "OK", "control at table 52");
    evm.assetInfo.marginTableId = 53; // Hyperliquid re-tiers ZEC, leverage unchanged
    const v = evaluatePerps(await reader.snapshot(PERP_ACCOUNT_A, head), P);
    assert.equal(v.kind, "OK");
    assert.match((cautionsOf(v) ?? []).join(";"), /margin table 53, not 52/);
  });

  it("startup on chain 999: a table that is not the facts' is a caution, not a refusal, and valuations hold the facts' table", () => {
    assert.equal(HYPERLIQUID.zec.marginTableId, 52);
    assert.deepEqual(checkVenueAgainstFacts({ ...FACTS_PARAMS, marginTableId: 53 }, 999), [], "no startup refusal over a table Hyperliquid moved");
    assert.deepEqual(venueFactsCautions({ ...FACTS_PARAMS, marginTableId: 52 }), []);
    assert.match(venueFactsCautions({ ...FACTS_PARAMS, marginTableId: 53 }).join(";"), /margin table 53 ≠ 52/);
    assert.equal(rateMarginTableId({ ...FACTS_PARAMS, marginTableId: 53 }, 999), 52, "chain 999: the facts' table");
    assert.equal(rateMarginTableId({ ...FACTS_PARAMS, marginTableId: 53 }, 998), 53, "testnet: the startup read");
  });
});

// ---- the monitor: the last resort still fires on a re-tiered market, and a person is told once ----------------

const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
const hashOf = (s: string): Hex => keccak256(toHex(s));

class FakeDispatcher implements PerpsDispatcher {
  calls: PerpsDispatchIntent[] = [];
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: hashOf(intent.record.key) };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  failures = 0;
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return true;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-perps-margin-table-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("RT-20261127-16 review: the monitor on a re-tiered market", () => {
  it("+40 % after Hyperliquid moves ZEC to table 53: the last resort fires, and a person is told of the move once per change", async () => {
    const evm = new FakeHyperEvm();
    const client = evm.chain.publicClient();
    const store = new KeeperStore<Address, Hex>(join(dir, "m.json"));
    await store.open();
    try {
      const notifier = new RecordingNotifier();
      const fake = new FakeDispatcher();
      const escalations: { account: string; reasons: string[]; streak: number }[] = [];
      const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
      const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
      const config: PerpsMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber };
      const monitor = new PerpsMonitor({ reader, discovery, store, floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps), dispatcher: fake, log: new Logger(memorySink().sink, "debug", { svc: "test" }), config, valuationParams: { ...P, rateMarginTableId: 52 }, notifier, onEscalate: (e) => escalations.push(e) });
      const { ProgressWatchdog } = await import("../src/watchdog.js");
      const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
      const tick = async () => {
        evm.advance();
        return monitor.tick(watchdog.beginTick());
      };

      evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
      const t0 = await tick();
      assert.equal(t0.outcomes[0]!.valuation, "OK");
      assert.equal(escalations.length, 0, "control: no caution at table 52");

      evm.assetInfo.marginTableId = 53; // re-tiered, leverage unchanged
      evm.scene(PERP_ACCOUNT_A, 40);
      const t1 = await tick();
      assert.equal(t1.outcomes[0]!.valuation, "OK");
      assert.equal(t1.outcomes[0]!.fired, "emergency", "the last resort fires on the venue's own numbers");
      assert.ok(fake.calls.some((c) => c.record.rung === "emergency"), "the last resort was dispatched");
      assert.equal(escalations.length, 1, "a person is told of the move");
      assert.match(escalations[0]!.reasons.join(";"), /margin table 53, not 52/);
      assert.ok(notifier.events.some((e) => e.kind === "escalation" && e.severity === "critical" && /margin table 53/.test((e.reasons ?? []).join(";"))));

      await tick();
      assert.equal(escalations.length, 1, "told once per change, not every tick");

      evm.assetInfo.marginTableId = 52;
      await tick();
      evm.assetInfo.marginTableId = 53;
      await tick();
      assert.equal(escalations.length, 2, "a later move, after the table came back, is told again");
    } finally {
      await store.close();
    }
  });
});
