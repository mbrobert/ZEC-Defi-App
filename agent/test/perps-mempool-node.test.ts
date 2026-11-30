/**
 * The pooled HyperEVM node (test/perpsMempoolNode.ts) behaves like a node: sends pool and mine only on `mine`, in nonce
 * order and only while the block's base fee is covered; a replacement needs +10 % on both fee fields; nonce reads
 * tell latest, pending and a past block apart; a mined protect's CoreWriter action lands after the delay. These pin
 * the model itself, so the RT-20261128-1 scenes built on it test the keeper and not a mistake in the fake.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, encodeFunctionData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import { hyperliquidPerpVenueAbi } from "../src/abi/oilskin.js";
import { perpKeeperExecAbi } from "../src/perps/dispatcher.js";
import type { Address } from "../src/types/evm.js";
import { MempoolNode } from "./perpsMempoolNode.js";
import { FakeHyperEvm, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeper = privateKeyToAccount(KEY);
const KEEPER = keeper.address.toLowerCase() as Address;

function rig(o: ConstructorParameters<typeof MempoolNode>[1] = {}) {
  const evm = new FakeHyperEvm();
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  const node = new MempoolNode(evm, o);
  node.seed(KEEPER, 10);
  const wallet = createWalletClient({ account: keeper, chain: hyperEvm, transport: evm.chain.transport() });
  const client = evm.chain.publicClient();
  const self = (nonce: number, fees: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint } = {}) => wallet.sendTransaction({ to: keeper.address, value: 0n, nonce, ...fees });
  const protect = (nonce: number, rung = 1, topUpE6 = 1_000_000n) =>
    wallet.writeContract({
      address: PERP_ACCOUNT_A,
      abi: perpKeeperExecAbi,
      functionName: "execAsKeeper",
      args: [[{ target: VENUE, value: 0n, data: encodeFunctionData({ abi: hyperliquidPerpVenueAbi, functionName: "protect", args: [rung, topUpE6, 0n] }), callback: false }]],
      nonce,
    });
  return { evm, node, client, self, protect };
}

describe("the pooled HyperEVM node", () => {
  it("a send pools; pending counts it, latest does not; it mines only on mine()", async () => {
    const r = rig();
    await r.self(10);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "latest" }), 10);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "pending" }), 11);
    assert.equal(r.node.mined.length, 0);
    await r.node.mine();
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "latest" }), 11);
    assert.equal(r.node.mined.length, 1);
  });

  it("a send above the run is queued behind the gap: pending does not count it, and it mines once the gap is filled", async () => {
    const r = rig();
    await r.self(12);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "pending" }), 10);
    await r.node.mine(3);
    assert.equal(r.node.mined.length, 0, "a gap blocks it");
    await r.self(10);
    await r.self(11);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "pending" }), 13);
    await r.node.mine();
    assert.deepEqual(r.node.mined.map((m) => m.nonce), [10, 11, 12]);
  });

  it("queuesGaps: false refuses the gapped send", async () => {
    const r = rig({ queuesGaps: false });
    await assert.rejects(r.self(12), /nonce too high/);
  });

  it("below latest is 'nonce too low'; the same bytes are 'already known'", async () => {
    const r = rig();
    await assert.rejects(r.self(9), /nonce too low/);
    const fees = { maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 1_000n };
    await r.self(10, fees);
    await assert.rejects(r.self(10, fees), /already known/);
  });

  it("a replacement needs +10 % on BOTH fee fields", async () => {
    const r = rig();
    await r.self(10, { maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 1_000n });
    await assert.rejects(r.self(10, { maxFeePerGas: 2_200_000n, maxPriorityFeePerGas: 1_099n }), /replacement transaction underpriced/, "tip +9.9 %");
    await assert.rejects(r.self(10, { maxFeePerGas: 2_199_999n, maxPriorityFeePerGas: 1_100n }), /replacement transaction underpriced/, "maxFee +9.99 %");
    await r.self(10, { maxFeePerGas: 2_200_000n, maxPriorityFeePerGas: 1_100n });
    assert.equal(r.node.pooled(KEEPER).length, 1);
    assert.equal(r.node.pooled(KEEPER)[0]!.tip, 1_100n);
  });

  it("a transaction whose maxFee is under the base fee stays pooled and blocks every nonce above it", async () => {
    const r = rig({ baseFee: 1_000_000n });
    await r.self(10, { maxFeePerGas: 1_100_000n, maxPriorityFeePerGas: 1_000n });
    await r.self(11, { maxFeePerGas: 5_000_000n, maxPriorityFeePerGas: 1_000n });
    r.node.baseFee = 2_000_000n;
    await r.node.mine(3);
    assert.equal(r.node.mined.length, 0);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "pending" }), 12, "both still pending");
    r.node.baseFee = 1_000_000n;
    await r.node.mine();
    assert.deepEqual(r.node.mined.map((m) => m.nonce), [10, 11]);
  });

  it("viem's own fee estimate reads the node's base fee and tip", async () => {
    const r = rig({ baseFee: 3_000_000n, tipEstimate: 7_000n });
    const f = await r.client.estimateFeesPerGas();
    assert.equal(f.maxPriorityFeePerGas, 7_000n);
    assert.ok(f.maxFeePerGas! >= 3_000_000n + 7_000n);
  });

  it("a nonce read at a past block counts what was mined at or before it", async () => {
    const r = rig();
    const b0 = r.evm.chain.blockNumber;
    await r.self(10);
    await r.node.mine();
    await r.self(11);
    await r.node.mine();
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockNumber: b0 }), 10);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockNumber: b0 + 1n }), 11);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockNumber: b0 + 2n }), 12);
  });

  it("lagging backends and one-shot scripts serve the reads; the honest answer is logged beside each", async () => {
    const r = rig();
    await r.self(10);
    r.node.backend.pending = (h) => h - 7;
    r.node.script.latest = [3];
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "pending" }), 4);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "latest" }), 3);
    assert.equal(await r.client.getTransactionCount({ address: KEEPER, blockTag: "latest" }), 10, "the script is one-shot");
    assert.deepEqual(r.node.reads.map((x) => [x.tag, x.honest, x.served]), [["pending", 11, 4], ["latest", 10, 3], ["latest", 10, 10]]);
  });

  it("a protect's checks run when it MINES, and its CoreWriter action lands coreWriterDelay blocks later", async () => {
    const r = rig({ coreWriterDelay: 2 });
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const spot0 = r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.spotE6;
    await r.protect(10);
    assert.equal(r.evm.sent.length, 0, "pooled, not executed");
    await r.node.mine();
    assert.equal(r.node.protects(PERP_ACCOUNT_A).length, 1);
    assert.equal(r.evm.pending.length, 1, "queued on HyperCore");
    await r.node.mine();
    assert.equal(r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.spotE6, spot0, "not landed after one block");
    await r.node.mine();
    assert.equal(r.evm.pending.length, 0);
    assert.equal(r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.spotE6, spot0 - 1_000_000n, "landed after two");
  });

  it("two protects pooled under consecutive nonces both mine and both pass the venue's checks before either lands (the doubling the scenes count)", async () => {
    const r = rig({ coreWriterDelay: 1 });
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.protect(10);
    await r.protect(11);
    await r.node.mine();
    assert.equal(r.node.protects(PERP_ACCOUNT_A).length, 2);
  });

  it("a lagging receipt backend answers 'not found' for a mined transaction; drop() evicts a pooled one; a lost reply still pools the send", async () => {
    const r = rig();
    const h = await r.self(10);
    await r.node.mine();
    r.node.backend.receipt = () => false;
    assert.equal(await r.client.getTransactionReceipt({ hash: h }).catch(() => null), null, "mined, but the lagging backend has no receipt");
    r.node.backend.receipt = undefined;
    assert.ok(await r.client.getTransactionReceipt({ hash: h }));
    const h2 = await r.self(11);
    assert.equal(r.node.drop(h2), true);
    assert.equal(r.node.pooled(KEEPER).length, 0);
    r.node.loseReplies = 1;
    await assert.rejects(r.self(11), /connection closed/);
    assert.equal(r.node.pooled(KEEPER).length, 1, "the node took it though the caller saw an error");
  });

  it("originalWins: a valid replacement is accepted but the original is what mines", async () => {
    const r = rig();
    const h1 = await r.self(10, { maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 1_000n });
    r.node.originalWins = true;
    const h2 = await r.self(10, { maxFeePerGas: 2_200_000n, maxPriorityFeePerGas: 1_100n });
    assert.notEqual(h1, h2);
    await r.node.mine();
    assert.equal(r.node.mined[0]!.hash, h1);
  });
});
