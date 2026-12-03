import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { HF_LADDER } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC, FACTORY, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

/**
 * RED TEAM RT-20261124-11 (Base keeper, KEE-3): a dropped or replaced SENT transaction is never declared dead.
 *
 * Attacker: a lying or forgetful load-balanced Base RPC (accepts eth_sendRawTransaction, returns the hash,
 * never forwards it / its txpool evicts it), or an outsider who gets the keeper's nonce N consumed by a
 * different transaction. Either way the victim's emergency hash H never mines.
 *
 * KeeperDispatcher.confirm / confirmBurn return SENT whenever there is no receipt and never read the keeper's
 * latest/pending nonce. The monitor's resume only ever calls confirm for a SENT record, reArmIneffective returns
 * early while a SENT record lives, and no age escalation exists for SENT — so the account's last-resort
 * protection is silently gone until liquidation. The perps dispatcher got this fix (PK-2 / RV-send-2/3); Base
 * did not.
 *
 * The safe outcome asserted here: once the persisted nonce is provably consumed by something else
 * (latest > sentNonce, no receipt for H) or provably forgotten (pending <= sentNonce), confirm must stop
 * answering SENT so the monitor can re-plan. Passing = the attack fails.
 *
 * Rig: the mempool from fixM2-nonce-replay.test.ts (copied — it is not exported).
 */

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const RECIPIENT = ("0x" + "22".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function record(action: string, rung: string, hf: number, over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action, rung, hf, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

async function rig(opts: { hf?: number; burn?: boolean } = {}) {
  const chain = newMockChain();
  if (!opts.burn) cbBtcPosition(chain, ACCOUNT_A, debtForHf(opts.hf ?? 1.04));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n]) oil.setCloseYield(id, 12_000_000_000n);
  if (opts.burn) {
    oil.solanaRecipients.set(ACCOUNT_A.toLowerCase(), RECIPIENT);
    oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"]);
  } else {
    oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  }

  // The mempool: a send is held unmined until mine(); `pending` counts the pool, `latest` does not.
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const broadcasts: number[] = [];
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const pending = () => {
    let n = latest();
    while (pool.has(n)) n += 1;
    return n;
  };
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
      broadcasts.push(nonce);
      pool.set(nonce, raw);
      return keccak256(raw);
    }
    return orig(args as never);
  };
  const mine = async () => {
    for (let n = latest(); pool.has(n); n = latest()) {
      const raw = pool.get(n)!;
      pool.delete(n);
      await execute(raw);
    }
  };
  /** Nonce `n` mined by some OTHER transaction from the keeper key (the replacement / collision). */
  const consumeByOther = (n: number) => {
    pool.delete(n);
    chain.txCount.set(KEEPER.toLowerCase(), n + 1);
  };

  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const sink = memorySink();
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, factory: FACTORY, reader, ladder: HF_LADDER, log: new Logger(sink.sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000) });
  const valuation = async () => {
    const ctx = await reader.readReserveContexts();
    const snap = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
    const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  const landed = () => oil.executed.filter((e) => e.mutate).length;
  return { chain, oil, dispatcher, valuation, pool, broadcasts, latest, pending, mine, consumeByOther, landed };
}

/** Fire the emergency rung and return the SENT record exactly as the monitor would persist it. */
async function sendEmergency(r: Awaited<ReturnType<typeof rig>>): Promise<DispatchRecord> {
  const rec = record("emergency-unwind", "emergency", 1.04);
  const pre: { nonce?: number }[] = [];
  const first = await r.dispatcher.dispatch({ record: rec, valuation: await r.valuation(), persistBeforeSend: async (i) => void pre.push(i) });
  assert.equal(first.status, "SENT", `harness: the emergency send must go out: ${JSON.stringify(first)}`);
  assert.equal(pre[0]?.nonce, 0, "harness: nonce 0 persisted before send");
  assert.deepEqual(r.broadcasts, [0], "harness: one broadcast under nonce 0");
  return { ...rec, status: "SENT", txHash: (first as { txHash: Hex }).txHash, sentNonce: pre[0].nonce };
}

describe("RED TEAM RT-20261124-11: the Base keeper must declare a dropped or replaced SENT transaction dead", () => {
  it("RT-20261124-11 forgotten: the RPC dropped the emergency send (pending == latest == sentNonce) — confirm must not keep answering SENT", async () => {
    const r = await rig();
    const sent = await sendEmergency(r);
    r.pool.delete(0); // the node forgot it
    assert.equal(r.latest(), 0, "harness: nonce 0 never mined");
    assert.equal(r.pending(), 0, "harness: the node holds nothing at nonce 0");

    for (let tick = 1; tick <= 3; tick++) {
      const res = await r.dispatcher.confirm(sent);
      assert.notEqual(
        res.status,
        "SENT",
        `ATTACK WORKS (tick ${tick}): the emergency tx was dropped by the RPC, yet confirm still says SENT — the record never leaves SENT, ` +
          `reArmIneffective stays blocked and the account runs to liquidation with no further keeper action: ${JSON.stringify(res)}`
      );
    }
    assert.equal(r.landed(), 0, "harness: no unwind ever landed");
  });

  it("RT-20261124-11 replaced: nonce 0 was consumed by another keeper transaction (latest > sentNonce, no receipt for H) — confirm must not keep answering SENT", async () => {
    const r = await rig();
    const sent = await sendEmergency(r);
    r.consumeByOther(0);
    assert.equal(r.latest(), 1, "harness: nonce 0 consumed");
    assert.equal(r.landed(), 0, "harness: the emergency unwind did not land");

    for (let tick = 1; tick <= 3; tick++) {
      const res = await r.dispatcher.confirm(sent);
      assert.notEqual(
        res.status,
        "SENT",
        `ATTACK WORKS (tick ${tick}): the emergency hash can never mine (its nonce is spent), yet confirm still says SENT — ` +
          `the last-resort protection is silently gone: ${JSON.stringify(res)}`
      );
    }
  });

  it("RT-20261124-11 burn: a cross-chain closeLpAndBurn send that was replaced is never declared dead by confirmBurn either", async () => {
    const r = await rig({ burn: true });
    r.oil.defaultCloseYield = { usdc: 2_000_000_000n, other: 0n };
    const rec = record("burn-emergency", "emergency", 1.1);
    const pre: { nonce?: number }[] = [];
    const first = await r.dispatcher.dispatchBurn({ record: rec, usdcNeeded: 3_000_000_000n, expectedRecipient: RECIPIENT, collateralAssetForProbe: CBBTC, maxFeeBps: 2, minFinalityThreshold: 1000, persistBeforeSend: async (i) => void pre.push(i) });
    assert.equal(first.status, "SENT", `harness: the burn must go out: ${JSON.stringify(first)}`);
    const hash = (first as { txHash: Hex }).txHash;
    const sent: DispatchRecord = { ...rec, status: "SENT", txHash: hash, sentNonce: pre[0].nonce, bridge: { chain: "base", stage: "burn-sent", burnTxHash: hash, amountUsdc: "0", recipient: RECIPIENT } as never };
    r.consumeByOther(0);

    const res = await r.dispatcher.confirmBurn(sent);
    assert.notEqual(
      res.status,
      "SENT",
      `ATTACK WORKS: the burn's nonce is spent by another transaction and its hash can never mine, yet confirmBurn still says SENT forever: ${JSON.stringify(res)}`
    );
  });
});
