/**
 * Red team on 3250c8b (Next up 106): `AaveReader.readUntrackedCollateral` runs on EVERY account on EVERY tick and reads
 * three legs (config, user data, price) for EVERY collateral bit outside the tracked list — whether or not the pool
 * reports any collateral gap at all. A third party's DUST supply (onBehalfOf the victim) of k untracked reserves sets k
 * collateral bits for good, so each account's steady-state read cost grows by 3k calls (plus k serial
 * getReserveAddressById on first sight), at gas-only cost and fleet-wide. The commit's stated residual says this
 * needs "a gift of over 1 % of the collateral"; dust is enough, and none of those reads can change the verdict when
 * there is no gap to explain.
 *
 * Safe outcome asserted: with no collateral gap beyond the tolerance, the per-account read cost does not scale with
 * the number of dust reserves a stranger has added. Fails on today's code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, getAddress, type Hex, type PublicClient } from "viem";
import { aaveOracleAbi, aavePoolAbi, aavePoolDataProviderAbi } from "../src/abi/aave.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };

/** k extra untracked reserves (18 decimals, LT 75 %, $1), each holding `dust` wei of the victim's aToken as collateral. */
function dustedClient(chain: MockChain, k: number, dust: bigint): { client: PublicClient; ethCalls: () => number } {
  const base = chain.reserveSlots().length;
  const extra = Array.from({ length: k }, (_, j) => getAddress(`0xd05700000000000000000000000000000000${(j + 1).toString(16).padStart(4, "0")}`) as Address);
  const isExtra = (a: string) => extra.findIndex((e) => e.toLowerCase() === a.toLowerCase());
  const { pool, dataProvider, oracle } = chain.addresses;
  let n = 0;
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    if (method === "eth_call") {
      n += 1;
      const tx = (params as [{ to: Address; data: Hex }])[0];
      const to = tx.to.toLowerCase();
      if (to === pool.toLowerCase()) {
        const { functionName, args } = decodeFunctionData({ abi: aavePoolAbi, data: tx.data });
        if (functionName === "getUserConfiguration") {
          let bits = chain.userConfiguration(args[0] as Address);
          if ((args[0] as string).toLowerCase() === ACCOUNT_A.toLowerCase()) for (let j = 0; j < k; j++) bits |= 1n << BigInt(2 * (base + j) + 1);
          return encodeFunctionResult({ abi: aavePoolAbi, functionName, result: bits });
        }
        if (functionName === "getReserveAddressById" && Number(args[0]) >= base && Number(args[0]) < base + k) {
          return encodeFunctionResult({ abi: aavePoolAbi, functionName, result: extra[Number(args[0]) - base]! });
        }
      }
      if (to === dataProvider.toLowerCase()) {
        const { functionName, args } = decodeFunctionData({ abi: aavePoolDataProviderAbi, data: tx.data });
        if (functionName === "getReserveConfigurationData" && isExtra(args[0] as string) >= 0) {
          return encodeFunctionResult({ abi: aavePoolDataProviderAbi, functionName, result: [18n, 7000n, 7500n, 0n, 0n, true, true, false, true, false] });
        }
        if (functionName === "getUserReserveData" && isExtra(args[0] as string) >= 0) {
          return encodeFunctionResult({ abi: aavePoolDataProviderAbi, functionName, result: [dust, 0n, 0n, 0n, 0n, 0n, 0n, 0, true] });
        }
      }
      if (to === oracle.toLowerCase()) {
        const { functionName, args } = decodeFunctionData({ abi: aaveOracleAbi, data: tx.data });
        if (functionName === "getAssetPrice" && isExtra(args[0] as string) >= 0) {
          return encodeFunctionResult({ abi: aaveOracleAbi, functionName, result: 1_00000000n });
        }
      }
    }
    return chain.request({ method, params });
  };
  return { client: createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) as PublicClient, ethCalls: () => n };
}

async function steadyStateCalls(k: number): Promise<{ calls: number; kind: string; firstSight: number }> {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.5));
  // 1,000 wei of an 18-decimal $1 asset: 1e-15 USD, 0 base units — the pool's totals do not move.
  const { client, ethCalls } = dustedClient(chain, k, 1_000n);
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await reader.readReserveContexts();
  const c0 = ethCalls();
  await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber); // first sight: fills the slot cache
  const firstSight = ethCalls() - c0;
  const c1 = ethCalls();
  const s = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber); // a later tick
  const calls = ethCalls() - c1;
  return { calls, kind: evaluateSnapshot(s, { nowS: chain.nowS, ...PARAMS }).kind, firstSight };
}

test("a stranger's dust in 12 untracked reserves (no collateral gap) does not multiply the account's per-tick reads", async () => {
  const clean = await steadyStateCalls(0);
  const dusted = await steadyStateCalls(12);
  assert.equal(clean.kind, "OK");
  assert.equal(dusted.kind, "OK", "the verdict is unchanged: the dust explains no gap");
  assert.equal(
    dusted.calls,
    clean.calls,
    `per-tick eth_calls for one account: ${clean.calls} clean vs ${dusted.calls} with dust in 12 untracked reserves (first sight ${dusted.firstSight}) — reads that cannot change the verdict`
  );
});

test("a single dust reserve (no collateral gap) does not add reads either", async () => {
  const clean = await steadyStateCalls(0);
  const one = await steadyStateCalls(1);
  assert.equal(one.calls, clean.calls, `${clean.calls} clean vs ${one.calls} with one dust reserve`);
});
