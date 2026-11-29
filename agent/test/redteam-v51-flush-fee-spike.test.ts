/**
 * Red team 2026-11-29 (second session), RT-20261128-1 v5.1 (8435714): the startup flush's gate is never re-priced.
 *
 * `init` (dispatcher.ts) signs its fillers once at tip = maxFee = 1.1 × base + 1 and sets `flushGate`. `allocate` gives no
 * nonce while any flush nonce has neither a receipt nor a "nonce too low" verdict — and all it does meanwhile is
 * re-broadcast the SAME filler bytes. When the base fee rises past the fillers' maxFee (viem prepares ≈ 1.2 × base + tip) before the fillers mine, no filler can mine
 * and nothing replaces them: every protect, the last resort included, waits for the base fee to come back down.
 * The node here is HONEST throughout: a previous process left one stale send (the lost-store case `init` exists for);
 * the only event is the base fee rising 25 % before the fillers are included and staying there.
 *
 * Passing = the attack fails: within 40 blocks at the raised base fee, the last resort's protect mines.
 * Control: the same scene with no fee rise — it mines.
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

async function scene(rise: boolean, accounts = 0, blocks = 40) {
  const r = rig({ seed: 10 });
  // a previous process's stale send at nonce 10, priced under today's base fee; the store that knew it is gone
  const w = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: r.evm.chain.transport() });
  const stale = await w.signTransaction({ to: KEEPER, value: 0n, nonce: 10, gas: 21_000n, maxFeePerGas: 500_000n, maxPriorityFeePerGas: 1_000n, chainId: hyperEvm.id, type: "eip1559" } as never);
  await r.evm.chain.onSendRawTransaction!(stale);
  assert.equal(r.node.pending(KEEPER), 11, "the stale send is pooled");
  await r.d.init(undefined, { accounts });
  const fillers = r.node.pooled(KEEPER).filter((t) => t.kind === "self");
  assert.ok(fillers.length >= 8, `the flush went out (${fillers.length})`);
  if (rise) r.node.baseFee = (r.node.baseFee * 125n) / 100n; // a 25 % rise before the fillers are included (viem signs maxFee ≈ 1.2 × base + tip)
  r.evm.scene(PERP_ACCOUNT_A, 40);
  let last = "";
  for (let i = 0; i < blocks; i++) {
    const res = await r.d.dispatch({ record: record(PERP_ACCOUNT_A, "emergency", { attempts: i }), persistBeforeSend: async () => {}, replaceInFlight: true });
    last = JSON.stringify(res);
    await r.node.mine(1);
    if (r.node.protects(PERP_ACCOUNT_A).length > 0) break;
  }
  return { r, last, fillers };
}

describe("RT-20261128-1 v5.1: the flush gate under a base-fee rise", () => {
  it("the last resort's protect mines within 40 blocks after the base fee rises 25 % before the flush mines", async () => {
    const { r, last, fillers } = await scene(true);
    assert.ok(fillers.every((f) => f.maxFee < r.node.baseFee), "every filler is priced under the base fee (the lie-free premise)");
    assert.ok(r.node.protects(PERP_ACCOUNT_A).length > 0, `no protect mined in 40 blocks; the last dispatch said ${last}; fillers still pooled: ${r.node.pooled(KEEPER).length}`);
  });
  it("control: with no fee rise the last resort's protect mines", async () => {
    const { r, last } = await scene(false);
    assert.ok(r.node.protects(PERP_ACCOUNT_A).length > 0, last);
  });
});

describe("RT-20261128-1 v5.1: the flush gate re-prices every priced-out filler at once (second session, on a619f6a)", () => {
  it("a 128-send flush (120 accounts) priced out by a 25 % rise: the last resort's protect mines within 10 blocks", async () => {
    const { r, last } = await scene(true, 120, 10);
    assert.ok(r.node.protects(PERP_ACCOUNT_A).length > 0, `no protect mined in 10 blocks (a619f6a re-prices one filler per attempt: 130 measured); the last dispatch said ${last}`);
  });
  it("control: the same 128-send flush with no fee rise mines a protect within 10 blocks", async () => {
    const { r, last } = await scene(false, 120, 10);
    assert.ok(r.node.protects(PERP_ACCOUNT_A).length > 0, last);
  });
});
