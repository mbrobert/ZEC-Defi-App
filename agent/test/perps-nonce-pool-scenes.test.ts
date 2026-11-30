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
 *   Q               the wedge's lie (on latest) with the gapped send QUEUED (a node's default): one repay protect, and the emergency.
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

describe("RT-20261128-1 on a pooled node: the review's four scenes", () => {
  it("S1 (F2): while the keeper's own gap sends sit unmined, another account's fresh allocation and the emergency's are not counted failures", async () => {
    const r = rig({ seed: 10, accounts: 2 });
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.evm.scene(PERP_ACCOUNT_B, 10);
    await r.d.init();
    r.node.script.latest = [18]; // one wrong read at A's allocation: the original is queued 8 above the node
    const a = record(PERP_ACCOUNT_A, "repay");
    const first = await r.d.dispatch({ record: a, persistBeforeSend: async () => {} });
    assert.equal(first.status, "SENT");
    // A's replay deals with the gap (whatever the design sends, it stays in the pool: no block is made in this scene)
    await r.d.dispatch({ record: { ...a, status: "FAILED", attempts: 1, sentNonce: 18 }, persistBeforeSend: async () => {} });
    const b = await r.d.dispatch({ record: record(PERP_ACCOUNT_B, "repay"), persistBeforeSend: async () => {} });
    notCounted(b, "account B's fresh repay");
    r.evm.scene(PERP_ACCOUNT_A, 40);
    const e = await r.d.dispatch({ record: record(PERP_ACCOUNT_A, "emergency"), persistBeforeSend: async () => {} });
    notCounted(e, "account A's emergency");
    // and what was handed to the node mines: B's protect, and A gets protection (no double for A's repay)
    for (let i = 0; i < 6; i++) {
      await r.node.mine();
      await r.d.dispatch({ record: { ...a, status: "FAILED", attempts: 2, sentNonce: 18 }, persistBeforeSend: async () => {} });
    }
    await r.node.mineAll();
    assert.ok(r.minedRungs(PERP_ACCOUNT_B).includes(REPAY), `B's repay never mined: ${JSON.stringify(r.minedRungs(PERP_ACCOUNT_B))}`);
    assert.ok(r.minedRungs(PERP_ACCOUNT_A).filter((x) => x === REPAY).length <= 1, `two repay protects for A: ${JSON.stringify(r.minedRungs(PERP_ACCOUNT_A))}`);
    assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the scene's lie was served (it tests nothing otherwise)");
  });

  for (const persistent of [true, false]) {
    it(`S2 (F1): a latest backend 70 behind${persistent ? "" : " for one read"}, the original pooled at the pin — one protect`, async () => {
      const r = rig({ seed: 100 });
      await r.d.init();
      r.evm.scene(PERP_ACCOUNT_A, 10);
      const a = record(PERP_ACCOUNT_A, "repay");
      const first = await r.d.dispatch({ record: a, persistBeforeSend: async () => {} });
      assert.equal(first.status, "SENT");
      assert.equal(r.node.pending(KEEPER), 101, "the original is pooled at 100");
      if (persistent) r.node.backend.latest = (h) => h - 70;
      else r.node.script.latest = [30];
      let persisted: number | undefined;
      for (let i = 1; i <= 3; i++) {
        await r.d.dispatch({ record: { ...a, status: "FAILED", attempts: i, sentNonce: persisted ?? 100 }, persistBeforeSend: async (x) => void (persisted = x.nonce) });
      }
      r.node.backend.latest = undefined;
      await r.node.mineAll();
      assert.deepEqual(r.minedRungs(PERP_ACCOUNT_A), [REPAY], "exactly one repay protect for the one need");
      assert.ok(persisted === undefined || persisted >= 100, `the record's nonce was moved below the pin: ${persisted}`);
      assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the scene's lie was served (it tests nothing otherwise)");
    });
  }

  it("S3 (F3): an original repay and a later emergency — the original never mines after the emergency, and the emergency is planned only after the repay's action landed", async () => {
    const r = rig({ seed: 10 });
    r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.grant!.reduceSzPerPeriod = 200n; // the emergency leaves a position
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.node.script.latest = [18]; // inside the believable bound (+8): the allocation takes it, holes 10..17 open below
    const a = record(PERP_ACCOUNT_A, "repay");
    const first = await r.d.dispatch({ record: a, persistBeforeSend: async () => {} });
    assert.equal(first.status, "SENT");
    const original = (first as { txHash: Hex }).txHash;
    const at = r.node.submissions.find((x) => x.tx.hash === original)!.tx.nonce;
    assert.equal(at, 18, "the lie reached the decision: the repay was allocated at the lied nonce");
    for (let i = 1; i <= 3; i++) {
      await r.d.dispatch({ record: { ...a, status: "FAILED", attempts: i, sentNonce: at }, persistBeforeSend: async () => {} });
      await r.node.mine();
    }
    r.evm.scene(PERP_ACCOUNT_A, 40);
    const e = await r.d.dispatch({ record: record(PERP_ACCOUNT_A, "emergency"), persistBeforeSend: async () => {} });
    assert.equal(e.status, "SENT", "the last resort goes out");
    await r.node.mine(2);
    assert.ok(r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY), `the emergency mined (${JSON.stringify(r.minedRungs(PERP_ACCOUNT_A))})`);
    // the market stays deep and the owner has refilled the reserve; the keeper's later sends (other accounts'
    // protects, here plain self-transfers) fill the gap below the original
    r.evm.scene(PERP_ACCOUNT_A, 40);
    r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.spotE6 = 5_000_000_000n;
    for (let n = r.node.pending(KEEPER); n < 18; n++) await r.wallet.sendTransaction({ to: keeperAccount.address, value: 0n, nonce: n });
    await r.node.mineAll();
    const stale = r.node.mined.find((m) => m.hash === original);
    const em = r.node.protects(PERP_ACCOUNT_A).find((m) => r.node.rungOf(m) === EMERGENCY)!;
    assert.ok(!stale || stale.status === "0x0" || stale.nonce < em.nonce, `the original repay, sized before the emergency, mined at nonce ${stale?.nonce} after the emergency's ${em.nonce} (status ${stale?.status})`);
    // planning order (second session's review): if the repay mined, the emergency was signed only once its action had
    // landed (its block plus the CoreWriter delay), so the emergency was sized by a world that includes it
    if (stale && stale.status === "0x1") {
      const emSigned = r.node.submissions.find((x) => x.tx.hash === em.hash)!.tx.at;
      assert.ok(emSigned >= stale.block + 1n, `the emergency was signed at block ${emSigned}, before the repay's action landed (mined ${stale.block}, delay 1)`);
    }
    assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the scene's lie was served (it tests nothing otherwise)");
  });

  it("S4 (F4): the original pooled at a high tip, the base fee past its maxFee, the tip estimate down — the emergency still gets out", async () => {
    const r = rig({ blockSeconds: 30n, tipEstimate: 50_000n });
    await r.tick(); // discover; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.tick(); // the repay protect is pooled at nonce 0 with tip 50,000
    assert.equal(r.node.pooled(KEEPER).length, 1);
    r.node.baseFee = 2_000_000n; // above the original's maxFee: it cannot mine as it stands
    r.node.tipEstimate = 1_000n;
    r.evm.scene(PERP_ACCOUNT_A, 40);
    for (let i = 0; i < 12; i++) {
      await r.node.mine();
      await r.tick();
    }
    await r.node.mine(2);
    assert.ok(r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY), `no emergency protect mined in 12 ticks: ${JSON.stringify(r.records())}`);
  });
});

