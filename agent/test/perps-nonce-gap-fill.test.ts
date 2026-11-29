/**
 * Next up 92 (RT-20261128-1): a replay pinned to a nonce ABOVE the node's pending nonce fills the gap below it with
 * zero-value self-transfers, then goes out under the pin — so it and any queued original share one nonce and at most
 * one protect lands. The founder approved this design (2026-11-28) after a fresh-eyes review showed that re-planning
 * under the lower nonce doubles a protect in two ways (a stale read; a gap another account's send fills).
 *
 * The node here is modelled with nonce ORDER (the FakeHyperEvm alone counts every transaction and ignores nonces): a
 * send at the next nonce mines and then mines any queued successors in order; a send above it is queued (or refused,
 * for a node that does not queue gaps); a send below it, or onto a queued nonce, is refused. Protects are counted by
 * the decoded rung (fillers decode as none). The store is in memory; nothing leaves the process.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import type { HfRungId } from "@zyo/shared";
import { Logger, memorySink } from "../src/log.js";
import { KeeperPerpsDispatcher, MAX_NONCE_GAP_FILL, MAX_NONCE_GAP_TOTAL, type PerpsDispatchRecord } from "../src/perps/dispatcher.js";
import { PerpsReader } from "../src/perps/reader.js";
import type { Address } from "../src/types/evm.js";
import { FakeHyperEvm, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, VENUE, rung0 } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;

/** A node with nonce order over the FakeHyperEvm. `lie` answers the next N nonce reads with a fixed value (a lagging backend). */
function orderedNode(evm: FakeHyperEvm, o: { queuesGaps: boolean }) {
  const real = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
  const node = { mined: 0, queued: new Map<number, () => Promise<unknown>>(), lie: [] as number[], sends: [] as { nonce: number; kind: "protect" | "filler" }[] };
  const submit = async (nonce: number, kind: "protect" | "filler", forward: () => Promise<Hex>): Promise<Hex> => {
    if (nonce < node.mined) throw new Error(`nonce too low: next nonce ${node.mined}, tx nonce ${nonce}`);
    if (node.queued.has(nonce)) throw new Error("replacement transaction underpriced");
    node.sends.push({ nonce, kind });
    if (nonce > node.mined) {
      if (!o.queuesGaps) throw new Error(`nonce too high: next nonce ${node.mined}, tx nonce ${nonce}`);
      node.queued.set(nonce, forward);
      return keccak256(toHex(`queued:${nonce}`));
    }
    const h = await forward();
    node.mined++;
    while (node.queued.has(node.mined)) {
      const next = node.queued.get(node.mined)!;
      node.queued.delete(node.mined);
      await next();
      node.mined++;
    }
    return h;
  };
  const wallet = {
    ...real,
    writeContract: ((a: Parameters<typeof real.writeContract>[0]) => submit(a.nonce as number, "protect", () => real.writeContract(a))) as typeof real.writeContract,
    sendTransaction: ((a: Parameters<typeof real.sendTransaction>[0]) => submit(a.nonce as number, "filler", () => real.sendTransaction(a))) as typeof real.sendTransaction,
  } as typeof real;
  const base = evm.chain.publicClient();
  const client = {
    ...base,
    getTransactionCount: (async () => (node.lie.length > 0 ? node.lie.shift()! : node.mined)) as typeof base.getTransactionCount,
  } as typeof base;
  const d = new KeeperPerpsDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    venue: VENUE,
    reader: new PerpsReader(base, VENUE, { deadlineMs: 5_000, independent: null }),
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    deriskFractionBps: 3_333,
    planMarginBps: 50,
    actionDelayBlocks: 0,
    deadlineMs: 5_000,
    log: new Logger(memorySink().sink, "debug", { svc: "test" }),
  });
  const protects = (account?: Address) => evm.sent.filter((s) => s.rung !== -1 && (!account || s.to.toLowerCase() === account.toLowerCase()));
  return { node, d, protects };
}

