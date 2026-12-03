/**
 * Triage verification of 94ee9e6 (Next up 120, RT-20261129-9): the untracked reads are now gated on a collateral gap
 * beyond hfToleranceBps, measured RELATIVE to the pool's total. An account whose TRACKED Aave collateral is zero — a
 * Morpho-only account (the cbZEC lane, D18), an LP-only or perps-only account, or a fresh one — has a "gap" of 100 % as
 * soon as a stranger supplies any untracked reserve worth one base unit (1e-8 USD) onBehalfOf it. So for that class of
 * account dust is still enough: every tick pays getUserConfiguration + 3 legs per dusted reserve, at gas-only cost,
 * whatever the configured tolerance (the maximum, 5,000 bps, does not help: 1 % or 50 % of 0 is 0).
 *
 * Safe outcome asserted (the row's own): the per-account read cost does not scale with the number of dust reserves a
 * stranger has added. Fails on 94ee9e6 / origin/main f4812c3.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, getAddress, maxUint256, type Hex, type PublicClient } from "viem";
import { aaveOracleAbi, aavePoolAbi, aavePoolDataProviderAbi } from "../src/abi/aave.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };

/** 1e10 wei of an 18-decimal $1 asset = 1 base unit (1e-8 USD). */
const DUST = 10_000_000_000n;

/** ACCOUNT_A has NO tracked Aave position; k untracked reserves each hold DUST of its aToken as collateral. */
function dustedClient(chain: MockChain, k: number): { client: PublicClient; ethCalls: () => number } {
  const base = chain.reserveSlots().length;
  const extra = Array.from({ length: k }, (_, j) => getAddress(`0xd05700000000000000000000000000000000${(j + 1).toString(16).padStart(4, "0")}`) as Address);
  const isExtra = (a: string) => extra.findIndex((e) => e.toLowerCase() === a.toLowerCase());
  const isA = (a: unknown) => (a as string).toLowerCase() === ACCOUNT_A.toLowerCase();
  const { pool, dataProvider, oracle } = chain.addresses;
  let n = 0;
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    if (method === "eth_call") {
      n += 1;
      const tx = (params as [{ to: Address; data: Hex }])[0];
      const to = tx.to.toLowerCase();
      if (to === pool.toLowerCase()) {
        const { functionName, args } = decodeFunctionData({ abi: aavePoolAbi, data: tx.data });
        if (functionName === "getUserAccountData" && isA(args[0]) && k > 0) {
          // The pool counts the dust: k base units of collateral, LT 75 %, nothing owed.
          return encodeFunctionResult({ abi: aavePoolAbi, functionName, result: [BigInt(k), 0n, 0n, 7500n, 7000n, maxUint256] });
        }
        if (functionName === "getUserConfiguration") {
          let bits = chain.userConfiguration(args[0] as Address);
          if (isA(args[0])) for (let j = 0; j < k; j++) bits |= 1n << BigInt(2 * (base + j) + 1);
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
          return encodeFunctionResult({ abi: aavePoolDataProviderAbi, functionName, result: [DUST, 0n, 0n, 0n, 0n, 0n, 0n, 0, true] });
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

async function steadyStateCalls(k: number, gapToleranceBps: number): Promise<{ calls: number; kind: string; firstSight: number }> {
  const chain = newMockChain();
  const { client, ethCalls } = dustedClient(chain, k);
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await reader.readReserveContexts();
  const c0 = ethCalls();
  await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber, undefined, { gapToleranceBps });
  const firstSight = ethCalls() - c0;
  const c1 = ethCalls();
  const s = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber, undefined, { gapToleranceBps });
  const calls = ethCalls() - c1;
  return { calls, kind: evaluateSnapshot(s, { nowS: chain.nowS, ...PARAMS, hfToleranceBps: gapToleranceBps }).kind, firstSight };
}

for (const tol of [100, 5_000]) {
  test(`no tracked Aave collateral: 12 dust reserves worth 1e-8 USD each do not multiply the per-tick reads (tolerance ${tol} bps)`, async () => {
    const clean = await steadyStateCalls(0, tol);
    const dusted = await steadyStateCalls(12, tol);
    assert.equal(clean.kind, "NO_DEBT");
    assert.equal(dusted.kind, "NO_DEBT", "the verdict is unchanged: nothing owed on Aave");
    assert.equal(
      dusted.calls,
      clean.calls,
      `per-tick eth_calls for one account: ${clean.calls} clean vs ${dusted.calls} with 1e-8 USD in each of 12 untracked reserves (first sight ${dusted.firstSight})`
    );
  });
}
