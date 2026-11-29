/**
 * The router's keeper-path swap binding, as the keeper meets it (RT-20261124-6). On the keeper path the router sells
 * a leg only in the LP pool itself, at a quote within KEEPER_QUOTE_MAX_SKEW_BPS of its live price, with at most
 * KEEPER_MAX_SLIPPAGE_BPS of slippage, and refuses a pool with no USDC leg. The keeper quotes from the LP pool's own
 * spot and spacing, so an honest keeper meets these only when the price moved after it read it (wait and re-quote)
 * or when no retry can help (permanent; the owner can still close). An anonymous FAILED here would spend an attempt
 * and, five of them later, abandon the rung — in exactly the market the rung exists for.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS, strategyRouterAbi } from "../src/abi/oilskin.js";
import { KeeperDispatcher, keeperExecAbi } from "../src/dispatch/keeperDispatcher.js";
import { KEEPER_MAX_SLIPPAGE_BPS } from "../src/dispatch/quote.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";
/** The 1.25 floor's ladder (1.23 / 1.16 / 1.09 / 1.05) these fixtures were written for; the shared default is the 1.13 floor's since Next up 89. */
const LADDER_125 = ladderFor(1.25);

const KEY = ("0x" + "43".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const CL_POOL = getAddress("0x3000000000000000000000000000000000000003") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function record(): DispatchRecord {
  const now = "2026-11-24T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:derisk`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.08, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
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

describe("the router's keeper swap binding, by name (RT-20261124-6)", () => {
  it("KeeperQuoteOffSpot: WAITING — the price rose after the keeper read it; nothing sent, no attempt spent, and it goes through once re-quoted", async () => {
    const r = await rig();
    r.oil.routerGuard = { name: "KeeperQuoteOffSpot", args: [10n ** 20n, 2n * 10n ** 20n, 100n] };
    const held = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
    assert.equal(held.status, "REFUSED", JSON.stringify(held));
    if (held.status !== "REFUSED") return;
    assert.equal(held.waiting, true);
    assert.notEqual(held.permanent, true);
    // The router refuses both sides of spot, so the copy says "off", not "under" (Next up 12).
    assert.match(held.reason, /more than 100 bps off the LP pool's live price \(KeeperQuoteOffSpot\) — waiting to re-quote/);
    // …and its wait is capped: the agent's next dispatch re-reads spot, so a refusal that outlasts this is a fault.
    assert.equal((held as { waitCapS?: number }).waitCapS, 120);
    assert.equal(r.landed(), 0);
    r.oil.routerGuard = null;
    const sent = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
    assert.equal(sent.status, "SENT", JSON.stringify(sent));
    assert.equal(r.landed(), 1);
  });

  it("KeeperAccountHealthy (Next up 10): WAITING — the chain reads the account over the repay rung's disarm; nothing sent, no attempt spent", async () => {
    const r = await rig();
    r.oil.routerGuard = { name: "KeeperAccountHealthy", args: [ACCOUNT_A, 1_800_000_000_000_000_000n, 1_730_000_000_000_000_000n] };
    const held = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
    assert.equal(held.status, "REFUSED", JSON.stringify(held));
    if (held.status !== "REFUSED") return;
    assert.equal(held.waiting, true);
    assert.notEqual(held.permanent, true);
    assert.match(held.reason, /lending HF 1\.8 is at or over 1\.73, the repay rung's disarm on chain \(KeeperAccountHealthy\) — waiting/);
    assert.notEqual(held.escalateNow, true, "with no oracle disagreement the wait is silent, as any guard wait");
    assert.equal(r.landed(), 0);
    r.oil.routerGuard = null;
    const sent = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
    assert.equal(sent.status, "SENT", JSON.stringify(sent));
  });

  it("KeeperAccountHealthy while the venue's oracle is the optimist (Next up 10): still waiting, but a person hears at once", async () => {
    const r = await rig();
    r.oil.routerGuard = { name: "KeeperAccountHealthy", args: [ACCOUNT_A, 1_190_000_000_000_000_000n, 1_180_000_000_000_000_000n] };
    const v = await r.valuation();
    const valuation = { ...v, oracleDisagreement: { venueHfWad: 1_190_000_000_000_000_000n, impliedFloorWad: 1_150_000_000_000_000_000n, impliedCeilingWad: 1_160_000_000_000_000_000n, direction: "venue-optimistic" as const, reasons: [] } };
    const held = await r.dispatcher.dispatch({ record: record(), valuation });
    assert.equal(held.status, "REFUSED", JSON.stringify(held));
    if (held.status !== "REFUSED") return;
    assert.equal(held.waiting, true);
    assert.equal(held.escalateNow, true);
    assert.match(held.reason, /venue's oracle reads this collateral higher than the keeper's price feed \(venue HF 1\.19, the feed implies at least 1\.15\)/);
    assert.equal(r.landed(), 0);
  });

  for (const [name, args, pattern] of [
    ["RouteNotLpPool", [CL_POOL, 2000, 100], /RouteNotLpPool: spacing 2000, the pool's is 100\).*the owner can still close/],
    ["PoolWithoutUsdc", [POOL], /has no USDC leg \(PoolWithoutUsdc\).*the owner can still close/],
    ["KeeperSlippageAboveCap", [300, 200], /300 bps is above the router's keeper cap of 200 bps \(KeeperSlippageAboveCap\)/],
  ] as const) {
    it(`${name}: a PERMANENT refusal — retrying cannot change it, a person must hear`, async () => {
      const r = await rig();
      r.oil.routerGuard = { name, args };
      const out = await r.dispatcher.dispatch({ record: record(), valuation: await r.valuation() });
      assert.equal(out.status, "REFUSED", JSON.stringify(out));
      if (out.status !== "REFUSED") return;
      assert.equal(out.permanent, true);
      assert.notEqual(out.waiting, true);
      assert.match(out.reason, pattern);
      assert.equal(r.landed(), 0);
    });
  }

  it("the four errors decode from the simulation's ABI once each, and the keeper's caps are the router's constants", () => {
    for (const name of ["KeeperQuoteOffSpot", "RouteNotLpPool", "PoolWithoutUsdc", "KeeperSlippageAboveCap"]) {
      assert.equal(keeperExecAbi.filter((x) => x.type === "error" && x.name === name).length, 1, `${name} decodes unambiguously`);
      assert.equal(strategyRouterAbi.filter((x) => x.type === "error" && x.name === name).length, 1);
    }
    const sol = readFileSync(join(import.meta.dirname, "../../../contracts/src/router/StrategyRouter.sol"), "utf8");
    const cap = /uint16 public constant KEEPER_MAX_SLIPPAGE_BPS = (\d+);/.exec(sol);
    assert.ok(cap, "KEEPER_MAX_SLIPPAGE_BPS not found");
    assert.equal(Number(cap![1]), 200);
    assert.ok(CFG.swapMaxSlippageBps <= Number(cap![1]), "this test's config slippage is inside the router's keeper cap");
    assert.equal(KEEPER_MAX_SLIPPAGE_BPS, Number(cap![1]), "quote.ts refuses what the router refuses");
    // The config refuses a slippage the router would refuse, at start rather than on every dispatch.
    const src = readFileSync(join(import.meta.dirname, "../../src/config.ts"), "utf8");
    // …and a slippage under it too (RT-20261126-40): the router keeps a thin pool's leg only at the full cap.
    assert.match(src, new RegExp(`"SWAP_MAX_SLIPPAGE_BPS", CONFIG_DEFAULTS\\.swapMaxSlippageBps, \\{ min: ${cap![1]}, max: ${cap![1]}, integer: true \\}`));
    assert.match(src, new RegExp(`^  swapMaxSlippageBps: ${cap![1]},$`, "m"), "the keeper's default is the router's full keeper cap");
  });
});
