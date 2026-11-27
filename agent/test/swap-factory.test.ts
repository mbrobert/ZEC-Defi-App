import { test } from "node:test";
import assert from "node:assert/strict";
import type { PublicClient } from "viem";
import { offerablePools } from "@zyo/shared";
import { checkEngineRouteFactories, engineUsdcPools } from "../src/services/swapFactory.js";
import type { Address } from "../src/types/evm.js";

/**
 * Next up 11 (Low, review of `4bd05dd`). The router binds a leg's swap route to the LP pool by its tokens
 * and tick spacing, and the Slipstream SwapRouter resolves its pool from (tokens, spacing) on ITS factory.
 * An engine pool from another factory would pass the router's check while the swap ran in that factory's
 * twin. The keeper reads, at start, every served USDC engine pool's `factory()` against the SwapRouter's,
 * and says so loudly on a mismatch. It changes no action.
 */

const ROUTER = "0x2000000000000000000000000000000000000001" as Address;
const ADAPTER = "0x2000000000000000000000000000000000000003" as Address;
const SWAP_ROUTER = "0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5" as Address;
const FACTORY = "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A" as Address;
const OTHER_FACTORY = "0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef" as Address;

function client(factoryOf: (pool: string) => Address | Error, routerFactory: Address | Error = FACTORY): PublicClient {
  return {
    readContract: async (a: { address: string; functionName: string }) => {
      if (a.functionName === "SWAP") return ADAPTER;
      if (a.functionName === "ROUTER") return SWAP_ROUTER;
      if (a.functionName === "factory") {
        const f = a.address.toLowerCase() === SWAP_ROUTER.toLowerCase() ? routerFactory : factoryOf(a.address.toLowerCase());
        if (f instanceof Error) throw f;
        return f;
      }
      throw new Error(`unexpected ${a.functionName}`);
    },
  } as unknown as PublicClient;
}

test("the served pools are the Aerodrome engine pools with a USDC leg", () => {
  const ids = engineUsdcPools().map((p) => p.id).sort();
  assert.deepEqual(ids, ["aero-cbbtc-usdc", "aero-usdc-weth-5", "aero-usdt-usdc"]);
  for (const p of engineUsdcPools()) assert.ok(offerablePools().some((o) => o.id === p.id));
});

test("every served pool on the SwapRouter's factory: ok", async () => {
  const r = await checkEngineRouteFactories(client(() => FACTORY), ROUTER, { deadlineMs: 500 });
  assert.equal(r.ok, true);
  assert.equal(r.swapRouter?.toLowerCase(), SWAP_ROUTER.toLowerCase());
  assert.equal(r.swapFactory?.toLowerCase(), FACTORY.toLowerCase());
  assert.deepEqual(r.mismatched, []);
  assert.deepEqual(r.unreadable, []);
});

test("a served pool on another factory is named, with both factories", async () => {
  const twin = engineUsdcPools()[0];
  const r = await checkEngineRouteFactories(
    client((pool) => (pool === twin.poolAddress!.toLowerCase() ? OTHER_FACTORY : FACTORY)),
    ROUTER,
    { deadlineMs: 500 },
  );
  assert.equal(r.ok, false);
  assert.equal(r.mismatched.length, 1);
  assert.equal(r.mismatched[0].id, twin.id);
  assert.equal(r.mismatched[0].factory.toLowerCase(), OTHER_FACTORY.toLowerCase());
});

test("an unreadable pool or SwapRouter is not ok, and never reported as a match", async () => {
  const one = engineUsdcPools()[1];
  const r = await checkEngineRouteFactories(client((pool) => (pool === one.poolAddress!.toLowerCase() ? new Error("timeout") : FACTORY)), ROUTER, { deadlineMs: 500 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.unreadable.map((u) => u.id), [one.id]);
  const noRouter = await checkEngineRouteFactories(client(() => FACTORY, new Error("socket hang up")), ROUTER, { deadlineMs: 500 });
  assert.equal(noRouter.ok, false);
  assert.equal(noRouter.swapFactory, null);
});
