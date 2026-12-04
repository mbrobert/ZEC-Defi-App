import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS, accountCreatedEvent } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import { heldSendsFromStore } from "../src/dispatch/heldSends.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

/**
 * RED TEAM (triage verifier) — RT-20261126-34 bypass: a priced-out send whose record is SUPERSEDED is never re-priced.
 *
 * The fix re-prices a keeper send only through the record that made it: `confirm` for a SENT record, the replay guard
 * for a FAILED one with `sentNonce`. But HealthMonitor.evaluateOne, when a more severe rung fires for the account,
 * marks every PENDING / FAILED / REFUSED / LOGGED_ONLY record of that account SUPERSEDED — including a FAILED record
 * whose send is out under its persisted nonce (a lost send answer, a NONCE_OUT_ANSWER wait, the replay guard's own
 * "still unmined" wait). A superseded record is never resumed, so nothing re-prices its nonce again, and every later
 * keeper nonce — the new emergency unwind of the same account included — queues behind it.
 *
 * Scene (the row's own M-2 mempool rig: pending counts the pool; a send whose max fee is under the base fee cannot be
 * included and blocks every later nonce): A's repay is relayed at nonce 0 but its answer is lost (FAILED, sentNonce 0),
 * and the base fee triples before a block. The crash takes A to HF 1.04. Next tick the replay guard re-prices nonce 0
 * once (the fix working), then the emergency rung fires and supersedes the repay record; the emergency unwind goes out
 * at nonce 1. The base fee triples again before a block. From then on only nonce 1 is re-priced; nonce 0 never is.
 *
 * Passing = the attack fails: A's emergency unwind lands.
 */

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const DCFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };
const MCFG: MonitorConfig = {
  concurrency: 1,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: 0n,
  unknownEscalationStreak: 2,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 5_000,
  maxRecordStalls: 3,
  maxRungRefires: 2,
  clockDriftMaxS: 120,
};

function memoryStore(): KeeperStore {
  const s = new KeeperStore("/oilskin-redteam-memory-store.json");
  const x = s as unknown as Record<string, unknown>;
  x.state = emptyState();
  x.locked = true;
  x.persist = async () => undefined;
  x.assertLockOurs = async () => undefined;
  x.assertUntampered = async () => undefined;
  return s;
}

function rig() {
  const chain = newMockChain();
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15)); // the repay rung (1.16) on ladderFor(1.25)
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);

  // The M-2 mempool, with the base-fee inclusion rule and a lost send answer (as redteam-base-stuck-fee-lost-answer).
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const broadcasts: { nonce: number; maxFeePerGas: bigint }[] = [];
  const lose = { next: false };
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
      return `0x${(tag === "pending" ? pending() : latest()).toString(16)}`;
    }
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const tx = parseTransaction(raw);
      const nonce = tx.nonce ?? 0;
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      broadcasts.push({ nonce, maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice ?? 0n });
      pool.set(nonce, raw);
      if (lose.next) {
        lose.next = false;
        throw new Error("request timed out after relay");
      }
      return keccak256(raw);
    }
    return orig(args as never);
  };
  const mine = async () => {
    for (let n = latest(); pool.has(n); n = latest()) {
      const raw = pool.get(n)!;
      const tx = parseTransaction(raw);
      if ((tx.maxFeePerGas ?? tx.gasPrice ?? 0n) < chain.gasPrice) return;
      pool.delete(n);
      await execute(raw);
    }
  };

  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const store = memoryStore();
  // Setup (founder's standing permission, 2026-12-02 triage; no assertion changed): the dispatcher is wired with the
  // store's held sends, as keeper.ts wires it — since review W9-R1 another record's send is re-priced only as a version
  // written on its own record first.
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: ladderFor(1.25), log: new Logger(memorySink().sink, "debug"), config: DCFG, now: () => new Date(Number(chain.nowS) * 1000), heldSends: heldSendsFromStore(store, () => new Date(Number(chain.nowS) * 1000)) });
  const monitor = new HealthMonitor({
    reader,
    discovery: new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
    store,
    ladder: ladderFor(1.25),
    entryHf: null,
    dispatcher,
    log: new Logger(memorySink().sink, "debug"),
    config: MCFG,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: () => undefined,
    onFatal: (e) => {
      throw e;
    },
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  /** One keeper tick; then the base fee moves by `rise` (sustained full blocks); then a block; then 30 s pass. */
  const tick = async (rise = 1n) => {
    await monitor.tick(watchdog.beginTick());
    chain.gasPrice *= rise;
    await mine();
    chain.blockNumber += 1n;
    chain.nowS += 30n;
  };
  const records = () => store.listDispatches({ account: ACCOUNT_A }).map((d) => `${d.rung}:${d.status}:nonce ${d.sentNonce ?? "-"}`).join(", ");
  return { chain, store, pool, broadcasts, lose, latest, tick, records, oil };
}

async function scene(secondRise: bigint) {
  const r = rig();
  const trail: string[] = [];
  r.lose.next = true;
  await r.tick(3n); // repay fires, nonce 0 relayed with its answer lost; the base fee triples before a block
  trail.push(`t1 ${r.records()}`);
  assert.equal(r.pool.has(0), true, `premise: nonce 0 is held, priced out (${trail})`);
  assert.match(r.records(), /repay:FAILED:nonce 0/, "premise: the repay record is FAILED with its persisted nonce");
  cbBtcPosition(r.chain, ACCOUNT_A, debtForHf(1.04)); // the crash goes on: A falls under the emergency rung (1.05)
  await r.tick(secondRise); // replay guard re-prices nonce 0 once; the emergency rung fires and supersedes the repay
  trail.push(`t2 ${r.records()} latest=${r.latest()}`);
  for (let i = 3; i <= 7; i++) {
    await r.tick();
    trail.push(`t${i} ${r.records()} latest=${r.latest()}`);
  }
  const bc = r.broadcasts.map((x) => `n${x.nonce}@${x.maxFeePerGas}`).join(" ");
  return { r, trail: trail.join(" | "), bc };
}

describe("RT-20261126-34 bypass (triage verifier): a priced-out send whose record is superseded is never re-priced", () => {
  it("control: no second rise — nonce 0's single re-price lands and A's emergency unwind lands after it", async () => {
    const { r, trail, bc } = await scene(1n);
    assert.match(trail, /repay:SUPERSEDED:nonce 0/, `harness: the repay record was superseded by the emergency rung (${trail})`);
    assert.ok(r.latest() >= 2, `control: nonces 0 and 1 both mined (latest ${r.latest()}; ${trail}; ${bc})`);
  });

  it("the base fee rises again after the supersede — the keeper still re-prices nonce 0 and A's emergency unwind lands", async () => {
    const { r, trail, bc } = await scene(3n);
    assert.match(trail, /repay:SUPERSEDED:nonce 0/, `harness: the repay record was superseded by the emergency rung (${trail})`);
    const replaced = r.broadcasts.some((x) => x.nonce === 0 && x.maxFeePerGas >= r.chain.gasPrice);
    assert.ok(replaced, `attacker achieved: nonce 0 is never re-priced over base fee ${r.chain.gasPrice} once its record is SUPERSEDED (broadcasts: ${bc}; ${trail})`);
    assert.ok(r.latest() >= 2, `attacker achieved: A's emergency unwind (nonce 1) is frozen behind the superseded repay's nonce 0 — keeper latest nonce ${r.latest()} after five more ticks (${trail})`);
  });
});