describe("RT-20261128-1 on a pooled node: the wedge and its bypasses", () => {
  const cases: { name: string; lie: number; deepFirst: boolean; queuesGaps: boolean; fillerFails?: number }[] = [
    { name: "W (the wedge, e63876a): one latest read of 5, the gapped send refused", lie: 5, deepFirst: false, queuesGaps: false },
    { name: "A (fc399e3): one latest read of 20 — a gap over 8", lie: 20, deepFirst: false, queuesGaps: false },
    { name: "B (fc399e3): one latest read of 1 and three refused fillers", lie: 1, deepFirst: false, queuesGaps: false, fillerFails: 3 },
    { name: "C (a66563d): one latest read of 20 at the emergency record's own allocation", lie: 20, deepFirst: true, queuesGaps: false },
    { name: "Q: the wedge's lie (on latest) with the gapped send QUEUED, as a node does by default", lie: 5, deepFirst: false, queuesGaps: true },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const r = rig({ blockSeconds: 30n, queuesGaps: c.queuesGaps });
      let fails = c.fillerFails ?? 0;
      r.node.refuse = (tx) => (tx.kind === "self" && fails > 0 ? (fails--, "insufficient funds for gas * price + value") : null);
      await r.tick(); // discover; healthy
      if (c.deepFirst) {
        r.evm.scene(PERP_ACCOUNT_A, 40);
        r.node.script.latest = [c.lie];
        await r.tick();
        for (let i = 0; i < 12; i++) {
          await r.node.mine();
          await r.tick();
        }
      } else {
        r.evm.scene(PERP_ACCOUNT_A, 10);
        r.node.script.latest = [c.lie];
        await r.tick();
        for (let i = 0; i < 6; i++) {
          await r.node.mine();
          await r.tick();
        }
        r.evm.scene(PERP_ACCOUNT_A, 40);
        for (let i = 0; i < 6; i++) {
          await r.node.mine();
          await r.tick();
        }
      }
      await r.node.mine(2);
      const rungs = r.minedRungs(PERP_ACCOUNT_A);
      assert.ok(rungs.length > 0, `no protect ever mined once the RPC was honest — wedged: ${JSON.stringify(r.records())}`);
      assert.equal(r.heldEmergency().length, 0, `the emergency rung is held behind a record whose nonce cannot mine: ${JSON.stringify(r.records())}`);
      assert.ok(rungs.includes(EMERGENCY), `the emergency never mined: rungs ${JSON.stringify(rungs)}, ${JSON.stringify(r.records())}`);
      if (!c.deepFirst) assert.ok(rungs.filter((x) => x === REPAY).length <= 1, `two repay protects for one need: ${JSON.stringify(rungs)}`);
      assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the scene's lie was served (it tests nothing otherwise)");
    });
  }
});

