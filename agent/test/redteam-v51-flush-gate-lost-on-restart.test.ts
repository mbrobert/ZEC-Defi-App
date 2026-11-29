import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import type { HfRungId } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import { KeeperPerpsDispatcher, type PerpsDispatchRecord } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { storePerpSendJournal } from "../src/perps/sendJournal.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { MempoolNode, type MempoolNodeOpts } from "./perpsMempoolNode.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, RESERVE0, VENUE, rung0 } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "redteam-v51.never-written.json");
const REPAY = 1;
const DERISK = 2;
const EMERGENCY = 3;

function memoryStore(): KeeperStore {
  const store = new KeeperStore(NEVER_WRITTEN);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = store as any;
  s.open = async () => {
    s.state ??= emptyState(); // a reopen (a keeper restart) keeps what was persisted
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

function rig(o: MempoolNodeOpts & { seed?: number; accounts?: 1 | 2 } = {}) {
  const evm = new FakeHyperEvm();
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  if (o.accounts === 2) evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
  const node = new MempoolNode(evm, { coreWriterDelay: 1, ...o });
  if (o.seed) node.seed(KEEPER, o.seed);
  const client = evm.chain.publicClient();
  const wallet = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
  const reader = () => new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const valuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };
  const discoveryFrom = evm.chain.blockNumber;
  const wd = new ProgressWatchdog({ stallMs: 10000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const build = (store: KeeperStore) => {
    const d = new KeeperPerpsDispatcher({
      client,
      wallet,
      keeper: KEEPER,
      venue: VENUE,
      reader: reader(),
      valuationParams,
      deriskFractionBps: 3_333,
      planMarginBps: 50,
      actionDelayBlocks: 1,
      deadlineMs: 5_000,
      log: new Logger(memorySink().sink, "debug", { svc: "test" }),
      journal: storePerpSendJournal(store), // as the keeper wires it (perps/keeper.ts)
    });
    const monitor = new PerpsMonitor({
      reader: reader(),
      discovery: new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 5000 }),
      store,
      floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
      dispatcher: d,
      log: new Logger(memorySink().sink, "debug"),
      config: { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5000, maxRungRefires: 2, discoveryFromBlock: discoveryFrom, waitingEscalateS: 600 },
      valuationParams,
      onEscalate: () => {},
    });
    return { d, monitor };
  };
  const st = { store: memoryStore(), opened: false, ...({} as { d: KeeperPerpsDispatcher; monitor: PerpsMonitor }) };
  Object.assign(st, build(st.store));
  const open = async () => {
    if (!st.opened) {
      await st.store.open();
      await st.d.init();
      st.opened = true;
    }
  };
  const tick = async () => {
    await open();
    await st.monitor.tick(wd.beginTick());
  };
  /** A keeper restart: a new process (fresh in-memory state) on the SAME persisted store. */
  const restart = () => {
    Object.assign(st, build(st.store));
    st.opened = false;
  };
  /** A lost store and a restart: a new process on an EMPTY store. */
  const loseStore = () => {
    st.store = memoryStore();
    Object.assign(st, build(st.store));
    st.opened = false;
  };
  const records = () => st.store.listDispatches().map((r) => [r.account.slice(0, 8), r.rung, r.status, r.sentNonce, r.attempts, (r.error ?? "").slice(0, 110)]);
  const minedRungs = (account: Address) => node.protects(account).map((m) => node.rungOf(m));
  return { evm, node, st, tick, open, restart, loseStore, wallet, records, minedRungs, get d() { return st.d; }, get store() { return st.store; } };
}

let seq = 0;
const record = (account: Address, rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord => ({
  key: `${account}:1:${++seq}:${rung}`,
  account,
  episode: 1,
  seq,
  action: rung === "repay" ? "repay" : rung === "emergency" ? "emergency" : "derisk",
  rung,
  hf: 1.5,
  status: "PENDING",
  attempts: 0,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
  disarmHf: rung0(rung).disarmHfBps / 10_000,
  ...over,
} as PerpsDispatchRecord);
void record; void assert; void describe; void it; void REPAY; void DERISK; void EMERGENCY; void PERP_ACCOUNT_B; void RESERVE0;

describe("red team v5.1: the startup flush's gate lives in memory only", () => {
  it("a lost store, the flush gate shut behind a previous process's pooled repay — and a restart before it settles: still one repay", async () => {
    const r = rig({ seed: 10 });
    await r.tick(); // process 1: discover; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.tick(); // process 1: the repay goes out at nonce 10 and sits in the pool
    const stale = r.node.pooled(KEEPER).find((t) => t.kind === "protect")!;
    assert.equal(stale.nonce, 10);
    r.loseStore(); // the store is lost; process 2 starts on an empty journal
    await r.tick(); // init: pending 11 > latest 10 — the flush; its filler at 10 is refused (the stale repay pays more); the gate holds
    const st = r.store.snapshotPerpSends()!;
    assert.ok(st.sends.some((v) => v.kind === "filler"), "the flush ran");
    assert.equal(r.minedRungs(PERP_ACCOUNT_A).length, 0);
    r.restart(); // ATTACK LINE: the keeper restarts (a crash, a watchdog stall, a deploy) before the gate settles
    for (let i = 0; i < 6; i++) {
      await r.tick();
      await r.node.mine();
    }
    await r.node.mine(2);
    const repays = r.node.protects(PERP_ACCOUNT_A).filter((m) => r.node.rungOf(m) === REPAY);
    assert.equal(
      repays.length,
      1,
      `${repays.length} repay protects mined for one crossing (nonces ${repays.map((m) => m.nonce).join(",")}): the one the lost store left at 10, and one the restarted process signed beside it with no gate; records ${JSON.stringify(r.records())}`
    );
  });
});
