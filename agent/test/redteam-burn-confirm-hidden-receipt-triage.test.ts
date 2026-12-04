/**
 * VERIFIER (ninth triage pass, 2026-12-03) — an ADJACENT variant of RT-20261126-35, recorded for the orchestrator, not a
 * bypass of the hold timing. Rig: burn-landed-elsewhere.test.ts's (copied: not exported), plus `hide`: the keeper's Base
 * RPC answers null for one mined transaction's receipt and an empty eth_getLogs (it answers the nonces honestly).
 * `searchLostBurn` (42e6ca3) treats that lie as UNRESOLVED (held, then a critical notice); `confirmBurn`'s dead-final path
 * (45ef1e6) treats the same lie as NOT SENT, which ends the crossing (`endCrossing`) with no hold and no notice, and the
 * rung is answered again on Solana while the burn landed. Passing = the attack fails.
 *
 * Original header: RT-20261126-35 (Next up 61): a Base burn record is judged "never left Base" only when no burn for the account landed
 * since the record was made — a version a restarted keeper no longer remembers (a re-price, then a restart: RT-20261126-34)
 * is found by the router's BurnedToSolana and judged instead. The rig is redteam-burn-lost-result.test.ts's Base rig.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { HF_LADDER } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchRecord, SentVersionRecord } from "../src/store/keeperStore.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC, FACTORY, USDC, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

/** fixM2-nonce-replay's burn rig (copied: not exported), plus `loseAnswers`: the RPC relays the send into the pool, then the answer is lost. */
function baseRig(recipient: Hex, ids: bigint[] = [1n, 2n, 3n, 4n]) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, ids.map((id) => ({ id, poolId: POOL })));
  oil.defaultCloseYield = { usdc: 2_000_000_000n, other: 0n };
  oil.solanaRecipients.set(ACCOUNT_A.toLowerCase(), recipient);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"]);
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const relayed: { nonce: number; hash: Hex }[] = [];
  const faults = { loseAnswers: 0 };
  const hide = new Set<string>();
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const pending = () => { let n = latest(); while (pool.has(n)) n += 1; return n; };
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
      return `0x${(String(p[1] ?? "latest") === "pending" ? pending() : latest()).toString(16)}`;
    }
    if (args.method === "eth_getTransactionReceipt" && hide.has(String(p[0]).toLowerCase())) return null;
    if (args.method === "eth_getLogs" && hide.size > 0) return [];
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const nonce = parseTransaction(raw).nonce ?? 0;
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      pool.set(nonce, raw);
      relayed.push({ nonce, hash: keccak256(raw) });
      if (faults.loseAnswers > 0) { faults.loseAnswers -= 1; throw new Error("mock: the answer was lost after relay"); }
      return keccak256(raw);
    }
    return orig(args as never);
  };
  const mine = async () => { for (let n = latest(); pool.has(n); n = latest()) { const raw = pool.get(n)!; pool.delete(n); await execute(raw); } };
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, factory: FACTORY, reader, ladder: HF_LADDER, log: new Logger(memorySink().sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000) });
  const landed = () => oil.executed.filter((e) => e.mutate).length;
  return { chain, oil, dispatcher, relayed, faults, mine, landed, hide, pool };
}

function baseRecord(action: string, over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action, rung: action === "burn-emergency" ? "emergency" : "derisk", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}


const RECIPIENT = ("0x" + "22".repeat(32)) as Hex;

async function landedThenForgotten() {
  const r = baseRig(RECIPIENT);
  const rec = baseRecord("burn-derisk");
  const pre: { nonce?: number }[] = [];
  const sent = await r.dispatcher.dispatchBurn({ record: rec, usdcNeeded: 3_000_000_000n, expectedRecipient: RECIPIENT, collateralAssetForProbe: CBBTC, maxFeeBps: 2, minFinalityThreshold: 1000, persistBeforeSend: async (i) => void pre.push(i) });
  assert.equal(sent.status, "SENT", JSON.stringify(sent));
  await r.mine();
  assert.equal(r.landed(), 1, "setup: the burn landed");
  const landedHash = (sent as { txHash: Hex }).txHash;
  // A restarted keeper (fresh memory) holds the record of a LATER version under the same nonce, which never mined.
  const later = ("0x" + "9a".repeat(32)) as Hex;
  const fresh = new KeeperDispatcher({ ...(r.dispatcher as unknown as { d: ConstructorParameters<typeof KeeperDispatcher>[0] }).d });
  const record: DispatchRecord = { ...rec, status: "SENT", attempts: 1, sentNonce: pre[0]!.nonce, txHash: later, bridge: { chain: "base", stage: "burn-sent", burnTxHash: later, amountUsdc: "0", recipient: RECIPIENT } };
  return { r, fresh, record, landedHash };
}


