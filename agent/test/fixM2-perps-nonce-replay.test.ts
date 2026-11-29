/**
 * AUDIT-2026-11-16 K-M2, the perps half. The Base dispatcher got a replay guard; `agent/src/perps/dispatcher.ts`
 * had the same shape and none. A `protect` that went out while its record stayed PENDING (a deadline error after
 * the broadcast, a watchdog-aborted tick) was re-planned on resume against a world the first send had not yet
 * changed — on HyperEVM that window is wide, because the CoreWriter action lands blocks AFTER the receipt — and a
 * second full-size `protect` went out beside it: the reserve moved twice, or twice the size was closed.
 *
 * The rig is the perps dispatcher over the HyperEVM fake, with its `latest` nonce and receipt reads faultable. Since
 * RT-20261128-1's fifth design (2026-11-29) what is under a persisted nonce is told by the keeper's journal of signed
 * sends and their receipts, never by the node's pending count; an unmined send is shown on the pooled node.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import type { HfRungId } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import { KeeperPerpsDispatcher, type PerpsDispatchRecord } from "../src/perps/dispatcher.js";
import { PerpsReader } from "../src/perps/reader.js";
import type { Address } from "../src/types/evm.js";
import { FakeHyperEvm, PERP_ACCOUNT_A, PERP_OWNER_A, RESERVE0, VENUE, rung0 } from "./perpsFixtures.js";
import { MempoolNode } from "./perpsMempoolNode.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
const DELAY = 5;

function rig() {
  const evm = new FakeHyperEvm();
  const faults = { latest: 0, pending: 0, atBlock: 0, receipt: 0 };
  /** Transactions the node holds unmined on top of `latest` (what `pending` adds). */
  const mempool = { held: 0 };
  const orig = evm.chain.request.bind(evm.chain);
  const latest = () => evm.chain.txCount.get(KEEPER) ?? 0;
  evm.chain.request = async (args: { method: string; params?: unknown }) => {
 const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionReceipt" && faults.receipt-- > 0) throw new Error("mock: receipt read failed");
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER) {
      const tag = String(p[1] ?? "latest");
      if (tag === "pending") {
        if (faults.pending-- > 0) throw new Error("mock: pending nonce read failed");
        return `0x${(latest() + mempool.held).toString(16)}`;
      }
      if (tag === "latest") {
        if (faults.latest-- > 0) throw new Error("mock: latest nonce read failed");
        return `0x${latest().toString(16)}`;
      }
      if (faults.atBlock-- > 0) throw new Error("mock: historical state not served");
      // the keeper's nonce AT a block: the sends whose receipts are at or before it
      const at = BigInt(tag);
      const n = evm.sent.filter((s) => s.from.toLowerCase() === KEEPER && evm.chain.receipts.get(s.hash.toLowerCase())!.blockNumber <= at).length;
      return `0x${n.toString(16)}`;
    }
    return orig(args as never);
  };
  const client = evm.chain.publicClient();
  const wallet = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const d = new KeeperPerpsDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    venue: VENUE,
    reader,
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    deriskFractionBps: 3_333,
    planMarginBps: 50,
    actionDelayBlocks: DELAY,
    deadlineMs: 5_000,
    log: new Logger(memorySink().sink, "debug", { svc: "test" }),
  });
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  evm.scene(PERP_ACCOUNT_A, 10);
  return { evm, d, faults, mempool };
}

