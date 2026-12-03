/**
 * Next up 120 (RT-20261129-9): the keeper reads the Aave reserves OUTSIDE its tracked list only when the valuation could
 * use them — an account that owes, the pool counting more collateral than the tracked reserves by more than the tolerance
 * (`untrackedReadNeeded`, the very condition of every G3 branch that reads `untrackedCollateral` /
 * `untrackedUnreadable`). A stranger's dust sets collateral bits for gas only; with no gap it buys no reads.
 *
 * Pinned here: (1) with no such gap the verdict is IDENTICAL whatever those reads would have said, so skipping them can
 * change nothing; (2) with a gap they are still read; (3) the reader's tolerance follows the valuation's, per call.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, type Hex, type PublicClient } from "viem";
import { aavePoolAbi } from "../src/abi/aave.js";
import { CONFIG_DEFAULTS } from "../src/config.js";
import { evaluateSnapshot, trackedCollateralBase, untrackedReadNeeded, type AccountSnapshot } from "../src/engine/valuation.js";
import { readTickContexts, valueAccount } from "../src/services/accountValuer.js";
import { AaveReader, UNTRACKED_GAP_TOLERANCE_DEFAULT_BPS, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import type { MockChain } from "./mockChain.js";

const PARAMS = { priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100 };
const why = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/** The pool's `getUserAccountData` for ACCOUNT_A answers `extra` more collateral; `getUserConfiguration` calls are counted. */
function gappedClient(chain: MockChain, extra: () => bigint): { client: PublicClient; bitmapReads: () => number } {
  let bitmap = 0;
  const pool = chain.addresses.pool.toLowerCase();
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    if (method === "eth_call") {
      const tx = (params as [{ to: Address; data: Hex }])[0];
      if (tx.to.toLowerCase() === pool) {
        const { functionName, args } = decodeFunctionData({ abi: aavePoolAbi, data: tx.data });
        if (functionName === "getUserConfiguration") bitmap += 1;
        if (functionName === "getUserAccountData" && (args[0] as string).toLowerCase() === ACCOUNT_A.toLowerCase()) {
          const d = [...chain.accountData(ACCOUNT_A)] as bigint[];
          d[0] = d[0]! + extra();
          return encodeFunctionResult({ abi: aavePoolAbi, functionName, result: d as never });
        }
      }
    }
    return chain.request({ method, params });
  };
  return { client: createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) as PublicClient, bitmapReads: () => bitmap };
}

async function snapshotOf(debt: number): Promise<{ s: AccountSnapshot; p: typeof PARAMS & { nowS: bigint } }> {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debt);
  const reader = new AaveReader(chain.publicClient(), aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await reader.readReserveContexts();
  const s = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber, undefined, { gapToleranceBps: 0 });
  return { s, p: { ...PARAMS, nowS: chain.nowS } };
}

test("with no gap beyond the tolerance the verdict is identical whatever the untracked reads would have said (so skipping them changes nothing)", async () => {
  for (const debt of [debtForHf(1.5), debtForHf(1.08), 0]) {
    const { s, p } = await snapshotOf(debt);
    const tracked = trackedCollateralBase(s.reserves);
    assert.ok(tracked > 0n);
    const tol = PARAMS.hfToleranceBps;
    // Pool equal to tracked, below it (inside and beyond the tolerance), above it inside the tolerance.
    for (const pool of [tracked, tracked - 1n, (tracked * 9_990n) / 10_000n, (tracked * 9_000n) / 10_000n, (tracked * (10_000n + BigInt(tol) / 2n)) / 10_000n]) {
      const base: AccountSnapshot = { ...s, totalCollateralBase: pool, untrackedCollateral: [], untrackedUnreadable: undefined };
      assert.equal(untrackedReadNeeded(base, tol), false, `debt ${debt}, pool ${pool} vs tracked ${tracked}`);
      const plain = why(evaluateSnapshot(base, p));
      const named = why(evaluateSnapshot({ ...base, untrackedCollateral: [{ asset: CBBTC, liquidationThresholdBps: 7_500n, valueBase: tracked }] }, p));
      const unreadable = why(evaluateSnapshot({ ...base, untrackedUnreadable: "the read failed" }, p));
      assert.equal(named, plain, `debt ${debt}, pool ${pool}: named untracked collateral changed the verdict`);
      assert.equal(unreadable, plain, `debt ${debt}, pool ${pool}: an unreadable untracked read changed the verdict`);
    }
    // A gap beyond the tolerance is exactly where they are needed — on an account that owes. With nothing owed the gap
    // is recorded as untracked whatever they say (RT-20261129-9 triage bypass, redteam/RT-20261129-9-bypass-triage).
    const gapped: AccountSnapshot = { ...s, totalCollateralBase: (tracked * 10_500n) / 10_000n, untrackedCollateral: [], untrackedUnreadable: undefined };
    assert.equal(untrackedReadNeeded(gapped, tol), debt > 0, `debt ${debt}`);
    if (debt === 0) {
      const plain = why(evaluateSnapshot(gapped, p));
      assert.equal(why(evaluateSnapshot({ ...gapped, untrackedCollateral: [{ asset: CBBTC, liquidationThresholdBps: 7_500n, valueBase: tracked }] }, p)), plain);
      assert.equal(why(evaluateSnapshot({ ...gapped, untrackedUnreadable: "the read failed" }, p)), plain);
    }
  }
});

test("the reader reads the reserves outside the tracked list only across a gap — and still does across one", async () => {
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.5));
  let extra = 0n;
  const { client, bitmapReads } = gappedClient(chain, () => extra);
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await reader.readReserveContexts();
  const s0 = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
  assert.equal(bitmapReads(), 0, "no gap: no bitmap read");
  assert.deepEqual(s0.untrackedCollateral, []);
  assert.equal(s0.untrackedUnreadable, undefined);
  extra = trackedCollateralBase(s0.reserves) / 20n; // 5 % more collateral in the pool than the keeper tracks
  const s1 = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
  assert.equal(bitmapReads(), 1, "a gap: the untracked reserves are read");
  // The mock names no reserve outside the list, so the gap is a G3 fault — fail closed, as before Next up 120.
  const v = evaluateSnapshot(s1, { ...PARAMS, nowS: chain.nowS });
  assert.equal(v.kind, "UNKNOWN");
  if (v.kind === "UNKNOWN") assert.match(v.reasons.join("\n"), /no reserve outside the tracked list is enabled as collateral/);
});

test("the reader's tolerance follows the valuation's per call: a 0.5 % gap is read at a 10 bps tolerance, skipped at the default; the default is the config default", async () => {
  assert.equal(UNTRACKED_GAP_TOLERANCE_DEFAULT_BPS, CONFIG_DEFAULTS.hfToleranceBps);
  const chain = newMockChain();
  cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.5));
  const tracked = chain.accountData(ACCOUNT_A)[0];
  const { client, bitmapReads } = gappedClient(chain, () => tracked / 200n);
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const ctx = await readTickContexts({ reader, venues: null });
  await valueAccount({ reader, venues: null }, ACCOUNT_A, ctx, chain.blockNumber, { nowS: chain.nowS, ...PARAMS });
  assert.equal(bitmapReads(), 0, "0.5 % is inside the default 100 bps");
  await valueAccount({ reader, venues: null }, ACCOUNT_A, ctx, chain.blockNumber, { nowS: chain.nowS, ...PARAMS, hfToleranceBps: 10 });
  assert.equal(bitmapReads(), 1, "0.5 % is a gap at 10 bps, and valueAccount passes its own tolerance to the reader");
});
