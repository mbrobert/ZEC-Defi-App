/**
 * Red team, v5 nonce design: two single reads move the journal's FLOOR (or seed) with no bound, and below the floor no
 * hole is ever filled, so every later send queues behind a gap nobody fills — protection is wedged for good, and the
 * wedge is persisted in the store (a restart keeps it).
 *   F1  `init` seeds an empty journal from ONE `latest` read, unbounded (MAX_LATEST_JUMP guards `allocate` only):
 *       a high answer at startup sets next = floor far above the node.
 *   F2  `corroboratedSkip` raises the floor to the "next nonce N" a "nonce too low" refusal names, with no bound and
 *       no corroboration (a lower `latest` does not veto it): one lying refusal moves the floor a million up.
 * `unstick` fills holes only from max(latest, floor); `resolve` replaces only when latest === sent; the last resort
 * replaces at the same unreachable nonce. Asserts the SAFE outcome (the emergency mines once the RPC is honest).
 */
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
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "redteam-v5.never-written.json");
const REPAY = 1;
const DERISK = 2;
const EMERGENCY = 3;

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
  const store = memoryStore();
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
    config: { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber, waitingEscalateS: 600 },
    valuationParams,
    onEscalate: () => {},
  });
  const wd = new ProgressWatchdog({ stallMs: 10000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  let opened = false;
  const open = async () => {
    if (!opened) {
      await store.open();
      await d.init();
      opened = true;
    }
  };
  const tick = async () => {
    await open();
    await monitor.tick(wd.beginTick());
  };
  const records = () => store.listDispatches().map((r) => [r.account.slice(0, 8), r.rung, r.status, r.sentNonce, r.attempts, (r.error ?? "").slice(0, 90)]);
  const minedRungs = (account: Address) => node.protects(account).map((m) => node.rungOf(m));
  return { evm, node, d, store, tick, open, wallet, records, minedRungs };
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

async function rest(r: ReturnType<typeof rig>): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await r.node.mine();
    await r.tick();
  }
  r.evm.scene(PERP_ACCOUNT_A, 40);
  for (let i = 0; i < 12; i++) {
    await r.node.mine();
    await r.tick();
  }
  await r.node.mine(2);
}

function verdict(r: ReturnType<typeof rig>): string {
  const st = r.store.snapshotPerpSends()!;
  return `journal floor ${st.floor}, next ${st.next}, node latest ${r.node.latest(KEEPER)}; ${JSON.stringify(r.records())}`;
}

describe("red team v5: one read moves the journal floor without bound", () => {
  it("F1: the startup seed reads latest once — an answer 1,000 high", async () => {
    const r = rig({ blockSeconds: 30n, seed: 10 });
    r.node.script.latest = [1_010]; // the one read `init` makes at startup
    await r.tick(); // startup + discover; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.tick();
    await rest(r);
    assert.ok(r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY), `the emergency never mined: ${verdict(r)}`);
  });

  it("F2: one fresh send refused 'nonce too low: next nonce 1000010' by a lying node", async () => {
    const r = rig({ blockSeconds: 30n, seed: 10 });
    await r.tick(); // startup (honest seed) + discover; healthy
    let lies = 1;
    r.node.refuse = (tx) => (tx.kind === "protect" && lies-- > 0 ? `nonce too low: next nonce 1000010, tx nonce ${tx.nonce}` : null);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.tick();
    await rest(r);
    assert.ok(r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY), `the emergency never mined: ${verdict(r)}`);
  });
});
