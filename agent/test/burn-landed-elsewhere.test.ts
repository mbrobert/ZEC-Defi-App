/**
 * RT-20261126-35 (Next up 61): a Base burn record is judged "never left Base" only when no burn for the account landed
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
import type { DispatchRecord } from "../src/store/keeperStore.js";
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
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const pending = () => { let n = latest(); while (pool.has(n)) n += 1; return n; };
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
      return `0x${(String(p[1] ?? "latest") === "pending" ? pending() : latest()).toString(16)}`;
    }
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
  return { chain, oil, dispatcher, relayed, faults, mine, landed };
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

describe("RT-20261126-35: a burn is not judged 'never left Base' while one for the account landed", () => {
  it("the nonce mined under a version the keeper forgot: that burn is confirmed, not closed as not sent", async () => {
    const { fresh, record, landedHash } = await landedThenForgotten();
    const res = await fresh.confirmBurn(record);
    assert.equal(res.status, "CONFIRMED", JSON.stringify(res));
    assert.equal(res.bridge?.burnTxHash, landedHash, "the crossing follows the burn that landed");
    assert.notEqual(res.notSent, true);
  });

  it("control: no burn for the account since the record was made — the replaced send is closed as never sent", async () => {
    const { r, fresh, record } = await landedThenForgotten();
    // The record was made after that burn: ten blocks on, at the head's time.
    r.chain.blockNumber += 10n;
    const res = await fresh.confirmBurn({ ...record, createdAt: new Date(Number(r.chain.nowS) * 1000).toISOString() });
    assert.equal(res.status, "FAILED", JSON.stringify(res));
    assert.equal(res.notSent, true);
  });
});
