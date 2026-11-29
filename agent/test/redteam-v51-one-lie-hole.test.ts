/**
 * Red team 2026-11-29 (second session), RT-20261128-1 v5.1 (8435714): two ways ONE lie leaves a hole the keeper never
 * fills again, so every protect after it — the last resort included — queues behind it even once the node is honest.
 *
 *  F1 — the startup seed. `init` seeds `next = min(latest, atHead + MAX_LATEST_JUMP)`, and when the at-head read fails
 *       `atHead = latest` (dispatcher.ts init): one latest answer of 1,000,000 plus one failed at-head read seeds the
 *       journal there while the chain is at 100. `unstick` fills at most MAX_HOLE_FILL holes per attempt, filler
 *       receipts never raise the floor, and MAX_JOURNAL_VERSIONS (512) live versions stop the journal.
 *  F2 — one fabricated receipt. `minedAt` raises the floor past nonce n on a receipt for the keeper's protect that the
 *       node never forwarded; `unstick` starts at max(from, floor), so n is never re-broadcast or filled, and the
 *       re-planned protect at n + 1 waits behind it for good.
 *
 * Passing = the attack fails: after the lie, with an honest node, a protect for the account mines. Controls: the same
 * scenes with no lie.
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

/** Replays the record's dispatch with an honest node, one block per attempt, until a protect for A mines. */
async function replayUntilMined(r: ReturnType<typeof rig>, rung: HfRungId, startNonce: number | undefined, attempts: number) {
  const a = record(PERP_ACCOUNT_A, rung);
  let sentNonce = startNonce;
  let last = "";
  for (let i = 0; i < attempts && r.node.protects(PERP_ACCOUNT_A).length === 0; i++) {
    const res = await r.d.dispatch({ record: { ...a, status: i ? "FAILED" : "PENDING", attempts: i, sentNonce }, persistBeforeSend: async (x) => void (sentNonce = x.nonce) });
    last = JSON.stringify(res);
    await r.node.mine(1);
  }
  return { last, sentNonce };
}

describe("RT-20261128-1 v5.1: one lie, a hole that is never filled", () => {
  for (const lie of [true, false]) {
    it(`F1${lie ? "" : " control"}: ${lie ? "a seeded latest of 1,000,000 with a failed at-head read" : "an honest startup"} — a protect still mines within 120 attempts`, async () => {
      const r = rig({ seed: 100 });
      if (lie) {
        r.node.script.latest = [1_000_000];
        let once = true;
        r.node.backend.at = (h) => {
          if (once) {
            once = false;
            throw new Error("header not found");
          }
          return h;
        };
      }
      await r.d.init();
      if (lie) assert.ok(r.node.reads.some((x) => x.served !== x.honest), "the lie was served (v5.1+: no longer seeds the journal, so this checks the read)");
      r.evm.scene(PERP_ACCOUNT_A, 10);
      const { last, sentNonce } = await replayUntilMined(r, "repay", undefined, 120);
      assert.ok(r.node.protects(PERP_ACCOUNT_A).length > 0, `no protect mined; sent at ${sentNonce}; live versions ${r.journal.state()!.sends.length}; last: ${last}`);
    });
  }

  for (const lie of [true, false]) {
    it(`F2${lie ? "" : " control"}: ${lie ? "one fabricated receipt for a protect the node never forwarded" : "no fabricated receipt"} — a protect still mines afterwards`, async () => {
      const r = rig({ seed: 10 });
      await r.d.init();
      r.evm.scene(PERP_ACCOUNT_A, 10);
      const a = record(PERP_ACCOUNT_A, "repay");
      let sentNonce: number | undefined;
      assert.equal((await r.d.dispatch({ record: a, persistBeforeSend: async (x) => void (sentNonce = x.nonce) })).status, "SENT");
      const p = r.node.pooled(KEEPER)[0]!;
      if (lie) {
        r.node.drop(p.hash); // the node took it and never forwarded it
        r.evm.chain.receipts.set(p.hash.toLowerCase(), { status: "0x1", blockNumber: r.evm.chain.blockNumber }); // and fabricates its receipt
        await r.d.dispatch({ record: { ...a, status: "FAILED", attempts: 1, sentNonce }, persistBeforeSend: async () => {} });
        assert.equal(r.journal.state()!.floor, 11, "the lie was served: the floor rose past 10");
        r.evm.chain.receipts.delete(p.hash.toLowerCase()); // honest from here on
      }
      r.evm.advance(2n, 2n); // past the CoreWriter delay of the "mined" protect: it re-plans
      r.evm.scene(PERP_ACCOUNT_A, 40); // the repay never landed; the loss deepened
      const later = record(PERP_ACCOUNT_A, "emergency");
      let n2: number | undefined;
      let last = "";
      for (let i = 0; i < 40 && r.node.protects(PERP_ACCOUNT_A).length === 0; i++) {
        const res = await r.d.dispatch({ record: { ...later, status: i ? "FAILED" : "PENDING", attempts: i, sentNonce: n2 }, persistBeforeSend: async (x) => void (n2 = x.nonce), replaceInFlight: true });
        last = JSON.stringify(res);
        await r.node.mine(1);
      }
      assert.ok(r.node.protects(PERP_ACCOUNT_A).length > 0, `no protect mined; the last resort sent at ${n2}; node latest ${r.node.latest(KEEPER)}; last: ${last}`);
    });
  }
});
