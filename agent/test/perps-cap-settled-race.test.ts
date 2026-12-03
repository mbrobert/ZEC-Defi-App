/**
 * RT-20261127-22 (Low), refuted by `3d92da8`: a dispatch the monitor gave up on cannot persist a nonce while the
 * attempt cap's `sendSettled` is awaited.
 *
 * The red team's proof (local `redteam/RT-20261127-22` @ ca2a683f, filed at 80373b4 before 3d92da8 landed) models a
 * "zombie" dispatch — attempt 1's intent, still holding its `persistBeforeSend` — that persists nonce 1 and
 * broadcasts during recordResult's inline `sendSettled` await at the cap, so the record is written ABANDONED with an
 * unsettled nonce. Since `3d92da8` (Next up 0) the monitor keeps one live attempt per record (`liveAttempt`): it is
 * retired at the top of `recordResult` and on the deadline, and `persistBeforeSend` checks it INSIDE the store
 * write, so a retired attempt's persist throws "attempt retired … not sent" and writes nothing. The dispatcher
 * never broadcasts when that persist throws (`perps/dispatcher.ts`, "refusing to send: the pre-send store write
 * failed"). Run unchanged on main the proof's attack case fails on its own harness precondition ("the late dispatch
 * persisted nonce 1 during the await": false) — the precondition cannot be produced.
 *
 * This file keeps the proof's rig and record-K script, and pins the refutation: the zombie's persist during the await
 * is refused, the stored nonce stays 0 (settled), nothing is sent under nonce 1, and the record ABANDONED in the cap
 * tick has no send left out; the next tick, with the account deeper, a new protect is planned with nothing in flight
 * beside it. The control (no concurrent write) still abandons in the cap tick.
 *
 * Harness: keeper-record-containment.test.ts's perps rig (FakeHyperEvm, an in-memory KeeperStore with
 * open/close/persist/assertLockOurs/assertUntampered stubbed on the instance). No network, no fs writes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toHex, type Hex } from "viem";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE } from "./perpsFixtures.js";

const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
const A = PERP_ACCOUNT_A.toLowerCase() as Address;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "perps-cap-settled-race.never-written.json");
const PERP = { rung: 1, topUpE6: "1", reduceSz: "1", sziBefore: "-1", spotE6Before: "1" };

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  readonly channels: readonly string[] = ["recording"];
  readonly failures = 0;
  get hasPersonChannel(): boolean {
    return true;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: true };
  }
}

function perpsStore(): KeeperStore<Address, Hex> {
  const store = new KeeperStore<Address, Hex>(NEVER_WRITTEN);
  const s = store as unknown as Record<string, unknown>;
  s.open = async () => {
    s.state = emptyState();
    s.locked = true;
  };
  s.close = async () => {
    s.locked = false;
  };
  s.persist = async () => undefined;
  s.assertLockOurs = async () => undefined;
  s.assertUntampered = async () => undefined;
  return store;
}

/**
 * Record K (account A's first protect): attempt 1 persists nonce 0 and is SENT; confirm finds it dropped (attempt 2,
 * FAILED, sentNonce 0); attempt 3 fails before any send (a retryable simulation refusal), so recordResult reaches the
 * cap with capNonce = 0 and asks `sendSettled` inline. When `zombie` is on, a dispatch the monitor abandoned on its
 * deadline (modelled by the intent captured at attempt 1, still holding its persistBeforeSend) persists nonce 1 and
 * broadcasts WHILE that sendSettled is awaited. Nonce 0 has settled; nonce 1 never settles in this run.
 */