describe("verifier ninth pass: a lying RPC that hides a mined burn's receipt and logs", () => {
  async function sentAndLanded() {
    const r = baseRig(RECIPIENT);
    const rec = baseRecord("burn-derisk");
    const pre: { nonce?: number }[] = [];
    const sent = await r.dispatcher.dispatchBurn({ record: rec, usdcNeeded: 3_000_000_000n, expectedRecipient: RECIPIENT, collateralAssetForProbe: CBBTC, maxFeeBps: 2, minFinalityThreshold: 1000, persistBeforeSend: async (i) => void pre.push(i) });
    assert.equal(sent.status, "SENT", JSON.stringify(sent));
    await r.mine();
    assert.equal(r.landed(), 1, "setup: the burn landed");
    const hash = (sent as { txHash: Hex }).txHash;
    return { r, rec, nonce: pre[0]!.nonce!, hash };
  }

  it("control (honest RPC): the answered, landed burn is CONFIRMED", async () => {
    const { r, rec, nonce, hash } = await sentAndLanded();
    const res = await r.dispatcher.confirmBurn({ ...rec, status: "SENT", attempts: 1, sentNonce: nonce, sentTxHash: hash, txHash: hash, bridge: { chain: "base", stage: "burn-sent", burnTxHash: hash, amountUsdc: "0", recipient: RECIPIENT } });
    assert.equal(res.status, "CONFIRMED", JSON.stringify(res));
  });

  it("control (the lost-answer search): the same lie is UNRESOLVED, never not-sent", async () => {
    const { r, rec, nonce, hash } = await sentAndLanded();
    r.hide.add(hash.toLowerCase());
    const s = await r.dispatcher.searchLostBurn({ ...rec, status: "FAILED", attempts: 1, sentNonce: nonce, sentTxHash: hash });
    assert.equal(s.kind, "unresolved", JSON.stringify(s));
  });

  it("attack: confirmBurn, under the same lie, must not close the crossing as never sent", async () => {
    const { r, rec, nonce, hash } = await sentAndLanded();
    r.hide.add(hash.toLowerCase());
    const res = await r.dispatcher.confirmBurn({ ...rec, status: "SENT", attempts: 1, sentNonce: nonce, sentTxHash: hash, txHash: hash, bridge: { chain: "base", stage: "burn-sent", burnTxHash: hash, amountUsdc: "0", recipient: RECIPIENT } });
    assert.notEqual(res.status === "FAILED" ? res.notSent : undefined, true, `a landed burn was judged never sent (the crossing ends, the rung is answered again): ${JSON.stringify(res)}`);
  });

  async function v1v2(hideIt: boolean) {
    const r = baseRig(RECIPIENT);
    const rec = baseRecord("burn-derisk");
    const pre: { nonce?: number; txHash?: Hex; versions?: SentVersionRecord[] }[] = [];
    const intent = { usdcNeeded: 3_000_000_000n, expectedRecipient: RECIPIENT, collateralAssetForProbe: CBBTC, maxFeeBps: 2, minFinalityThreshold: 1000, persistBeforeSend: async (i: { nonce?: number; txHash?: Hex; versions?: SentVersionRecord[] }) => void pre.push(i) };
    r.faults.loseAnswers = 1;
    const first = await r.dispatcher.dispatchBurn({ record: rec, ...intent });
    assert.equal(first.status, "FAILED", JSON.stringify(first));
    const nonce = pre[0]!.nonce!;
    const v1raw = r.pool.get(nonce)!;
    const v1 = keccak256(v1raw);
    r.pool.delete(nonce); // the RPC never relayed it: pending == latest, so the replay is pinned to the same nonce
    const replayRec: DispatchRecord = { ...rec, status: "FAILED", attempts: 1, sentNonce: nonce, sentTxHash: v1, sentVersions: pre[0]!.versions };
    const second = await r.dispatcher.dispatchBurn({ record: replayRec, ...intent });
    assert.equal(second.status, "SENT", JSON.stringify(second));
    const v2 = (second as { txHash: Hex }).txHash;
    assert.equal(pre[1]!.nonce, nonce, "setup: the re-plan is pinned to the same nonce");
    assert.notEqual(v2, v1);
    // The RPC drops v2 and relays v1: v1 mines.
    r.pool.set(nonce, v1raw);
    await r.mine();
    assert.equal(r.landed(), 1, "setup: the lost-answer burn v1 landed");
    if (hideIt) r.hide.add(v1.toLowerCase());
    const versions = [...(pre[0]!.versions ?? []), ...(pre[1]!.versions ?? [])];
    const res = await r.dispatcher.confirmBurn({ ...replayRec, status: "SENT", attempts: 2, sentTxHash: v2, sentVersions: versions, txHash: v2, bridge: { chain: "base", stage: "burn-sent", burnTxHash: v2, amountUsdc: "0", recipient: RECIPIENT } });
    return { res, v1 };
  }

  it("control (honest RPC, the row's own trigger): the landed lost-answer burn v1 is confirmed as the crossing", async () => {
    const { res, v1 } = await v1v2(false);
    assert.equal(res.status, "CONFIRMED", JSON.stringify(res));
    assert.equal(res.bridge?.burnTxHash, v1);
  });

  it("attack (the row's own trigger): a lost-answer burn v1, withheld; the pinned replay v2 at the same nonce is answered; v1 is then relayed and lands; its receipt and logs hidden — the crossing must not close as never sent", async () => {
    const { res, v1 } = await v1v2(true);
    assert.notEqual(res.status === "FAILED" ? res.notSent : undefined, true, `the landed lost-answer burn ${v1} was judged never sent (the crossing ends, the rung is answered again): ${JSON.stringify(res)}`);
  });
});
