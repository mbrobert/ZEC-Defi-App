/**
 * RT-20261128-1, third design (approved 2026-11-29): a record gap-pinned past MAX_NONCE_GAP_FILL cannot be cancelled
 * and may never settle; the last-resort rung must neither wait behind it (otherInFlight) nor stay un-re-armed behind it
 * (reArmIneffective — the fresh-eyes review's Medium on 3e9bcae). The scene is bypass A's (fc399e3): one lie of
 * pending = 20, then the emergency rung crossed; the fake never fills the IOC, so each emergency protect confirms
 * ineffective and must re-arm. In-memory store; nothing leaves the process.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import { KeeperPerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as `0x${string}`;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as `0x${string}`;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "redteam-perps-pin-gap-wedge.never-written.json");

/** A real KeeperStore whose file I/O is stubbed on the instance: nothing is read or written. */
function memoryStore(): KeeperStore {
  const store = new KeeperStore(NEVER_WRITTEN);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = store as any;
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

describe("BYPASS-A gap>8: a persisted nonce above the node's pending nonce", () => {
  it("a repay record gap-pinned past the fill bound never holds the emergency rung: it fires, and re-arms after an unfilled IOC (RT-20261128-1 review)", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    const real = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
    // The node refuses the inflated nonce, as a real node answers "nonce too high".
    const wallet = {
      ...real,
      writeContract: async (a: Parameters<typeof real.writeContract>[0]) => {
        if ((a as { nonce?: number }).nonce === 20) throw new Error("nonce too high");
        return real.writeContract(a);
      },
    } as typeof real;
    const base = evm.chain.publicClient();
    const lie: { pending?: number } = {};
    const lyingClient = {
      ...base,
      getTransactionCount: async (a: Parameters<typeof base.getTransactionCount>[0]) => {
        if (a.blockTag === "pending" && lie.pending !== undefined) {
          const v = lie.pending;
          lie.pending = undefined; // ONE lie; every later answer is honest
          return v;
        }
        return base.getTransactionCount(a);
      },
    } as typeof base;
    const dispatcher = new KeeperPerpsDispatcher({
      client: lyingClient,
      wallet,
      keeper: KEEPER,
      venue: VENUE,
      reader: new PerpsReader(base, VENUE, { deadlineMs: 5000, independent: null }),
      valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
      deriskFractionBps: 3333,
      planMarginBps: 50,
      actionDelayBlocks: 0,
      deadlineMs: 1000,
      log: new Logger(memorySink().sink, "debug", { svc: "t" }),
    });
    const store = memoryStore();
    const monitor = new PerpsMonitor({
      reader: new PerpsReader(base, VENUE, { deadlineMs: 5000, independent: null }),
      discovery: new AccountDiscovery(base, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 5000 }),
      store,
      floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
      dispatcher,
      log: new Logger(memorySink().sink, "debug"),
      config: { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber, waitingEscalateS: 600 },
      valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
      onEscalate: () => {},
    });
    await store.open();
    const wd = new ProgressWatchdog({ stallMs: 10000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
    const tick = () => monitor.tick(wd.beginTick());

    await tick(); // discover; healthy
    evm.scene(PERP_ACCOUNT_A, 10); // the repay rung is crossed
    lie.pending = 20;
    await tick(); // allocates nonce 5 (the lie), persists it, the send is refused
    for (let i = 0; i < 6; i++) {
      evm.advance(1n, 30n);
      await tick();
    }
    evm.scene(PERP_ACCOUNT_A, 40); // deep: the emergency rung is crossed
    for (let i = 0; i < 6; i++) {
      evm.advance(1n, 30n);
      await tick();
    }

    const recs = store.listDispatches();
    const show = JSON.stringify(recs.map((r) => [r.rung, r.status, r.sentNonce, r.attempts]));
    // a real protect, not a filler (fillers decode as rung -1)
    assert.ok(evm.sent.some((x) => x.rung >= 0), `no protect was ever sent: ${show}`);
    const emergency = recs.filter((r) => r.rung === "emergency");
    assert.ok(emergency.some((r) => r.status === "SENT" || r.status === "CONFIRMED"), `the emergency rung never acted: ${show}`);
    assert.ok(emergency.length >= 2, `after an unfilled IOC the emergency rung re-armed and fired again (re-arm not latched by the gap-pinned repay): ${show}`);
    assert.equal(emergency.filter((r) => /another protect for this account is in flight/.test(r.error ?? "")).length, 0, "the emergency rung is never held behind the gap-pinned repay");
  });
});