describe("RT-20261128-1 on a pooled node: lies on the LATEST nonce (the fifth design reads no pending nonce)", () => {
  it("L1: latest (and the at-block read) answer one past an unmined original — it is not 'consumed': one protect", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    const first = await r.d.dispatch({ record: a, persistBeforeSend: async () => {} });
    assert.equal(first.status, "SENT");
    r.node.backend.latest = (h) => h + 1;
    r.node.backend.at = (h) => h + 1;
    for (let i = 1; i <= 3; i++) {
      await r.d.dispatch({ record: { ...a, status: "FAILED", attempts: i, sentNonce: 10 }, persistBeforeSend: async () => {} });
    }
    r.node.backend = {};
    await r.node.mineAll();
    assert.deepEqual(r.minedRungs(PERP_ACCOUNT_A), [REPAY], "a lie that the nonce is consumed re-planned a second protect beside the original");
    assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the scene's lie was served (it tests nothing otherwise)");
  });

  const highLies: { name: string; lie: (h: number) => number }[] = [
    { name: "+5", lie: (h) => h + 5 },
    { name: "+20", lie: (h) => h + 20 },
    { name: "+1,000,000", lie: (h) => h + 1_000_000 },
  ];
  for (const c of highLies) {
    it(`L2: latest answers ${c.name} for the first three reads, the gapped send refused — protection still comes, the emergency is not held`, async () => {
      const r = rig({ blockSeconds: 30n, queuesGaps: false });
      await r.tick();
      r.evm.scene(PERP_ACCOUNT_A, 10);
      let lies = 3;
      r.node.backend.latest = (h) => (lies-- > 0 ? c.lie(h) : h);
      for (let i = 0; i < 6; i++) {
        await r.tick();
        await r.node.mine();
      }
      r.evm.scene(PERP_ACCOUNT_A, 40);
      for (let i = 0; i < 6; i++) {
        await r.tick();
        await r.node.mine();
      }
      await r.node.mine(2);
      const rungs = r.minedRungs(PERP_ACCOUNT_A);
      assert.equal(r.heldEmergency().length, 0, `held: ${JSON.stringify(r.records())}`);
      assert.ok(rungs.includes(EMERGENCY), `the emergency never mined: ${JSON.stringify(rungs)} ${JSON.stringify(r.records())}`);
      assert.ok(rungs.filter((x) => x === REPAY).length <= 1, `two repay protects for one need: ${JSON.stringify(rungs)}`);
      assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the scene's lie was served (it tests nothing otherwise)");
    });
  }

  it("L3: latest lags 70 behind for the whole scene, the journal seeded from it — one repay, the emergency mines", async () => {
    const r = rig({ blockSeconds: 30n, seed: 100 });
    r.node.backend.latest = (h) => Math.max(0, h - 70);
    r.node.backend.at = (h) => Math.max(0, h - 70);
    await r.tick();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    for (let i = 0; i < 6; i++) {
      await r.tick();
      await r.node.mine();
    }
    r.evm.scene(PERP_ACCOUNT_A, 40);
    for (let i = 0; i < 6; i++) {
      await r.tick();
      await r.node.mine();
    }
    await r.node.mine(2);
    const rungs = r.minedRungs(PERP_ACCOUNT_A);
    // a send refused "nonce too low" never mines (the node refuses it); what counts is what mined
    assert.ok(rungs.includes(EMERGENCY), `the emergency never mined: ${JSON.stringify(rungs)} ${JSON.stringify(r.records())}`);
    assert.ok(rungs.filter((x) => x === REPAY).length <= 1, `two repay protects for one need: ${JSON.stringify(rungs)}`);
    assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the scene's lie was served (it tests nothing otherwise)");
  });
});

