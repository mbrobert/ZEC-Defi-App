/**
 * RT-20261126-15 (Suspected): the keeper trusted a store record's `disarmHf` and `action`, so a well-formed store edit
 * made the honest keeper unwind a healthy account (worse than the documented suppression). Bounded now by what the
 * keeper can recompute: a resumed record is judged on the ladder the router records (RT-20261126-36), and a record whose
 * action is not its rung's is refused. `attempts` cannot be recomputed: edited down it buys retries the rung would make
 * anyway; edited up it abandons a rung (the documented suppression class: RISKS §10, "The store is the keeper's own disk").
 * The rig is redteam-resume-stale-ladder.test.ts's dispatcher rig.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, decodeFunctionData, encodeFunctionResult, getAddress, parseUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { HF_LADDER } from "@zyo/shared";
import { GRANT_SELECTORS, strategyRouterAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const A = ACCOUNT_A.toLowerCase();

const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = {
  deadlineMs: 1_000,
  bandToleranceBps: 100,
  bandMaxToleranceBps: 500,
  txDeadlineS: 120,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  swapMaxSlippageBps: 100,
  maxValueProbes: 24,
  grantExpiryWarnS: 7 * 86_400,
};

async function dispatcherRig(hf: number, entryHf: number) {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(hf));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n]) oil.setCloseYield(id, 12_000_000_000n); // $12,000 each
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  // The router also answers the owner's re-recorded entry HF, so a fixed dispatcher has something to read.
  const inner = chain.contracts.get(ROUTER.toLowerCase())!;
  chain.contracts.set(ROUTER.toLowerCase(), (data, from) => {
    try {
      const d = decodeFunctionData({ abi: strategyRouterAbi, data });
      if (d.functionName === "entryHfWad")
        return encodeFunctionResult({ abi: strategyRouterAbi, functionName: "entryHfWad", result: parseUnits(entryHf.toString(), 18) });
    } catch {
      /* not a router-ABI call: the mock's own handler decides */
    }
    return inner(data, from);
  });
  const client = chain.publicClient();
  const dispatcher = new KeeperDispatcher({
    client,
    wallet: createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() }),
    keeper: KEEPER,
    router: ROUTER,
    lpVenue: LP_VENUE,
    usdc: USDC,
    reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 }),
    ladder: HF_LADDER,
    log: new Logger(memorySink().sink, "debug"),
    config: CFG,
    now: () => new Date(Number(chain.nowS) * 1000),
  });
  const idsLeft = () => (oil.positions.get(A) ?? []).map((p) => Number(p.id));
  return { oil, dispatcher, idsLeft };
}


function edited(over: Partial<DispatchRecord>): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${A}:1:1:repay`, account: A as Address, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.6, disarmHf: 1.73, status: "REFUSED", attempts: 1, error: "cannot read LP state", createdAt: now, updatedAt: now, ...over };
}

describe("RT-20261126-15: a store edit cannot make the honest keeper unwind a healthy account", () => {
  it("a resumed record whose disarmHf was raised is judged on the router's ladder: HF 1.80 on an entry of 2.00 (repay disarm 1.73) is left alone", async () => {
    const r = await dispatcherRig(1.8, 2.0);
    const res = await r.dispatcher.dispatch({ record: edited({ disarmHf: 3.0 }), valuation: null });
    assert.equal(res.status, "SUPERSEDED", JSON.stringify(res));
    assert.equal(r.oil.txFrom.length, 0, "nothing broadcast");
    assert.deepEqual(r.idsLeft(), [1, 2, 3, 4]);
  });

  it("a record whose action was edited to an emergency unwind on the repay rung is refused, nothing sent", async () => {
    const r = await dispatcherRig(1.6, 2.0);
    const res = await r.dispatcher.dispatch({ record: edited({ action: "emergency-unwind" }), valuation: null });
    assert.equal(res.status, "REFUSED", JSON.stringify(res));
    assert.equal((res as { permanent?: boolean }).permanent, true);
    assert.equal(r.oil.txFrom.length, 0, "nothing broadcast");
  });

  it("control: the unedited record at HF 1.60 under the 1.73 disarm still unwinds", async () => {
    const r = await dispatcherRig(1.6, 2.0);
    const res = await r.dispatcher.dispatch({ record: edited({}), valuation: null });
    assert.ok(r.oil.txFrom.length > 0, JSON.stringify(res));
  });
});
