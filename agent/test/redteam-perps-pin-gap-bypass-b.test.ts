// RT-20261128-1 bypass B (second session, 2026-11-29): gap 1 (lie pending = 1), and the gap fillers fail three times
// ("insufficient funds") before gas comes back: the counted failures reach the cap while gap-pinned, the record is held
// undispatched for ever (nothing else fills the gap), and the emergency rung is held behind it. Fails on 21c6135.
/**
 * Red team 2026-11-28 — RT-20261128-1 (Medium, new in 3d92da8): a persisted nonce ABOVE the node's pending nonce
 * wedges an account's protection for good.
 *
 * 3d92da8 made `replayGuard` (agent/src/perps/dispatcher.ts) return `{ pinTo: sent }` for every case that is not
 * `latest > sent` and not `pending > sent` — including `pending < sent`. The send-time check then refuses any pending
 * nonce other than the pin as `FAILED waiting` ("the persisted nonce … was taken"), and a waiting result is never
 * counted (monitor.ts), so the record is never abandoned; while it carries a `sentNonce`, `otherInFlight` holds every
 * other rung for the account behind it, the emergency rung included. Before 3d92da8 `pending <= sent` re-planned
 * under the fresh pending nonce, so protection came back once the RPC was honest.
 *
 * Route: ONE inflated `getTransactionCount(pending)` answer at allocation (a lying or load-balanced HyperEVM RPC) and
 * the send under that nonce refused ("nonce too high"). Every later answer is honest.
 *
 * Passing = the attack fails: once the RPC is honest, a protect goes out, and the emergency rung is not held behind
 * the wedged record. In-memory store (no fs); the FakeHyperEvm rig from perpsFixtures.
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

describe("BYPASS-B counted streak while gap-pinned: a persisted nonce above the node's pending nonce", () => {
  it("one lied pending read must not wedge the account: a protect goes out once the RPC is honest, and the emergency rung is not held", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    const real = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
    // The node refuses the inflated nonce, as a real node answers "nonce too high".
    const wallet = {
      ...real,
      writeContract: async (a: Parameters<typeof real.writeContract>[0]) => {
        if ((a as { nonce?: number }).nonce === 1 && !(globalThis as any).__refusedOnce) { (globalThis as any).__refusedOnce = true; throw new Error("nonce too high"); }
        return real.writeContract(a);
      },
      sendTransaction: async (a: Parameters<typeof real.sendTransaction>[0]) => {
        if (fillFails > 0) { fillFails--; throw new Error("insufficient funds for gas * price + value"); }
        return real.sendTransaction(a);
      },
    } as typeof real;
    let fillFails = 3;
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
    lie.pending = 1;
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

    // re-issued 2026-11-29 (agreed with the cursor owner): a filler self-transfer (rung -1) is not a protect
    assert.ok(evm.sent.some((x) => x.rung >= 0), `no protect was ever sent once the RPC was honest — the account is wedged (${JSON.stringify(store.listDispatches().map((r) => [r.rung, r.status, r.sentNonce, r.attempts]))})`);
    // re-issued 2026-11-29: the attack is the LAST-RESORT rung held behind the gap-pinned record; a milder rung waiting
    // behind an in-flight emergency send is the ordinary one-protect-in-flight rule (PK-8), not this finding
    const held = store.listDispatches().filter((r) => r.rung === "emergency" && /another protect for this account is in flight/.test(r.error ?? ""));
    assert.equal(held.length, 0, "the emergency rung is held behind a record whose nonce the node can never reach");
  });
});
