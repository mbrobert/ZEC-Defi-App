/**
 * The venue's keeper-path price guard, as the keeper meets it (AUDIT-2026-11-22 RC-2's other half). The venue
 * refuses a keeper's LP close while the pool's live tick is far from its 300 s average (`SpotFarFromTwap`), and
 * fails closed when the pool cannot answer for the window (`TwapUnavailable`). Before 2026-11-22 the keeper did
 * not know either by name: both were an anonymous FAILED, each one spent an attempt, and at the defaults
 * (5 attempts, 30 s poll) the rung was ABANDONED after 150 s — half the window the guard may need.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS, directLpVenueAbi, lpVenueAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher, keeperExecAbi } from "../src/dispatch/keeperDispatcher.js";
import { KEEPER_TWAP_WINDOW_S } from "../src/dispatch/types.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";
/** The 1.25 floor's ladder (1.23 / 1.16 / 1.09 / 1.05) these fixtures were written for; the shared default is the 1.13 floor's since Next up 89. */
const LADDER_125 = ladderFor(1.25);

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const CL_POOL = getAddress("0x3000000000000000000000000000000000000003") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function record(over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-11-22T00:00:00.000Z";
  // derisk: the rung that closes liquidity — a repay from idle USDC touches no pool and meets no guard
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:derisk`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.08, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

async function rig() {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.08));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n, 4n].map((id) => ({ id, poolId: POOL })));
  for (const id of [1n, 2n, 3n, 4n]) oil.setCloseYield(id, 12_000_000_000n);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, ladder: LADDER_125, log: new Logger(memorySink().sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000) });
  const valuation = async () => {
    const ctx = await reader.readReserveContexts();
    const v = evaluateSnapshot(await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber), { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    return v;
  };
  const landed = () => oil.executed.filter((e) => e.mutate).length;
  return { oil, dispatcher, valuation, landed };
}

describe("the venue's keeper price guard, by name", () => {
  it("SpotFarFromTwap: the close is REFUSED as WAITING — named, not permanent, nothing sent — and goes through once the guard lets go", async () => {
    const r = await rig();
    r.oil.twapGuard = { kind: "far", pool: CL_POOL, spotTick: -1200, twapTick: -400 };
    const held = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
    assert.equal(held.status, "REFUSED", JSON.stringify(held));
    if (held.status !== "REFUSED") return;
    assert.equal(held.waiting, true);
    assert.notEqual(held.permanent, true);
    assert.match(held.reason, /trades at tick -1200, its 300 s average is -400, and the venue allows 500 ticks between them \(SpotFarFromTwap\) — waiting for the average to catch up/);
    assert.equal(r.landed(), 0);
    // the average catches up
    r.oil.twapGuard = null;
    const sent = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
    assert.equal(sent.status, "SENT", JSON.stringify(sent));
    assert.equal(r.landed(), 1);
  });

  it("TwapUnavailable: a pool with no observation history is a PERMANENT refusal — retrying cannot fix it, a person must hear", async () => {
    const r = await rig();
    r.oil.twapGuard = { kind: "unavailable", pool: CL_POOL };
    const out = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
    assert.equal(out.status, "REFUSED");
    if (out.status !== "REFUSED") return;
    assert.equal(out.permanent, true);
    assert.notEqual(out.waiting, true);
    assert.match(out.reason, /cannot answer its 300 s average \(TwapUnavailable\).*the owner can still close/);
    assert.equal(r.landed(), 0);
  });

  it("the keeper's fragment carries both errors once, and the window it mirrors is the Solidity constant", () => {
    for (const name of ["SpotFarFromTwap", "TwapUnavailable"]) {
      assert.equal(keeperExecAbi.filter((x) => x.type === "error" && x.name === name).length, 1, `${name} decodes from the simulation's ABI, unambiguously`);
      assert.equal(lpVenueAbi.filter((x) => x.type === "error" && x.name === name).length, 1);
      assert.equal(directLpVenueAbi.filter((x) => x.type === "error" && x.name === name).length, 0);
    }
    const sol = readFileSync(join(import.meta.dirname, "../../../contracts/src/libraries/KeeperTwapGuard.sol"), "utf8");
    const m = /uint32 internal constant WINDOW = (\d+);/.exec(sol);
    assert.ok(m, "KeeperTwapGuard.WINDOW not found");
    assert.equal(Number(m![1]), KEEPER_TWAP_WINDOW_S);
    assert.match(sol, /error SpotFarFromTwap\(address pool, int24 spotTick, int24 twapTick, int24 maxDeviationTicks\);/);
    assert.match(sol, /error TwapUnavailable\(address pool\);/);
  });
});
