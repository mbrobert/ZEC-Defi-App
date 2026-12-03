/**
 * RT-20261128-15 (Suspected): since a0516f4 a curated pool pushed to a raw price ratio of 2^64 made the keeper's own
 * quote throw "the router would refuse this quote" before the venue's TWAP guard was reached, so the planner REFUSED,
 * the refusal was counted and a rung other than the last resort was ABANDONED after the attempt cap — where the guard's
 * `SpotFarFromTwap` would have been an uncounted wait. No quote the router accepts exists at such a price (its band
 * arithmetic overflows), so the keeper now answers a wait a person hears at once (`quoteHold`), never a counted one.
 * Any other pool the keeper cannot quote is still a counted refusal.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 200, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

function rig(sqrtPriceX96: bigint) {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.15));
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  // The mock's default pool is USDC as token0 against a non-USDC token1 — the side whose quote ratio is the price.
  oil.poolPrices.set(POOL, sqrtPriceX96);
  oil.setPositions(ACCOUNT_A, [1n, 2n].map((id) => ({ id, poolId: POOL })));
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  const client = chain.publicClient();
  const dispatcher = new KeeperDispatcher({
    client,
    wallet: createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() }),
    keeper: KEEPER,
    router: ROUTER,
    lpVenue: LP_VENUE,
    usdc: USDC,
    reader: new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 }),
    ladder: ladderFor(1.25),
    log: new Logger(memorySink().sink, "debug"),
    config: CFG,
    now: () => new Date(Number(chain.nowS) * 1000),
  });
  return { oil, dispatcher };
}

function repay(): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:repay`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.15, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
}

describe("RT-20261128-15 bypass (triage verifier): push past 2^64 to within ~100 ticks of MAX_TICK", () => {
  it("sqrtPrice = MAX_SQRT_RATIO - 1 (same push direction, same empty range): still a wait", async () => {
    const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
    const r = rig(MAX_SQRT_RATIO - 1n);
    const res = await r.dispatcher.dispatch({ record: repay(), valuation: null });
    console.log("RESULT", JSON.stringify(res));
    assert.equal(res.status, "REFUSED", JSON.stringify(res));
    const ref = res as { waiting?: boolean; escalateNow?: boolean; reason: string };
    assert.equal(ref.waiting, true, "a wait, never an attempt — the rung is not abandoned at the cap: " + ref.reason);
    assert.equal(r.oil.txFrom.length, 0, "nothing broadcast");
  });
  it("sqrtPrice 2^159.99 (tick ~887,200, inside 100 ticks of MAX_TICK): still a wait", async () => {
    const sp = (1461446703485210103287273052203988822378723970342n * 99_700n) / 100_000n;
    const r = rig(sp);
    const res = await r.dispatcher.dispatch({ record: repay(), valuation: null });
    console.log("RESULT", JSON.stringify(res));
    const ref = res as { waiting?: boolean; reason: string };
    assert.equal(ref.waiting, true, "a wait: " + ref.reason);
  });
});
