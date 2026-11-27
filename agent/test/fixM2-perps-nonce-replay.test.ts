/**
 * AUDIT-2026-11-16 K-M2, the perps half. The Base dispatcher got a replay guard; `agent/src/perps/dispatcher.ts`
 * had the same shape and none. A `protect` that went out while its record stayed PENDING (a deadline error after
 * the broadcast, a watchdog-aborted tick) was re-planned on resume against a world the first send had not yet
 * changed — on HyperEVM that window is wide, because the CoreWriter action lands blocks AFTER the receipt — and a
 * second full-size `protect` went out beside it: the reserve moved twice, or twice the size was closed.
 *
 * The rig is the perps dispatcher over the HyperEVM fake, with the keeper's nonce answered three ways: `latest`,
 * `pending` (scriptable, to hold a transaction unmined) and at a block number (from the receipts the fake wrote).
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

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
const DELAY = 5;

function rig() {
  const evm = new FakeHyperEvm();
  const faults = { latest: 0, pending: 0, atBlock: 0 };
  /** Transactions the node holds unmined on top of `latest` (what `pending` adds). */
  const mempool = { held: 0 };
  const orig = evm.chain.request.bind(evm.chain);
  const latest = () => evm.chain.txCount.get(KEEPER) ?? 0;
  evm.chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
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

  it("a transaction under the persisted nonce is still unmined: wait for it", async () => {
    const { evm, d, mempool } = rig();
    mempool.held = 1; // latest 0, pending 1
    const r = await d.dispatch({ record: record("repay", { sentNonce: 0 }) });
    assert.equal(r.status, "FAILED");
    assert.match((r as { error: string }).error, /under the persisted nonce 0 is still unmined \(latest 0, pending 1\) — waiting for it rather than sending a second/);
    assert.equal(evm.sent.length, 0);
  });

  it("the first send never reached the node: the replay goes out pinned to the SAME nonce, so the two can only collide", async () => {
    const { evm, d } = rig();
    let nonce: number | undefined;
    const r = await d.dispatch({ record: record("repay", { sentNonce: 0 }), persistBeforeSend: async (i) => void (nonce = i.nonce) });
    assert.equal(r.status, "SENT");
    assert.equal(nonce, 0);
    assert.equal(evm.sent.length, 1);
    assert.equal(evm.sent[0]!.nonce, 0);
  });

  it("a nonce that cannot be read is a fate that cannot be told: fail closed, send nothing", async () => {
    const { evm, d, faults } = rig();
    faults.latest = 1;
    const a = await d.dispatch({ record: record("repay", { sentNonce: 0 }) });
    assert.equal(a.status, "FAILED");
    assert.match((a as { error: string }).error, /its fate cannot be read \(fail closed\)/);

    // consumed, but the node will not say since when
    const first = await d.dispatch({ record: record("repay") });
    assert.equal(first.status, "SENT");
    evm.advance(BigInt(DELAY));
    faults.atBlock = 1;
    const b = await d.dispatch({ record: record("repay", { sentNonce: 0 }) });
    assert.equal(b.status, "FAILED");
    assert.match((b as { error: string }).error, /nonce 0 is consumed, but whether that was at least 5 block\(s\) ago cannot be read \(fail closed\)/);
    assert.equal(evm.sent.length, 1);
  });

  it("a first send with no readable pending nonce is not made unpinned", async () => {
    const { evm, d, faults } = rig();
    faults.pending = 1;
    let persisted = false;
    const r = await d.dispatch({ record: record("repay"), persistBeforeSend: async () => void (persisted = true) });
    assert.equal(r.status, "FAILED");
    assert.match((r as { error: string }).error, /refusing to send: the keeper's pending nonce could not be read/);
    assert.equal(persisted, false);
    assert.equal(evm.sent.length, 0);
  });
});

describe("sendSettled: the replay guard's judgement with no send (the attempt cap asks it — review of RT-20261127-10)", () => {
  it("no nonce → settled; unmined → not; mined inside the CoreWriter delay → not; past it → settled; unreadable → not (fail closed); never sends", async () => {
    const { evm, d, mempool, faults } = rig();
    assert.equal(await d.sendSettled(record("repay")), true, "no nonce on the record: nothing can be out");
    mempool.held = 1;
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), false, "held unmined");
    mempool.held = 0;
    const first = await d.dispatch({ record: record("repay"), persistBeforeSend: async () => undefined });
    assert.equal(first.status, "SENT");
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), false, "mined, CoreWriter delay still running");
    evm.advance(BigInt(DELAY));
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), true, "mined and past the delay");
    faults.latest = 1;
    assert.equal(await d.sendSettled(record("repay", { sentNonce: 0 })), false, "unreadable: fail closed");
    assert.equal(evm.sent.length, 1, "sendSettled itself never sends");
  });
});
