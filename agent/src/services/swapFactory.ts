import type { PublicClient } from "viem";
import { offerablePools, type CuratedPool } from "@zyo/shared";
import { aerodromeSwapAdapterRouterAbi, factoryViewAbi, strategyRouterAbi } from "../abi/oilskin.js";
import type { Address } from "../types/evm.js";
import { withDeadline } from "./deadline.js";

/**
 * Next up 11 (Low, review of `4bd05dd`). The router binds a leg's swap route to the LP pool by its tokens
 * and its tick spacing (`_requireRouteIsLpPool`), and the Slipstream SwapRouter resolves the pool it swaps
 * in from (tokens, spacing) on ITS OWN factory. An engine pool created by another factory would pass the
 * router's check while the swap ran in that factory's twin. Every served pool was read on the SwapRouter's
 * factory (VERIFIED-BASE-FACTS Addendum 25); this keeps that true at every start: a mismatch is said
 * loudly. It changes no action — the keeper's price floors still bound such a sale against the LP pool's
 * own price, and a leg that cannot meet them is kept (Next up 9).
 */

/** The pools a keeper's unwind sells a leg of through the SwapRouter: the engine menu's USDC pools. */
export function engineUsdcPools(): CuratedPool[] {
  return offerablePools().filter((p) => (p.token0 === "USDC" || p.token1 === "USDC") && !!p.poolAddress);
}

export interface RouteFactoryCheck {
  ok: boolean;
  swapRouter: Address | null;
  swapFactory: Address | null;
  mismatched: { id: string; pool: Address; factory: Address }[];
  unreadable: { id: string; reason: string }[];
}

function errMsg(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.split("\n")[0]}` : String(e);
}

/** Read the SwapRouter's factory through the router's own adapter, and each served pool's. Never throws. */
export async function checkEngineRouteFactories(
  client: PublicClient,
  router: Address,
  opts: { deadlineMs: number; pools?: CuratedPool[] }
): Promise<RouteFactoryCheck> {
  const pools = opts.pools ?? engineUsdcPools();
  const out: RouteFactoryCheck = { ok: false, swapRouter: null, swapFactory: null, mismatched: [], unreadable: [] };
  const read = <T>(label: string, work: () => Promise<T>) => withDeadline(label, opts.deadlineMs, undefined, work);
  try {
    const adapter = (await read("router.SWAP", () => client.readContract({ address: router, abi: strategyRouterAbi, functionName: "SWAP" }))) as Address;
    out.swapRouter = (await read("adapter.ROUTER", () => client.readContract({ address: adapter, abi: aerodromeSwapAdapterRouterAbi, functionName: "ROUTER" }))) as Address;
    const swapRouter = out.swapRouter;
    out.swapFactory = (await read("swapRouter.factory", () => client.readContract({ address: swapRouter, abi: factoryViewAbi, functionName: "factory" }))) as Address;
  } catch (e) {
    out.unreadable.push({ id: "SwapRouter", reason: errMsg(e) });
    out.swapFactory = null;
    return out;
  }
  const want = out.swapFactory.toLowerCase();
  await Promise.all(
    pools.map(async (p) => {
      const pool = p.poolAddress as Address;
      try {
        const f = (await read(`pool.factory(${p.id})`, () => client.readContract({ address: pool, abi: factoryViewAbi, functionName: "factory" }))) as Address;
        if (f.toLowerCase() !== want) out.mismatched.push({ id: p.id, pool, factory: f });
      } catch (e) {
        out.unreadable.push({ id: p.id, reason: errMsg(e) });
      }
    })
  );
  out.mismatched.sort((a, b) => a.id.localeCompare(b.id));
  out.unreadable.sort((a, b) => a.id.localeCompare(b.id));
  out.ok = out.mismatched.length === 0 && out.unreadable.length === 0;
  return out;
}