describe("RT-20261128-1 on a pooled node: lagging receipts and lost replies (v5.1)", () => {
  it("R1: the repay mined but a lagging receipt backend hides it, latest is honest past it — the last resort is not planned before the repay's action lands", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const sent = await r.d.dispatch({ record: record(PERP_ACCOUNT_A, "repay"), persistBeforeSend: async () => {} });
    const repayHash = (sent as { txHash: Hex }).txHash;
    await r.node.mine(); // the repay mines at B; its action lands at B + 1
    const minedAt = r.node.mined.find((m) => m.hash === repayHash)!.block;
    r.node.backend.receipt = (h) => h !== repayHash; // the receipt backend lags behind the block
    r.evm.scene(PERP_ACCOUNT_A, 40);
    const em = record(PERP_ACCOUNT_A, "emergency");
    let e = await r.d.dispatch({ record: em, persistBeforeSend: async () => {}, replaceInFlight: true });
    for (let i = 0; i < 4 && e.status !== "SENT"; i++) {
      await r.node.mine();
      e = await r.d.dispatch({ record: em, persistBeforeSend: async () => {}, replaceInFlight: true });
    }
    await r.node.mineAll();
    // what the node TOOK (a replacement under the spent nonce is refused "nonce too low" and can never land)
    const taken = r.node.submissions.filter((x) => x.tx.kind === "protect" && x.tx.hash !== repayHash && !/nonce too low|underpriced|already known/.test(x.outcome));
    assert.ok(taken.length > 0, `the emergency never went out: ${JSON.stringify(e)}`);
    assert.ok(taken.every((x) => x.tx.at >= minedAt + 1n), `an emergency the node took was signed at ${JSON.stringify(taken.map((x) => String(x.tx.at)))}, before the repay's action landed (mined ${minedAt})`);
    assert.ok(r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY), "and it mined");
  });

  it("R2: the node took the repay but the reply was lost — the replay re-broadcasts the same bytes, one protect", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.node.loseReplies = 1;
    const a = record(PERP_ACCOUNT_A, "repay");
    const first = await r.d.dispatch({ record: a, persistBeforeSend: async () => {} });
    assert.equal(first.status, "FAILED", "the caller saw a transport error");
    const replay = await r.d.dispatch({ record: { ...a, status: "FAILED", attempts: 1, sentNonce: 10 }, persistBeforeSend: async () => {} });
    assert.equal((replay as { waiting?: boolean }).waiting, true);
    await r.node.mineAll();
    assert.deepEqual(r.minedRungs(PERP_ACCOUNT_A), [REPAY]);
  });
});

describe("RT-20261128-1 v5.1: rule 4's converse (second session, 2026-11-29)", () => {
  it("the node mines the ORIGINAL repay over the last resort's accepted replacement — once the repay has landed, an emergency still goes out and mines", async () => {
    const r = rig({ blockSeconds: 30n });
    await r.tick(); // discover; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.tick(); // the repay is pooled at 0
    r.node.originalWins = true;
    r.evm.scene(PERP_ACCOUNT_A, 40);
    await r.tick(); // the emergency replaces at 0 — accepted, but the original is kept
    assert.ok(r.node.submissions.some((x) => /original .* kept/.test(x.outcome)), "the replacement was accepted and the original kept (the scene is live)");
    r.node.originalWins = false;
    for (let i = 0; i < 12; i++) {
      await r.node.mine();
      r.evm.scene(PERP_ACCOUNT_A, 40); // the market stays deep after the repay lands
      await r.tick();
    }
    await r.node.mine(2);
    const rungs = r.minedRungs(PERP_ACCOUNT_A);
    assert.equal(rungs[0], REPAY, "the original repay mined first");
    assert.ok(rungs.includes(EMERGENCY), `no emergency mined after the repay won its nonce: rungs ${JSON.stringify(rungs)}, ${JSON.stringify(r.records())}`);
  });
});