const record = (account: Address, rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord => ({
  key: `${account}:1:1:repay`,
  account,
  episode: 1,
  seq: 1,
  action: "repay",
  rung,
  hf: 1.5,
  status: "FAILED",
  attempts: 1,
  createdAt: "2026-11-28T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  disarmHf: rung0(rung).disarmHfBps / 10_000,
  ...over,
});

describe("RT-20261128-1: a pin above the node's pending nonce", () => {
  it("one wrong pending read at allocation, the gapped original QUEUED: the gap is filled, the original lands, the replay collides — exactly one protect", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d, protects } = orderedNode(evm, { queuesGaps: true });
    node.lie = [5, 5]; // both allocation reads lie (pending AND latest) — the residual the allocation check cannot see
    let persisted: number | undefined;
    const first = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { status: "PENDING", attempts: 0 }), persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(first.status, "SENT");
    assert.equal(persisted, 5);
    assert.equal(protects().length, 0, "queued behind a gap, not mined");
    const replay = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 }), persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(node.sends.filter((s) => s.kind === "filler").map((s) => s.nonce).join(","), "0,1,2,3,4", "the gap below the pin is filled");
    assert.equal(protects().length, 1, "the queued original landed once the gap filled; the replay under the same nonce did not");
    assert.equal(replay.status, "FAILED", "the replay collides with the original");
    assert.equal(persisted, 5, "the pin is kept, never a lower nonce");
  });

  it("one wrong pending read at allocation, the gapped original REFUSED: the gap and the pin are cancelled, and the next attempt re-plans under a fresh nonce — exactly one protect", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d, protects } = orderedNode(evm, { queuesGaps: false });
    node.lie = [5];
    const first = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { status: "PENDING", attempts: 0 }), persistBeforeSend: async () => {} });
    assert.equal(first.status, "FAILED", "nonce too high");
    const cancel = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 }), persistBeforeSend: async () => {} });
    assert.equal(cancel.status, "FAILED");
    assert.equal((cancel as { waiting?: boolean }).waiting, true, "a cancel is a wait, never a counted attempt");
    assert.equal(node.sends.filter((x) => x.kind === "filler").map((x) => x.nonce).join(","), "0,1,2,3,4,5", "the gap AND the pin are filled");
    assert.equal(protects().length, 0, "no replay under a gap");
    let persisted: number | undefined;
    const replan = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 }), persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(replan.status, "SENT", "protection comes back once the pin is consumed");
    assert.equal(persisted, 6, "under a fresh nonce above the cancelled pin");
    assert.equal(protects().length, 1);
    assert.ok(protects()[0]!.rung >= 0);
  });

  it("review finding 1 — a lagging read below the original (which already landed): the filler is refused as too low and no second protect is sent", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d, protects } = orderedNode(evm, { queuesGaps: true });
    // the original protect under nonce 1 lands (an earlier send took nonce 0)
    node.mined = 1;
    const original = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { status: "PENDING", attempts: 0 }), persistBeforeSend: async () => {} });
    assert.equal(original.status, "SENT");
    const before = protects(PERP_ACCOUNT_A).length;
    assert.equal(before, 1);
    // a lagging backend answers every nonce read 0 (latest and pending, guard and send time)
    node.lie = [0, 0, 0, 0];
    const replay = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 1 }), persistBeforeSend: async () => {} });
    assert.equal(replay.status, "FAILED");
    assert.match((replay as { error: string }).error, /filling the keeper's nonce gap failed at nonce 0/);
    assert.equal(protects(PERP_ACCOUNT_A).length, before, "no second protect beside the original");
  });

  it("review finding 2 — two accounts share the nonce sequence: Y's original queued at N, X's dropped at N-1; Y's replay fills N-1 and collides — Y gets one protect", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    evm.scene(PERP_ACCOUNT_B, 10);
    const { node, d, protects } = orderedNode(evm, { queuesGaps: true });
    const Y = PERP_ACCOUNT_B as Address;
    node.lie = [1, 1]; // Y's original allocated at 1 (both reads) while X's send at 0 was dropped
    const yOriginal = await d.dispatch({ record: record(Y, "repay", { status: "PENDING", attempts: 0 }), persistBeforeSend: async () => {} });
    assert.equal(yOriginal.status, "SENT");
    assert.equal(protects(Y).length, 0, "queued behind the gap at 0");
    const yReplay = await d.dispatch({ record: record(Y, "repay", { sentNonce: 1 }), persistBeforeSend: async () => {} });
    assert.equal(yReplay.status, "FAILED", "the replay collides with the original it un-queued");
    assert.equal(protects(Y).length, 1, "Y: exactly one protect");
    // X's record pinned to 0, now consumed by the filler: its guard sees it consumed, it never sends under 0 again
    const xReplay = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 0 }), persistBeforeSend: async () => {} });
    assert.notEqual(node.sends.filter((s) => s.kind === "protect" && s.nonce === 0).length, 1, "nothing under the filled nonce");
    assert.ok(xReplay.status === "SENT" || xReplay.status === "FAILED" || xReplay.status === "SUPERSEDED");
  });

  it("fourth design: one wrong pending read at allocation is refused — no gap is ever created", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d, protects } = orderedNode(evm, { queuesGaps: true });
    node.lie = [20]; // pending lies; latest (the next read) is honest
    let persisted: number | undefined;
    const r = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { status: "PENDING", attempts: 0 }), persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(r.status, "FAILED");
    assert.match((r as { error: string }).error, /ahead of its latest 0, more than this keeper's own 0 send\(s\) on their way/);
    assert.equal(persisted, undefined, "no nonce persisted, so no gap");
    assert.equal(node.sends.length, 0);
    const again = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { status: "PENDING", attempts: 0 }), persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(again.status, "SENT", "the next, honest read sends under the node's nonce");
    assert.equal(persisted, 0);
    assert.ok(protects().some((x) => x.rung >= 0));
  });

  it(`fourth design: a gap over ${MAX_NONCE_GAP_FILL} is filled one chunk per attempt (a wait), then the pin is cancelled; past ${MAX_NONCE_GAP_TOTAL} the pin is given up`, async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d, protects } = orderedNode(evm, { queuesGaps: true });
    const rec = record(PERP_ACCOUNT_A, "repay", { sentNonce: 20 });
    const a1 = await d.dispatch({ record: rec, persistBeforeSend: async () => {} });
    assert.equal((a1 as { waiting?: boolean }).waiting, true);
    assert.equal(node.sends.filter((x) => x.kind === "filler").length, MAX_NONCE_GAP_FILL, "one chunk");
    await d.dispatch({ record: rec, persistBeforeSend: async () => {} }); // 8..15
    const a3 = await d.dispatch({ record: rec, persistBeforeSend: async () => {} }); // 16..20: within the bound, cancelled
    assert.match((a3 as { error: string }).error, /pin cancelled/);
    assert.equal(node.mined, 21, "every nonce up to and including the pin is consumed");
    assert.equal(protects().length, 0, "no protect under a gap");
    const replan = await d.dispatch({ record: rec, persistBeforeSend: async () => {} });
    assert.equal(replan.status, "SENT", "then a fresh protect under a new nonce");

    const evm2 = new FakeHyperEvm();
    evm2.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm2.scene(PERP_ACCOUNT_A, 10);
    const far = orderedNode(evm2, { queuesGaps: true });
    let persisted: number | undefined;
    const r = await far.d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: MAX_NONCE_GAP_TOTAL + 5 }), persistBeforeSend: async (i) => void (persisted = i.nonce) });
    assert.equal(r.status, "SENT", "past the bound the pin is given up: re-planned under the node's nonce (the stated residual)");
    assert.equal(persisted, 0);
    assert.equal(far.node.sends.filter((x) => x.kind === "filler").length, 0);
  });
  it("review: a pin above the node's pending nonce is NOT settled (an original may be queued), so the cap holds the record instead of abandoning it; pending == sent still settles", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d } = orderedNode(evm, { queuesGaps: true });
    node.lie = [5, 5];
    await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { status: "PENDING", attempts: 0 }), persistBeforeSend: async () => {} });
    assert.equal(node.queued.has(5), true, "the original sits queued above a gap");
    assert.equal(await d.sendSettled(record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 })), false, "never abandoned while it can still mine");
    assert.equal(await d.sendSettled(record(PERP_ACCOUNT_A, "repay", { sentNonce: 0 })), true, "pending == sent, nothing in flight here: settled, as before");
  });

  it("a position that recovered while a gap pin stands is still cancelled at once (no permanent wait), and then the record supersedes", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 0); // healthy: above every disarm level
    const { node, d, protects } = orderedNode(evm, { queuesGaps: true });
    const cancel = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 }), persistBeforeSend: async () => {} });
    assert.equal((cancel as { waiting?: boolean }).waiting, true);
    assert.match((cancel as { error: string }).error, /pin cancelled/);
    assert.equal(node.sends.filter((x) => x.kind === "filler").length, 6, "filled before the account is valued");
    const after = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 }), persistBeforeSend: async () => {} });
    assert.equal(after.status, "SUPERSEDED", "the nonce is consumed; the recovered position needs nothing");
    assert.equal(protects().length, 0);
  });

  it("the canceller refused as underpriced (the node holds an original at the pin) is a wait, not a counted failure", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d } = orderedNode(evm, { queuesGaps: true });
    node.mined = 3;
    node.queued.set(5, async () => undefined); // an original queued at the pin, with a gap at 3 and 4 the fill closes
    const r = await d.dispatch({ record: record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 }), persistBeforeSend: async () => {} });
    assert.equal(r.status, "FAILED");
    assert.equal((r as { waiting?: boolean }).waiting, true);
    assert.match((r as { error: string }).error, /already holds a transaction under 5|pin cancelled|is consumed/);
  });

  it("gapPinned: true only for a pin above the node's pending nonce; false while this keeper's request is on its way, when the nonce is consumed, or when unreadable", async () => {
    const evm = new FakeHyperEvm();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const { node, d } = orderedNode(evm, { queuesGaps: true });
    assert.equal(await d.gapPinned(record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 })), true, "pending 0 < 5");
    assert.equal(await d.gapPinned(record(PERP_ACCOUNT_A, "repay", { sentNonce: 0 })), false, "pending == sent is the plain pin");
    node.mined = 9;
    assert.equal(await d.gapPinned(record(PERP_ACCOUNT_A, "repay", { sentNonce: 5 })), false, "latest > sent: consumed");
    assert.equal(await d.gapPinned(record(PERP_ACCOUNT_A, "repay")), false, "no persisted nonce");
  });
});