class RaceDispatcher implements PerpsDispatcher {
  firstKey?: string;
  firstIntent?: PerpsDispatchIntent;
  calls = 0;
  capChecks = 0;
  zombieBroadcast = false;
  zombieRefused: string | null = null;
  besideZombie: { key: string; rung: string }[] = [];
  constructor(private readonly zombie: boolean) {}
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    const r = intent.record;
    if (r.action === "notify") return { status: "NOTIFIED" };
    if (r.account !== A) return { status: "CONFIRMED", txHash: keccak256(toHex(r.key)) };
    this.firstKey ??= r.key;
    if (r.key !== this.firstKey) {
      // any other protect planned for A while the zombie's nonce 1 is unconfirmed is a second protect beside it
      if (this.zombieBroadcast) this.besideZombie.push({ key: r.key, rung: r.rung });
      return { status: "CONFIRMED", txHash: keccak256(toHex(r.key)) };
    }
    if (this.calls++ === 0) {
      this.firstIntent = intent;
      await intent.persistBeforeSend!({ nonce: 0, perp: PERP, plan: {} } as never);
      return { status: "SENT", txHash: keccak256(toHex("first")) };
    }
    return { status: "FAILED", error: "simulation refused (before any send)" };
  }
  async confirm(): Promise<PerpsDispatchResult> {
    return { status: "FAILED", error: "dropped: the receipt never came and the nonce moved on" };
  }
  async sendSettled(rec: PerpsDispatchRecord): Promise<boolean> {
    if (rec.sentNonce === 1) return false; // the zombie's broadcast is still out
    if (rec.sentNonce === 0 && this.capChecks++ === 0 && this.zombie) {
      // during the await: the deadline-abandoned dispatch tries to persist its nonce. As the real dispatcher does
      // (perps/dispatcher.ts), it broadcasts only if that persist succeeded.
      try {
        await this.firstIntent!.persistBeforeSend!({ nonce: 1, perp: PERP, plan: {} } as never);
        this.zombieBroadcast = true;
      } catch (e) {
        this.zombieRefused = (e as Error).message;
      }
    }
    return true; // nonce 0 settled long ago
  }
}

function rig(dispatcher: PerpsDispatcher) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = perpsStore();
  const config: PerpsMonitorConfig = { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber };
  const monitor = new PerpsMonitor({
    reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
    discovery: new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 }),
    store,
    floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
    dispatcher,
    log: new Logger(memorySink().sink, "debug"),
    config,
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    notifier: new RecordingNotifier(),
    onEscalate: () => undefined,
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  return { evm, store, config, tick: () => monitor.tick(watchdog.beginTick()) };
}

/** Ticks until record K reaches the cap; returns K as stored at that moment. */
async function runToCap(d: RaceDispatcher, r: ReturnType<typeof rig>): Promise<PerpsDispatchRecord> {
  r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  r.evm.scene(PERP_ACCOUNT_A, 10);
  for (let i = 0; i < 10; i++) {
    r.evm.advance();
    await r.tick();
    const k = r.store.listDispatches().find((x) => x.key === d.firstKey);
    if (k && k.attempts >= r.config.maxDispatchAttempts) return k;
  }
  throw new Error("harness: record K never reached the attempt cap");
}

describe("RT-20261127-22: recordResult's inline cap check vs a nonce persisted during its sendSettled await", () => {
  it("control: with no concurrent write, a record whose earlier nonce settled is ABANDONED in the cap tick (as designed)", async () => {
    const d = new RaceDispatcher(false);
    const r = rig(d);
    await r.store.open();
    try {
      const k = await runToCap(d, r);
      assert.equal(d.capChecks, 1, "harness: the inline sendSettled ran once, on nonce 0");
      assert.equal(k.sentNonce, 0);
      assert.equal(k.status, "ABANDONED", `abandoned in the cap tick (${k.status}, ${k.error})`);
    } finally {
      await r.store.close();
    }
  });

  it("REFUTED: the retired dispatch's persist during the sendSettled await is refused — no nonce 1 is written or sent, and the record ABANDONED has nothing out", async () => {
    const d = new RaceDispatcher(true);
    const r = rig(d);
    await r.store.open();
    try {
      const k = await runToCap(d, r);
      assert.equal(d.capChecks, 1, "harness: the inline sendSettled ran once, on nonce 0");
      assert.match(d.zombieRefused ?? "", /attempt retired/, "the late persist is refused by the live-attempt check (3d92da8)");
      assert.equal(d.zombieBroadcast, false, "so nothing is broadcast under a new nonce");
      assert.equal(k.sentNonce, 0, "the stored nonce is still the settled 0");
      assert.equal(k.status, "ABANDONED", "abandoned in the cap tick, with no send left out");
      // one more tick with the account deeper: a new protect is planned, and nothing of K's is in flight beside it
      r.evm.scene(PERP_ACCOUNT_A, 20);
      r.evm.advance();
      await r.tick();
      assert.deepEqual(d.besideZombie, [], "no protect was planned beside an unconfirmed send");
    } finally {
      await r.store.close();
    }
  });
});
