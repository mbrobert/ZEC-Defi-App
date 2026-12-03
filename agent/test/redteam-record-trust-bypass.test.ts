/**
 * BYPASS of the RT-20261126-15 fix (triage verifier, 2026-12-03): the keeper trusted a store record's `disarmHf` and `action`, so a well-formed store edit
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

describe("BYPASS RT-20261126-15: a record naming a rung the ladder does not know skips the action check and keeps its stored disarmHf", () => {
  // HF 1.60 on an entry of 2.00: under the repay disarm (1.73), so the router's on-chain keeper gate (Next up 10) lets an
  // LP close through. The honest repay rung closes about a third of the LP's value; the forged record closes all of it.
  it("control: the honest repay record closes only part of the LP", async () => {
    const r = await dispatcherRig(1.6, 2.0);
    const res = await r.dispatcher.dispatch({ record: edited({ status: "PENDING", attempts: 0, error: undefined }), valuation: null });
    assert.ok(r.oil.txFrom.length > 0, JSON.stringify(res));
    assert.ok(r.idsLeft().length > 0, `repay should leave LP: ${JSON.stringify(r.idsLeft())}`);
  });

  it("control: the fix refuses rung 'repay' with action 'emergency-unwind'", async () => {
    const r = await dispatcherRig(1.6, 2.0);
    const res = await r.dispatcher.dispatch({ record: edited({ status: "PENDING", attempts: 0, action: "emergency-unwind" }), valuation: null });
    assert.equal(res.status, "REFUSED", JSON.stringify(res));
    assert.equal(r.oil.txFrom.length, 0);
  });

  it("an edited PENDING record with rung 'Repay' (unknown id), action 'emergency-unwind', disarmHf 3.0 is refused with nothing sent", async () => {
    const r = await dispatcherRig(1.6, 2.0);
    const res = await r.dispatcher.dispatch({
      record: edited({ key: `${A}:1:1:emergency-unwind`, rung: "Repay", action: "emergency-unwind", disarmHf: 3.0, status: "PENDING", attempts: 0, error: undefined }),
      valuation: null,
    });
    assert.equal(r.oil.txFrom.length, 0, `sent: ${JSON.stringify(res)}; LP ids left ${JSON.stringify(r.idsLeft())}`);
    assert.deepEqual(r.idsLeft(), [1, 2, 3, 4]);
  });

  it("the same with a healthy account at HF 1.80 (disarmHf 3.0): the keeper's own check does not stop it either", async () => {
    const r = await dispatcherRig(1.8, 2.0);
    const res = await r.dispatcher.dispatch({
      record: edited({ key: `${A}:1:1:emergency-unwind`, rung: "bogus", action: "emergency-unwind", disarmHf: 3.0, status: "PENDING", attempts: 0, error: undefined }),
      valuation: null,
    });
    assert.notEqual(res.status, "CONFIRMED");
    assert.equal(r.oil.txFrom.length, 0, `sent: ${JSON.stringify(res)}; LP ids left ${JSON.stringify(r.idsLeft())}`);
  });
});
