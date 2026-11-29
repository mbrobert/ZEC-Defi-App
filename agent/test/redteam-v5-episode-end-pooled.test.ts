/**
 * Red team, v5 nonce design (monitor side): an episode that ends while a protect is pooled SUPERSEDES that record on the
 * next resume — even a SENT one — before anything asks whether its send can still mine (`resumePending`'s episode check
 * runs ahead of `sendMayBeOut`). The record drops out of every in-flight guard; the next fire for the same need plans
 * and sends beside the pooled protect, and both mine. One wrong read is enough: a position read showing no short
 * (NO_POSITION → HF ∞ → every fired rung disarms → the episode ends), or a real price bounce above the disarm and back
 * while the first send waits in the pool.
 * Asserts the SAFE outcome (one repay protect for the one need), so it fails while the bug is there.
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

describe("red team v5: an episode end drops a pooled protect from the in-flight view", () => {
  it("one position read showing no short while the repay is pooled — one repay protect, not two", async () => {
    const r = rig({ blockSeconds: 30n });
    await r.tick(); // discover; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.tick(); // the repay fires and is SENT (pooled, unmined)
    assert.equal(r.store.listDispatches()[0]!.status, "SENT");
    const a = r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!;
    const szi = a.szi;
    a.szi = 0n; // ONE wrong read: this tick's position read says there is no short (nothing is mined in between)
    await r.tick();
    a.szi = szi;
    await r.tick(); // the first record is superseded ("episode ended"); the repay fires again for the same need
    await r.node.mineAll();
    const rungs = r.minedRungs(PERP_ACCOUNT_A);
    const asked = r.evm.sent.filter((x) => x.rung > 0).map((x) => `rung ${x.rung} topUp ${x.topUpE6} nonce ${x.nonce}`);
    assert.ok(rungs.filter((x) => x === REPAY).length <= 1, `two repay protects for one need: ${JSON.stringify(asked)}; spot after landing ${a.spotE6}, top-up budget spent ${a.grant!.topUpSpent}; ${JSON.stringify(r.records())}`);
  });
});
