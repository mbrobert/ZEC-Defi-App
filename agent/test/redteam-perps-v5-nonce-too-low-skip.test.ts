// RT-20261128-1, bypass of the fifth design (22ce4f4), second session 2026-11-29 — C1: corroboratedSkip (dispatcher.ts:616-628)
// raises the journal floor to max(the RPC's "next nonce N", the RPC's latest) with no bound; applyAdd then refuses every send
// below it, so a pooled send that is later evicted can never be re-broadcast or replaced. Attack fails, control passes.
/**
 * RT-20261128-1 on a pooled node (test/perpsMempoolNode.ts): the scenes any fix must pass before the finding closes.
 * The founder chose (2026-11-29) to build the node first, after four designs failed review on a fake that mines every
 * send at once and answers pending == latest. Each scene asserts the SAFE outcome, so it fails while the bug is there.
 *
 *   S1 (review F2)  another account's fresh allocation, and the emergency's, made while the keeper's own gap sends sit
 *                   unmined in the pool, are neither refused-and-counted nor abandoned.
 *   S2 (review F1)  a pending backend 70 behind latest, with the original protect pooled at the pin: one protect.
 *   S3 (review F3)  an original queued 20 above the node, the emergency sent under a lower nonce: the queued original
 *                   must never mine once later sends fill the gap below it (it was sized for a world that is gone).
 *   S4 (review F4)  the original pooled at a high tip, the base fee past its maxFee and the tip estimate down: it can
 *                   never mine as it stands, so the emergency must still get out — it may not wait behind it for ever.
 *   W, A, B, C      the wedge (e63876a) and bypasses A, B (fc399e3/27b81a5) and C (a66563d) on this node, with the
 *                   gapped send refused ("nonce too high"), as each was proved.
 *   Q               the wedge's lie with the gapped send QUEUED (a node's default): one repay protect, and the emergency.
 *
 * A protect is a mined execAsKeeper that passed the account's checks; the keeper's zero-value self-transfers are not.
 * The store is in memory (file I/O stubbed on the instance); nothing leaves the process.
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
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { MempoolNode, type MempoolNodeOpts } from "./perpsMempoolNode.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, VENUE, rung0 } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "perps-nonce-pool-scenes.never-written.json");
const REPAY = 1;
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
  });
  const store = memoryStore();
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
  const tick = async () => {
    if (!opened) {
      await store.open();
      await d.init(); // the keeper seeds its send journal at startup, before the first tick
      opened = true;
    }
    await monitor.tick(wd.beginTick());
  };
  const records = () => store.listDispatches().map((r) => [r.account.slice(0, 8), r.rung, r.status, r.sentNonce, r.attempts, (r.error ?? "").slice(0, 60)]);
  const minedRungs = (account: Address) => node.protects(account).map((m) => node.rungOf(m));
  const heldEmergency = () => store.listDispatches().filter((r) => r.rung === "emergency" && /another protect for this account is in flight/.test(r.error ?? ""));
  return { evm, node, d, store, tick, wallet, records, minedRungs, heldEmergency };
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

/** The safe outcome of one dispatch made while the pool is busy: sent, or an uncounted wait — never a counted failure. */
function notCounted(r: { status: string; waiting?: boolean; error?: string }, what: string): void {
  assert.ok(r.status === "SENT" || (r.status === "FAILED" && r.waiting === true), `${what}: ${r.status}${r.waiting ? " (waiting)" : ""} — ${r.error ?? ""}`);
}

describe("RT-20261128-1 v5, C1 (second session): one lying 'nonce too low: next nonce N' reply", () => {
  for (const lie of [true, false]) {
    it(`${lie ? "attack" : "control"}: A's repay pooled at 0, B's fresh send ${lie ? "refused 'nonce too low: next nonce 20'" : "accepted"}, A's pooled send evicted — A's protection still gets out`, async () => {
      const r = rig({ blockSeconds: 30n, queuesGaps: true, accounts: 2 });
      await r.tick(); // discover both; healthy
      r.evm.scene(PERP_ACCOUNT_A, 10);
      await r.tick(); // A's repay goes out at nonce 0 and sits in the pool (no block yet)
      assert.equal(r.node.pending(KEEPER), 1, "A's repay is pooled at 0");
      let once = lie;
      r.node.refuse = (tx) => (once && tx.kind === "protect" && tx.nonce === 1 ? ((once = false), "nonce too low: next nonce 20, tx nonce 1") : null);
      r.evm.scene(PERP_ACCOUNT_B, 10);
      await r.tick(); // B's fresh repay at 1: the lying reply (attack) or accepted (control)
      r.node.refuse = null;
      r.node.pool.get(KEEPER.toLowerCase())?.delete(0); // A's pooled send is evicted (a node restart, a pool limit)
      r.evm.scene(PERP_ACCOUNT_A, 40); // A deepens: the emergency rung
      for (let i = 0; i < 12; i++) { await r.node.mine(); await r.tick(); }
      await r.node.mine(2);
      const rungs = r.minedRungs(PERP_ACCOUNT_A);
      assert.ok(rungs.length > 0, `no protect for A ever mined: ${JSON.stringify(rungs)} pooled ${JSON.stringify(r.node.pooled(KEEPER).map((x) => [x.kind, x.nonce]))} records ${JSON.stringify(r.records())}`);
      assert.ok(rungs.includes(EMERGENCY), `A's emergency never mined: ${JSON.stringify(rungs)} records ${JSON.stringify(r.records())}`);
    });
  }
});
