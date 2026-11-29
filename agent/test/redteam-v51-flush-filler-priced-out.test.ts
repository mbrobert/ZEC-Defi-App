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

describe("red team v5.1: the startup flush's fillers are never re-priced", () => {
  it("a flush priced at the estimate (1.2 × base + tip), then two congested blocks (+26.6 %) and a base fee that stays up — the emergency still mines", async () => {
    const r = rig({ seed: 10 });
    r.node.script.pending = [13]; // one pending read at init above latest (a lying backend, or a lost store's leftovers): the flush runs
    await r.tick(); // init flushes 8 self-transfers at 1.1 × base + 1; discover; healthy
    const fillers = r.node.pooled(KEEPER).filter((t) => t.kind === "self");
    assert.ok(fillers.length >= 8, `the flush ran (${fillers.length} fillers pooled)`);
    r.node.baseFee = (r.node.baseFee * 1125n * 1125n) / 1_000_000n; // ATTACK LINE: two full blocks — the base fee climbs two EIP-1559 steps (+26.6 %) and stays there
    r.evm.scene(PERP_ACCOUNT_A, 40); // the crash the congestion came with: the short is below the last resort
    for (let i = 0; i < 20; i++) {
      await r.tick();
      await r.node.mine();
    }
    await r.node.mine(2);
    const pooledSelf = r.node.pooled(KEEPER).filter((t) => t.kind === "self");
    assert.ok(
      r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY),
      `no emergency mined in 20 blocks at base ${r.node.baseFee}: ${pooledSelf.length} flush fillers still pooled at maxFee ${pooledSelf[0]?.maxFee} (under the base fee, re-broadcast as the same bytes each tick); records ${JSON.stringify(r.records())}`
    );
  });

  it("hole fillers below a protect (one believable latest jump of 8) and the same fee climb — the emergency still mines", async () => {
    const r = rig({ seed: 10 });
    await r.tick(); // discover; healthy; no flush (pending == latest)
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.node.script.latest = [18]; // one latest read 8 ahead (within MAX_LATEST_JUMP, believed): the repay goes out at 18
    await r.tick();
    await r.tick(); // confirm: no receipt; resolve re-broadcasts and fills the 8 holes 10..17 at the estimate
    const fillers = r.node.pooled(KEEPER).filter((t) => t.kind === "self");
    assert.ok(fillers.length >= 8, `the holes were filled (${fillers.length} fillers pooled)`);
    r.node.baseFee = (r.node.baseFee * 1125n * 1125n) / 1_000_000n; // ATTACK LINE: two full blocks before they mine; the base fee stays up
    r.evm.scene(PERP_ACCOUNT_A, 40);
    for (let i = 0; i < 20; i++) {
      await r.tick();
      await r.node.mine();
    }
    await r.node.mine(2);
    const pooledSelf = r.node.pooled(KEEPER).filter((t) => t.kind === "self");
    assert.ok(
      r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY),
      `no emergency mined in 20 blocks at base ${r.node.baseFee}: ${pooledSelf.length} hole fillers still pooled at maxFee ${pooledSelf[0]?.maxFee}; protects pooled ${JSON.stringify(r.node.pooled(KEEPER).filter((t) => t.kind === "protect").map((t) => [t.nonce, String(t.maxFee)]))}; records ${JSON.stringify(r.records())}`
    );
  });
});
