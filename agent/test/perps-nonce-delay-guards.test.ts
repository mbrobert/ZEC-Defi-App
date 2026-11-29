/**
 * RT-20261128-1 v5.1, the four CoreWriter-delay guards (second session's test-coverage audit, 2026-11-29): every pooled
 * rig ran actionDelayBlocks = coreWriterDelay = 1, and one mine() between dispatches closed the window, so removing any
 * of these guards turned nothing red. Here the delay is 3 and two dispatches fall inside one window. Each scene goes red
 * when its guard is removed (checked by hand on the branch, each guard mutated in turn):
 *   G1  `resolve`: a nonce is left on "nonce too low" only once the count actionDelayBlocks back passes it too;
 *   G2  `inFlightOf`: the same, for the last resort;
 *   G3  `inFlightOf`: the `minedSeen` wait — a protect `confirm` saw mined (floor already past it) is waited out;
 *   G4  `inFlightOf`: a protect it finds mined itself is waited out.
 * A protect is "planned beside" another when it is signed before the other's CoreWriter action landed (mined block +
 * delay): both then pass the venue's checks against the same world, and both mine.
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
import { MemoryPerpSendJournal } from "../src/perps/sendJournal.js";
import type { Address } from "../src/types/evm.js";
import { MempoolNode } from "./perpsMempoolNode.js";
import { FakeHyperEvm, PERP_ACCOUNT_A, PERP_OWNER_A, VENUE, rung0 } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
const DELAY = 3;

function rig() {
  const evm = new FakeHyperEvm();
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  const node = new MempoolNode(evm, { coreWriterDelay: DELAY });
  node.seed(KEEPER, 10);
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
    journal: new MemoryPerpSendJournal(),
  });
  return { evm, node, d };
}

let seq = 0;
const record = (rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord =>
  ({
    key: `${PERP_ACCOUNT_A}:1:${++seq}:${rung}`,
    account: PERP_ACCOUNT_A,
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

/** A repay mined at block B (its action lands at B + DELAY); returns the record, its hash and B. */
async function minedRepay(r: ReturnType<typeof rig>) {
  await r.d.init();
  r.evm.scene(PERP_ACCOUNT_A, 10);
  const rec = record("repay");
  const sent = await r.d.dispatch({ record: rec, persistBeforeSend: async () => {} });
  assert.equal(sent.status, "SENT");
  const hash = (sent as { txHash: Hex }).txHash;
  await r.node.mine();
  const b = r.node.mined.find((m) => m.hash === hash)!.block;
  return { rec, hash, b };
}

/** No protect the node TOOK (other than `except`) was signed before block `landsAt`. */
function noneSignedBefore(r: ReturnType<typeof rig>, except: Hex, landsAt: bigint, what: string): void {
  const early = r.node.submissions.filter((x) => x.tx.kind === "protect" && x.tx.hash !== except && !/nonce too low|underpriced|already known/.test(x.outcome) && x.tx.at < landsAt);
  assert.equal(early.length, 0, `${what}: a protect was signed at ${early.map((x) => String(x.tx.at)).join(",")}, before the repay's action landed at ${landsAt}`);
}

describe("RT-20261128-1 v5.1: the CoreWriter-delay guards, at a delay of 3", () => {
  it("G1 resolve: a lagging receipt backend hides a mined repay; its replay inside the delay waits — never a second repay planned beside it", async () => {
    const r = rig();
    const { rec, hash, b } = await minedRepay(r);
    r.node.backend.receipt = (h) => h !== hash;
    for (let i = 1; i <= 2; i++) await r.d.dispatch({ record: { ...rec, status: "FAILED", attempts: i, sentNonce: 10 }, persistBeforeSend: async () => {} });
    noneSignedBefore(r, hash, b + BigInt(DELAY), "G1");
  });

  it("G2 inFlightOf: the same lagging receipt, the last resort inside the delay waits — it does not leave the repay's nonce on 'nonce too low' alone", async () => {
    const r = rig();
    const { hash, b } = await minedRepay(r);
    r.node.backend.receipt = (h) => h !== hash;
    r.evm.scene(PERP_ACCOUNT_A, 40);
    const em = record("emergency");
    for (let i = 0; i < 2; i++) await r.d.dispatch({ record: em, persistBeforeSend: async () => {}, replaceInFlight: true });
    noneSignedBefore(r, hash, b + BigInt(DELAY), "G2");
  });

  it("G3 inFlightOf: confirm saw the repay mined (the floor is past it); the last resort inside the delay waits it out", async () => {
    const r = rig();
    const { rec, hash, b } = await minedRepay(r);
    await r.d.confirm({ ...rec, status: "SENT", txHash: hash, sentNonce: 10 });
    r.evm.scene(PERP_ACCOUNT_A, 40);
    await r.d.dispatch({ record: record("emergency"), persistBeforeSend: async () => {}, replaceInFlight: true });
    noneSignedBefore(r, hash, b + BigInt(DELAY), "G3");
  });

  it("G4 inFlightOf: the last resort itself finds the repay mined (nothing confirmed it yet); inside the delay it waits", async () => {
    const r = rig();
    const { hash, b } = await minedRepay(r);
    r.evm.scene(PERP_ACCOUNT_A, 40);
    await r.d.dispatch({ record: record("emergency"), persistBeforeSend: async () => {}, replaceInFlight: true });
    noneSignedBefore(r, hash, b + BigInt(DELAY), "G4");
  });

  it("control: past the delay the last resort goes out and mines", async () => {
    const r = rig();
    const { hash, b } = await minedRepay(r);
    await r.node.mine(DELAY);
    r.evm.scene(PERP_ACCOUNT_A, 40);
    const em = record("emergency");
    let res = await r.d.dispatch({ record: em, persistBeforeSend: async () => {}, replaceInFlight: true });
    for (let i = 0; i < 3 && res.status !== "SENT"; i++) {
      await r.node.mine();
      res = await r.d.dispatch({ record: em, persistBeforeSend: async () => {}, replaceInFlight: true });
    }
    assert.equal(res.status, "SENT", JSON.stringify(res));
    noneSignedBefore(r, hash, b + BigInt(DELAY), "control");
    await r.node.mineAll();
    assert.ok(r.node.protects(PERP_ACCOUNT_A).some((m) => r.node.rungOf(m) === 3));
  });
});