const record = (rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord => ({
  key: `${PERP_ACCOUNT_A}:1:1:repay`,
  account: PERP_ACCOUNT_A,
  episode: 1,
  seq: 1,
  action: "repay",
  rung,
  hf: 1.5,
  status: "PENDING",
  attempts: 0,
  createdAt: "2026-11-22T00:00:00.000Z",
  updatedAt: "2026-11-22T00:00:00.000Z",
  disarmHf: rung0(rung).disarmHfBps / 10_000,
  ...over,
});

describe("K-M2 (perps): a protect that may already be out is never sent a second time beside itself", () => {
  it("the first send was mined but its record stayed PENDING: the replay waits out the CoreWriter delay, then is sized by what landed", async () => {
    const { evm, d } = rig();
    // The first attempt: the nonce is persisted, the send goes out and is mined — and the record never learns it.
    let nonce: number | undefined;
    const first = await d.dispatch({ record: record("repay"), persistBeforeSend: async (i) => void (nonce = i.nonce) });
    assert.equal(first.status, "SENT");
    assert.equal(nonce, 0);
    assert.equal(evm.sent.length, 1);
    assert.equal(evm.pending.length, 1, "the CoreWriter action is queued: the spot reserve has NOT moved yet");
    const resumed = record("repay", { sentNonce: nonce });

    // Resume in the same block, and two blocks later: the world still looks untouched. Nothing more is sent.
    for (const blocks of [0n, 2n]) {
      evm.advance(blocks);
      const r = await d.dispatch({ record: resumed });
      assert.equal(r.status, "FAILED");
      assert.match((r as { error: string }).error, /under the persisted nonce 0 was mined within the last 5 block\(s\) — its CoreWriter action may not have landed yet; waiting rather than sending a second/);
      assert.equal(evm.sent.length, 1, "no second protect beside the first");
    }
    assert.equal(evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.grant!.topUpSpent, RESERVE0, "the budget was charged once");

    // The delay has passed and the action landed: the replay goes ahead, and the world it reads has no reserve
    // left to move — so what it does is decided by that world, not by the stale plan.
    evm.advance(BigInt(DELAY));
    evm.land();
    const after = await d.dispatch({ record: resumed });
    assert.doesNotMatch(JSON.stringify(after), /persisted nonce/, "the guard has let go");
    for (const s of evm.sent.slice(1)) assert.equal(s.topUpE6, 0n, "the reserve that already moved is never asked for again");
  });

  it("a journaled send under the persisted nonce is still unmined: wait for it, re-broadcasting the same bytes — never a second", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const node = new MempoolNode(evm);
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
      actionDelayBlocks: DELAY,
      deadlineMs: 5_000,
      log: new Logger(memorySink().sink, "debug", { svc: "test" }),
    });
    const first = await d.dispatch({ record: record("repay"), persistBeforeSend: async () => undefined });
    assert.equal(first.status, "SENT");
    const r = await d.dispatch({ record: record("repay", { status: "FAILED", attempts: 1, sentNonce: 0 }) });
    assert.equal(r.status, "FAILED");
    assert.match((r as { error: string }).error, /this record's send under nonce 0 is unmined \(latest 0\); the keeper's journaled sends up to it were re-broadcast — waiting/);
    assert.deepEqual(node.pooled().map((x) => x.hash), [(first as { txHash: Hex }).txHash], "only the first, as itself");
  });

  it("no send of the record is journaled under its nonce (it never broadcast): it plans afresh, at that same free nonce", async () => {
    const { evm, d } = rig();
    let nonce: number | undefined;
    const r = await d.dispatch({ record: record("repay", { sentNonce: 0 }), persistBeforeSend: async (i) => void (nonce = i.nonce) });
    assert.equal(r.status, "SENT");
    assert.equal(nonce, 0);
    assert.equal(evm.sent.length, 1);
    assert.equal(evm.sent[0]!.nonce, 0);
  });

  it("a receipt that cannot be read is a fate that cannot be told: fail closed, send nothing", async () => {
    const { evm, d, faults } = rig();
    const first = await d.dispatch({ record: record("repay"), persistBeforeSend: async () => undefined });
    assert.equal(first.status, "SENT");
    evm.advance(BigInt(DELAY));
    faults.receipt = 1;
    const b = await d.dispatch({ record: record("repay", { sentNonce: 0 }) });
    assert.equal(b.status, "FAILED");
    assert.match((b as { error: string }).error, /its receipts cannot be read \(fail closed\)/);
    assert.equal((b as { waiting?: boolean }).waiting, false, "counted, not a wait");
    assert.equal(evm.sent.length, 1);
  });

  it("a first send with no readable nonce is not made", async () => {
    const { evm, d, faults } = rig();
    faults.latest = 1;
    let persisted = false;
    const r = await d.dispatch({ record: record("repay"), persistBeforeSend: async () => void (persisted = true) });
    assert.equal(r.status, "FAILED");
    assert.match((r as { error: string }).error, /refusing to send: the keeper's nonce could not be read/);
    assert.equal(persisted, false);
    assert.equal(evm.sent.length, 0);
  });
});

describe("sendSettled: the replay guard's judgement with no send (the attempt cap asks it — review of RT-20261127-10)", () => {
  it("no nonce → settled; never journaled → settled; mined inside the CoreWriter delay → not; past it → settled; unreadable → not (fail closed); never sends", async () => {
    const { evm, d, faults } = rig();
    assert.equal(await d.sendSettled(record("repay")), true, "no nonce on the record: nothing can be out");
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), true, "nothing journaled under it: it never broadcast");
    const first = await d.dispatch({ record: record("repay"), persistBeforeSend: async () => undefined });
    assert.equal(first.status, "SENT");
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), false, "mined, CoreWriter delay still running");
    evm.advance(BigInt(DELAY));
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), true, "mined and past the delay");
    faults.receipt = 1;
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), false, "unreadable: fail closed");
    assert.equal(evm.sent.length, 1, "sendSettled itself never sends");
  });
});
