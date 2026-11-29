/**
 * RT-20261128-1, fifth design (founder, 2026-11-29): the perps keeper's nonces come from its own journal of signed sends
 * (agent/src/perps/sendJournal.ts), never from the node's pending count. These pin the rules one by one on the pooled
 * node (test/perpsMempoolNode.ts); the end-to-end scenes are in perps-nonce-pool-scenes.test.ts. This file replaces the
 * tests of the second design (21c6135: fill the gap and replay under the pin), which the scenes showed bypassable.
 */
import { describe, it } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createWalletClient, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import type { HfRungId } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import { KeeperPerpsDispatcher, MAX_HOLE_FILL, MAX_LATEST_JUMP, type PerpsDispatchRecord } from "../src/perps/dispatcher.js";
import { PerpsReader } from "../src/perps/reader.js";
import { MemoryPerpSendJournal, applyAdd, applyFloor, storePerpSendJournal } from "../src/perps/sendJournal.js";
import { KeeperStore, validateState, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { MempoolNode, type MempoolNodeOpts } from "./perpsMempoolNode.js";
import { FakeHyperEvm, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, VENUE, rung0 } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;

function rig(o: MempoolNodeOpts & { seed?: number } = {}) {
  const evm = new FakeHyperEvm();
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
  const node = new MempoolNode(evm, { coreWriterDelay: 1, ...o });
  if (o.seed) node.seed(KEEPER, o.seed);
  const client = evm.chain.publicClient();
  const journal = new MemoryPerpSendJournal();
  const d = new KeeperPerpsDispatcher({
    client,
    wallet: createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() }),
    keeper: KEEPER,
    venue: VENUE,
    reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    deriskFractionBps: 3_333,
    planMarginBps: 50,
    actionDelayBlocks: 1,
    deadlineMs: 5_000,
    log: new Logger(memorySink().sink, "debug", { svc: "test" }),
    journal,
  });
  return { evm, node, d, journal };
}

