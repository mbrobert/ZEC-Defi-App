/**
 * RT-20261124-1 — an FS-4 bypass (AUDIT-2026-11-22 FS-4; commit 47c2da9).
 *
 * The venue lists two LP positions, but the detail row of one of them fails to read (for example a
 * 429 on one call from a rate-limited public RPC). readPositions drops that row without saying so,
 * and lpUnreadable stays null. The page's own formula then calls the grant sizing "complete", so
 * mergeGrantLines is told it may drop live lines the new grant does not list. The WETH budget line
 * that the unread WETH/USDC position needs is deleted by the re-grant the user signs. The keeper's
 * later unwind of that position then reverts with TokenNotBudgeted(WETH).
 *
 * Passing = the attack fails: either the read reports the missing row, or the WETH line is kept.
 * No network, no env, no fs: a stub client only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS, CURATED_POOLS } from "@zyo/shared";
import { readAccount, readMarket, type ReadClient } from "../lib/reads";
import { mergeGrantLines } from "../lib/keeper";
import type { Address } from "viem";

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const ACCOUNT = "0x2222222222222222222222222222222222222222";
const FACTORY = "0x3333333333333333333333333333333333333333" as Address;
const LP_VENUE = "0x5555555555555555555555555555555555555555" as Address;
const ENGINE = "0x6666666666666666666666666666666666666666" as Address;

const CBBTC_POOL = CURATED_POOLS.find((p) => p.id === "aero-cbbtc-usdc")!;
const WETH_POOL = CURATED_POOLS.find((p) => p.token0 === "WETH" && p.token1 === "USDC" && !!p.enginePoolId)!;

/** The engine's positions(id) tuple: [owner, poolId, ?, rangeWidthBps, tickLower, tickUpper, ?, autoCompound, rebalanceDelay, ?, rebalances, ?, openedAt, ?, ?, rewards]. */
const tuple = (poolId: string) => [ACCOUNT, poolId, 0n, 200, -100, 100, 0n, false, 3600n, 0n, 0n, 0n, 1_700_000_000n, 0n, 0n, 0n];

/** A stub that answers like an honest node, except that one detail row (position 9, the WETH/USDC one) fails. */
function client(): ReadClient {
  const answer = (c: { address: string; functionName: string; args?: readonly unknown[] }): unknown => {
    switch (c.functionName) {
      case "getReserveConfigurationData":
        return [6n, 7500n, 7800n, 10500n, 1000n, true, true, false, true, false];
      case "getReserveData":
        return [0n, 0n, 0n, 0n, 0n, 10n ** 25n, 10n ** 25n, 0n, 0n, 0n, 0n, 0n];
      case "getAssetPrice":
        return 100_000_000n;
      case "accountOf":
        return ACCOUNT;
      case "balanceOf":
        return 0n;
      case "getUserAccountData":
        return [0n, 0n, 0n, 0n, 0n, 2n ** 256n - 1n];
      case "getUserReserveData":
        return [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false];
      case "positionsOf":
        return [7n, 9n];
      case "positions":
        if (c.args?.[0] === 7n) return tuple(CBBTC_POOL.enginePoolId!);
        throw new Error("HTTP 429 Too Many Requests");
      case "slot0":
        return [2n ** 96n, 0, 0, 0, 0, true];
      default:
        throw new Error(`unexpected ${c.functionName}`);
    }
  };
  return {
    async multicall({ contracts }) {
      return (contracts as { address: string; functionName: string; args?: readonly unknown[] }[]).map((c) => {
        try {
          return { status: "success" as const, result: answer(c) };
        } catch {
          return { status: "failure" as const };
        }
      });
    },
    async readContract(c) {
      return answer(c);
    },
    async getCode({ address }) {
      return address.toLowerCase() === ACCOUNT ? "0x6080" : "0x";
    },
  };
}

test("RT-20261124-1: a position whose detail row failed is reported, never silently left out of the list", async () => {
  const c = client();
  const market = await readMarket(c);
  const a = await readAccount(c, OWNER, market, { factory: FACTORY, lpVenue: LP_VENUE, engine: ENGINE });
  assert.deepEqual(a.lpPositionIds, [7n, 9n], "the venue lists both positions");
  assert.ok(
    a.lpUnreadable !== null || a.lpPositions.length === a.lpPositionIds.length + a.lpPositionIdsDirect.length,
    `position 9 vanished: ${a.lpPositions.length} detail rows for ${a.lpPositionIds.length} ids, and lpUnreadable is null`,
  );
});

test("RT-20261124-1: the re-grant signed after that read keeps the WETH budget the unread position needs", async () => {
  const c = client();
  const market = await readMarket(c);
  const a = await readAccount(c, OWNER, market, { factory: FACTORY, lpVenue: LP_VENUE, engine: ENGINE });
  // web/app/new/page.tsx:215, verbatim in substance (live mode, deployed account).
  const grantSizingComplete = !a.lpUnreadable && a.lpPositions.every((p) => !!p.pool);
  // The new open (cbBTC collateral) sizes lines for USDC, cbBTC and the pools it could read. WETH is not among them.
  const needed = [
    { token: BASE_TOKENS.USDC.address as Address, amountPerPeriod: 2_000_000_000n },
    { token: BASE_TOKENS.cbBTC.address as Address, amountPerPeriod: 5_000_000n },
  ];
  // The live grant, signed when the WETH/USDC position was opened.
  const live = [
    { token: BASE_TOKENS.USDC.address as Address, symbol: "USDC", amountPerPeriod: 1_000_000_000n, spent: 0n },
    { token: BASE_TOKENS.WETH.address as Address, symbol: "WETH", amountPerPeriod: 10n ** 18n, spent: 0n },
  ];
  // web/lib/execute.ts:206: carryUnlisted = grantSizingComplete !== true.
  const merged = mergeGrantLines(needed, live, grantSizingComplete !== true, { [BASE_TOKENS.WETH.address.toLowerCase()]: 10n ** 18n });
  assert.ok(!(merged instanceof Error), "merge refused");
  assert.ok(
    merged.some((l) => l.token.toLowerCase() === BASE_TOKENS.WETH.address.toLowerCase()),
    `the re-grant drops WETH (sizing judged complete = ${grantSizingComplete}, pools read: ${a.lpPositions.map((p) => p.pool?.id).join(",")}; WETH pool ${WETH_POOL.id} unread)`,
  );
});
