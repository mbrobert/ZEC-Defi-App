import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
/** Pinned by the founder's choice (2026-12-02, Next up 40): the 1.25 floor's ladder this proof was written for (Next up 89 moved the default to 1.13). */
const HF_LADDER = ladderFor(1.25);
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, ACCOUNT_B, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

/**
 * Red team RT-20261124-12 (Medium): concurrent Base dispatches share the keeper's pending nonce. PK-4 (perps,
 * docs/AUDIT-2026-11-22.md) was fixed with `serialised()` in perps/dispatcher.ts, but the Base
 * `KeeperDispatcher.dispatch` (keeperDispatcher.ts:657-662) and `dispatchBurn` (:807-812) still read
 * `eth_getTransactionCount(pending)` per dispatch, then await the book read, `persistBeforeSend` and the
 * send, with no queue around them. `HealthMonitor.tick` runs `evaluateOne` through `mapBounded` at
 * `config.concurrency` (default 4), so two accounts whose rungs fire in one tick dispatch concurrently.
 *
 * Attacker: an outsider holding self-owned Sybil OilskinAccounts just above a rung, pushed across in the
 * same tick as the victim (or simply a fleet-wide price drop). No key needed.
 *
 * The mempool here behaves as a Base node does for two near-simultaneous sends with identical fee
 * estimates: a second transaction at a nonce already in the pool is refused ("replacement transaction
 * underpriced"). So the realistic branch (the refuters' correction) is proven: the victim's protective
 * unwind is not sent this tick and an attempt is burned. A pending-nonce read barrier (the PK-4 rig) makes
 * the overlap deterministic: a reader waits up to 100 ms for a second reader; a serialised dispatcher never
 * overlaps, so its first read times out alone and the second reads after the first send is in the pool.
 *
 * Passing = the attack fails: both accounts' protective sends go out under distinct nonces and both land.
 */

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function record(account: Address, action: string, rung: string, hf: number): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${account.toLowerCase()}:1:1:${action}`, account: account.toLowerCase() as Address, episode: 1, seq: 1, action, rung, hf, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
}

async function rig() {
  const chain = newMockChain();
  // Victim A and Sybil B, both through the repay rung.
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
  cbBtcPosition(chain, ACCOUNT_B, debtForHf(1.15));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  oil.setPositions(ACCOUNT_B, [5n, 6n, 7n, 8n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);

  // The PK-4 barrier on pending-nonce reads.
  let arrived = 0;
  let release: (() => void) | null = null;
  const barrier = () =>
    new Promise<void>((res) => {
      arrived += 1;
      if (arrived >= 2 && release) {
        release();
        release = null;
        arrived = 0;
        res();
        return;
      }
      const t = setTimeout(() => {
        release = null;
        arrived = 0;
        res();
      }, 100);
      release = () => {
        clearTimeout(t);
        res();
      };
    });

  // The mempool: held unmined until mine(); a same-nonce send is refused (identical fees, no 10 % bump).
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const broadcasts: number[] = [];
  const refused: number[] = [];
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
      const tag = String(p[1] ?? "latest");
      if (tag === "pending") {
        await barrier();
        return `0x${pending().toString(16)}`;
      }
      return `0x${latest().toString(16)}`;
    }
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const nonce = parseTransaction(raw).nonce ?? 0;
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      if (pool.has(nonce)) {
        refused.push(nonce);
        throw new Error("replacement transaction underpriced");
      }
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

  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const sink = memorySink();
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: HF_LADDER, log: new Logger(sink.sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000) });
  const valuation = async (account: Address) => {
    const ctx = await reader.readReserveContexts();
    const snap = await reader.readAccount(account, ctx, chain.blockNumber);
    const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  const landedFor = (account: Address) => oil.executed.filter((e) => e.mutate && e.account.toLowerCase() === account.toLowerCase()).length;
  return { dispatcher, valuation, broadcasts, refused, mine, landedFor };
}

describe("RED TEAM RT-20261124-12: two Base accounts dispatched in one tick share the keeper's pending nonce", () => {
  it("RT-20261124-12: a Sybil's rung firing beside the victim's must not cost the victim its protective unwind", async () => {
    const r = await rig();
    const vA = await r.valuation(ACCOUNT_A);
    const vB = await r.valuation(ACCOUNT_B);
    const preA: { nonce?: number }[] = [];
    const preB: { nonce?: number }[] = [];

    // What mapBounded(…, concurrency 4, evaluateOne) does when both rungs fire in one tick.
    const [resA, resB] = await Promise.all([
      r.dispatcher.dispatch({ record: record(ACCOUNT_A, "repay", "repay", 1.15), valuation: vA, persistBeforeSend: async (i) => void preA.push(i) }),
      r.dispatcher.dispatch({ record: record(ACCOUNT_B, "repay", "repay", 1.15), valuation: vB, persistBeforeSend: async (i) => void preB.push(i) }),
    ]);

    assert.equal(preA.length, 1, `victim reached the pre-send persist: ${JSON.stringify(resA)}`);
    assert.equal(preB.length, 1, `sybil reached the pre-send persist: ${JSON.stringify(resB)}`);
    assert.notEqual(
      preA[0].nonce,
      preB[0].nonce,
      `attacker forced a nonce collision: victim and sybil both persisted and pinned their send to nonce ${preA[0].nonce}`
    );
    assert.deepEqual(r.refused, [], `attacker got a protective send refused by the node at nonce(s) ${JSON.stringify(r.refused)}`);
    assert.equal(resA.status, "SENT", `attacker kept the victim's protective unwind from being sent this tick: ${JSON.stringify(resA)}`);
    assert.equal(resB.status, "SENT", `one of the two same-tick protective sends was lost: ${JSON.stringify(resB)}`);
    assert.equal(new Set(r.broadcasts).size, 2, `only ${r.broadcasts.length} send(s) reached the mempool (nonces ${JSON.stringify(r.broadcasts)})`);

    await r.mine();
    assert.equal(r.landedFor(ACCOUNT_A), 1, "attacker denied the victim's unwind: it never landed on chain this tick");
    assert.equal(r.landedFor(ACCOUNT_B), 1, "the sybil's unwind did not land");
  });
});