let seq = 0;
const record = (account: Address, rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord =>
  ({
    key: `${account}:1:${++seq}:${rung}`,
    account,
    episode: 1,
    seq,
    action: rung,
    rung,
    hf: 1.5,
    status: "PENDING",
    attempts: 0,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    disarmHf: rung0(rung).disarmHfBps / 10_000,
    ...over,
  }) as PerpsDispatchRecord;

const go = (r: ReturnType<typeof rig>, rec: PerpsDispatchRecord) => r.d.dispatch({ record: rec, persistBeforeSend: async () => {} });

describe("RT-20261128-1, fifth design: the journal of signed sends", () => {
  it("the node's pending count is never read — not at allocation, not when judging a send (only once at startup, to decide whether to flush)", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    const atStartup = r.node.reads.filter((x) => x.tag === "pending").length;
    assert.ok(atStartup <= 1);
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    await go(r, a);
    await go(r, { ...a, status: "FAILED", attempts: 1, sentNonce: 10 });
    assert.equal(r.node.reads.filter((x) => x.tag === "pending").length, atStartup, "no pending read after startup");
  });

  it(`a latest read more than ${MAX_LATEST_JUMP} past the journal is not believed for an allocation; within it, it is`, async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.evm.scene(PERP_ACCOUNT_B, 10);
    r.node.script.latest = [10 + MAX_LATEST_JUMP + 1];
    assert.equal((await go(r, record(PERP_ACCOUNT_A, "repay"))).status, "SENT");
    assert.equal(r.node.pooled(KEEPER).at(-1)!.nonce, 10, "far jump ignored: sent at the journal's next");
    r.node.script.latest = [11 + MAX_LATEST_JUMP];
    assert.equal((await go(r, record(PERP_ACCOUNT_B, "repay"))).status, "SENT");
    assert.equal(r.node.submissions.at(-1)!.tx.nonce, 11 + MAX_LATEST_JUMP, "a jump within the bound is believed");
  });

  it("a send with no receipt and latest at or below its nonce is re-broadcast as itself — never re-planned beside it", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    const sent = await go(r, a);
    const hash = (sent as { txHash: Hex }).txHash;
    r.node.pool.get(KEEPER)!.clear(); // the node forgets it
    const replay = await go(r, { ...a, status: "FAILED", attempts: 1, sentNonce: 10 });
    assert.equal(replay.status, "FAILED");
    assert.equal((replay as { waiting?: boolean }).waiting, true);
    assert.equal(r.node.pooled(KEEPER).length, 1);
    assert.equal(r.node.pooled(KEEPER)[0]!.hash, hash, "the same bytes, not a second protect");
    await r.node.mineAll();
    assert.equal(r.node.protects(PERP_ACCOUNT_A).length, 1);
  });

  it(`un-journaled holes below a send are filled with self-transfers (at most ${MAX_HOLE_FILL} per attempt); a journaled nonce is never filled`, async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.node.script.latest = [14]; // a believable jump: the protect goes out at 14 behind four holes
    const a = record(PERP_ACCOUNT_A, "repay");
    await go(r, a);
    assert.equal(r.node.submissions.at(-1)!.outcome, "queued");
    await go(r, { ...a, status: "FAILED", attempts: 1, sentNonce: 14 });
    assert.deepEqual(r.node.pooled(KEEPER).map((x) => [x.nonce, x.kind]), [[10, "self"], [11, "self"], [12, "self"], [13, "self"], [14, "protect"]]);
    await r.node.mineAll();
    assert.equal(r.node.protects(PERP_ACCOUNT_A).length, 1);
  });

  it("latest past a send with no receipt for any journaled version is not 'consumed': it waits (fail closed), no second protect", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    await go(r, a);
    r.node.backend.latest = (h) => h + 3;
    const replay = await go(r, { ...a, status: "FAILED", attempts: 1, sentNonce: 10 });
    assert.match((replay as { error: string }).error, /not read as consumed until the node refuses the keeper's own bytes as spent/);
    assert.equal((replay as { waiting?: boolean }).waiting, true);
    assert.equal(r.node.pooled(KEEPER).length, 1);
  });

  it(`a send priced under the base fee is replaced at its own nonce, both fees at least 112.5 % of it`, async () => {
    const r = rig({ seed: 10, tipEstimate: 50_000n });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    await go(r, a);
    const old = r.node.pooled(KEEPER)[0]!;
    r.node.baseFee = old.maxFee + 1n;
    r.node.tipEstimate = 1_000n;
    await go(r, { ...a, status: "FAILED", attempts: 1, sentNonce: 10 });
    const now = r.node.pooled(KEEPER)[0]!;
    assert.equal(now.nonce, 10);
    assert.notEqual(now.hash, old.hash, "replaced");
    assert.ok(now.tip * 1000n >= old.tip * 1125n && now.maxFee * 1000n >= old.maxFee * 1125n);
    await r.node.mineAll();
    assert.equal(r.node.protects(PERP_ACCOUNT_A).length, 1);
  });

  it("a recovered position whose own send is priced out cancels it at its nonce instead of ending beside it", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    await go(r, a);
    r.node.baseFee = r.node.pooled(KEEPER)[0]!.maxFee + 1n; // the send cannot mine as it stands
    r.evm.scene(PERP_ACCOUNT_A, 0); // the position recovered
    const res = await go(r, { ...a, status: "FAILED", attempts: 1, sentNonce: 10 });
    assert.equal(res.status, "FAILED");
    assert.equal((res as { waiting?: boolean }).waiting, true, "not SUPERSEDED while its send can still land");
    assert.equal(r.node.pooled(KEEPER)[0]!.kind, "self", "a canceller replaced it");
    await r.node.mineAll();
    assert.equal(r.node.protects(PERP_ACCOUNT_A).length, 0);
  });

  it("a send above the base fee that has not mined is never replaced on age alone (no compounding bumps)", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    await go(r, a);
    const first = r.node.pooled(KEEPER)[0]!;
    for (let i = 1; i <= 6; i++) {
      r.evm.advance(1n, 1n); // blocks pass; nothing mines it (the node holds it)
      await go(r, { ...a, status: "FAILED", attempts: i, sentNonce: 10 });
    }
    assert.equal(r.node.pooled(KEEPER)[0]!.hash, first.hash, "the same bytes, re-broadcast — no replacement");
  });

  it("a journal seeded behind the node (a lagging latest) is walked forward by the node's refusals of its own flush bytes, never by a number", async () => {
    const r = rig({ seed: 40 });
    r.node.backend.latest = (h) => h - 30; // seeded 30 behind; the pool is honest
    r.node.backend.at = (h) => h - 30;
    await r.d.init();
    assert.equal(r.journal.state()!.floor, 0, "no node answer moves the floor");
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const gated = await go(r, record(PERP_ACCOUNT_A, "repay"));
    assert.equal((gated as { waiting?: boolean }).waiting, true, "the flush settles, then the CoreWriter delay");
    r.evm.advance(2n, 2n);
    const sent = await go(r, record(PERP_ACCOUNT_A, "repay"));
    assert.equal(sent.status, "SENT", JSON.stringify(sent));
    assert.equal(r.node.submissions.at(-1)!.tx.nonce, 40, "sent at the node's real next nonce");
    assert.equal(r.journal.state()!.floor, 0);
  });

  it("one lying 'nonce too low: next nonce N' on a fresh send moves only the journal's next nonce, at most MAX_LATEST_JUMP", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    let once = true;
    r.node.refuse = (tx) => (once && tx.kind === "protect" ? ((once = false), "nonce too low: next nonce 1000000, tx nonce 10") : null);
    const first = await go(r, record(PERP_ACCOUNT_A, "repay"));
    assert.equal((first as { waiting?: boolean }).waiting, true);
    assert.equal(r.journal.state()!.floor, 0);
    assert.ok(r.journal.state()!.next <= 10 + MAX_LATEST_JUMP, `next ${r.journal.state()!.next}`);
  });

  it("the journal: next moves past each send; the floor prunes only well below it; the store validates it", () => {
    const v = (nonce: number) => ({ nonce, hash: ("0x" + "ab".repeat(32)) as Hex, raw: "0x" as Hex, maxFee: "2", tip: "1", kind: "protect" as const, key: "k", atBlock: "1" });
    let s = applyAdd(null, v(5));
    assert.deepEqual([s.next, s.floor], [6, 0]);
    s = applyAdd(s, v(7));
    assert.equal(s.next, 8);
    assert.throws(() => applyAdd(applyFloor(s, 7)!, v(6)), /every nonce below 7 is mined/);
    assert.equal(applyFloor(s, 7)!.sends.length, 2, "kept below the floor for late judgement");
    assert.equal(applyFloor(s, 200)!.sends.length, 0);
    const doc = { ...emptyState(), perpSends: s };
    assert.deepEqual(validateState(JSON.parse(JSON.stringify(doc))).perpSends, s);
    assert.throws(() => validateState({ ...doc, perpSends: { ...s, next: 3 } }), /perpSends/);
  });

  it("rule 4: the last resort replaces another rung's unmined protect at ITS nonce, fees at least 112.5 %, and exactly one of the two mines", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await go(r, record(PERP_ACCOUNT_A, "repay"));
    const repay = r.node.pooled(KEEPER)[0]!;
    r.evm.scene(PERP_ACCOUNT_A, 40);
    const e = await r.d.dispatch({ record: record(PERP_ACCOUNT_A, "emergency"), persistBeforeSend: async () => {}, replaceInFlight: true });
    assert.equal(e.status, "SENT");
    const em = r.node.pooled(KEEPER)[0]!;
    assert.equal(em.nonce, repay.nonce, "the same nonce: the two cannot both mine");
    assert.ok(em.tip * 1000n >= repay.tip * 1125n && em.maxFee * 1000n >= repay.maxFee * 1125n, "fees at least 112.5 % of the repay's");
    await r.node.mineAll();
    const rungs = r.node.protects(PERP_ACCOUNT_A).map((m) => r.node.rungOf(m));
    assert.deepEqual(rungs, [3], "the emergency alone mined");
  });

  it("a record held at the attempt cap keeps its send alive: on price evidence `maintain` cancels it at its nonce — it never re-plans", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const a = record(PERP_ACCOUNT_A, "repay");
    await go(r, a);
    const held = r.node.pooled(KEEPER)[0]!;
    r.node.baseFee = held.maxFee * 2n; // priced out: it would hold every later nonce, another account's included
    await r.d.maintain({ ...a, status: "FAILED", attempts: 3, sentNonce: 10 });
    const now = r.node.pooled(KEEPER)[0]!;
    assert.equal(now.nonce, 10);
    assert.equal(now.kind, "self", "a canceller, not a re-planned protect");
    await r.node.mineAll();
    assert.equal(r.node.protects(PERP_ACCOUNT_A).length, 0);
  });

  it("a journal write that throws means no broadcast", async () => {
    const r = rig({ seed: 10 });
    await r.d.init();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.journal.add = async () => {
      throw new Error("disk full");
    };
    const res = await go(r, record(PERP_ACCOUNT_A, "repay"));
    assert.equal(res.status, "FAILED");
    assert.match((res as { error: string }).error, /send journal write failed/);
    assert.equal(r.node.submissions.length, 0, "nothing reached the node");
  });

  it("the store-backed journal is written before the broadcast and survives a reopen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "perp-journal-"));
    try {
      const path = join(dir, "store.json");
      const store = new KeeperStore<Address, Hex>(path);
      await store.open();
      const journal = storePerpSendJournal(store);
      const evm = new FakeHyperEvm();
      evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
      evm.scene(PERP_ACCOUNT_A, 10);
      const node = new MempoolNode(evm, { coreWriterDelay: 1 });
      node.seed(KEEPER, 10);
      let journaledAtBroadcast = -1;
      node.refuse = () => {
        journaledAtBroadcast = store.snapshotPerpSends()?.sends.length ?? 0;
        return null;
      };
      const client = evm.chain.publicClient();
      const d = new KeeperPerpsDispatcher({
        client,
        wallet: createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() }),
        keeper: KEEPER,
        venue: VENUE,
        reader: new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null }),
        valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
        deriskFractionBps: 3_333,
        planMarginBps: 50,
        actionDelayBlocks: 1,
        deadlineMs: 5_000,
        log: new Logger(memorySink().sink, "debug", { svc: "test" }),
        journal,
      });
      await d.init();
      const res = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay"), persistBeforeSend: async () => {} });
      assert.equal(res.status, "SENT");
      assert.equal(journaledAtBroadcast, 1, "the version was in the store when the node saw it");
      await store.close();
      const again = new KeeperStore<Address, Hex>(path);
      await again.open();
      const kept = again.snapshotPerpSends()!;
      assert.equal(kept.sends.length, 1);
      assert.equal(kept.sends[0]!.nonce, 10);
      assert.equal(kept.next, 11);
      await again.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the startup flush is worked in ONE pass: 128 fillers priced out by a 25 % fee rise still let a protect mine within 5 blocks", async () => {
    const r = rig({ seed: 10 });
    const w = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: r.evm.chain.transport() });
    // a previous process's stale send at 10, priced under the base fee; the store that knew it is gone
    await r.evm.chain.onSendRawTransaction!((await w.signTransaction({ to: KEEPER, value: 0n, nonce: 10, gas: 21_000n, maxFeePerGas: 500_000n, maxPriorityFeePerGas: 1_000n, chainId: hyperEvm.id, type: "eip1559" } as never)) as Hex);
    await r.d.init(undefined, { accounts: 120 });
    assert.equal(r.journal.state()!.flush!.nonces.length, 128);
    r.node.baseFee = (r.node.baseFee * 125n) / 100n;
    r.evm.scene(PERP_ACCOUNT_A, 40);
    const em = record(PERP_ACCOUNT_A, "emergency");
    for (let i = 0; i < 5 && r.node.protects(PERP_ACCOUNT_A).length === 0; i++) {
      await r.d.dispatch({ record: em, persistBeforeSend: async () => {}, replaceInFlight: true });
      await r.node.mine();
    }
    assert.ok(r.node.protects(PERP_ACCOUNT_A).length > 0, `no protect within 5 blocks; still pooled ${r.node.pooled(KEEPER).length}`);
  });
});
