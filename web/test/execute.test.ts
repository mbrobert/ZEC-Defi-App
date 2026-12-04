import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import type { Address, Hex } from "viem";
import { AERODROME, BASE_TOKENS, CHAIN_ID, PERMIT2, directPoolId } from "@zyo/shared";
import type { ReadClient } from "../lib/reads";
import { decideUnwindWithdraw, GrantTokenUnknown, grantPoolTokenPricing, grantTokenLimits, isExecutionRevert, poolImpliedUsdPrices, quoteBand, runClaim, runGrant, runOpen, runRevokeAll, runUnwind, type RunContext, type StepEvent } from "../lib/execute";
import { ContractFunctionRevertedError, decodeFunctionData, encodeErrorResult } from "viem";
import { ENTRY_CHECK_ABI, entryGuardPlain } from "../lib/entryGuard";
import { ACCOUNT_ABI, ROUTER_ABI } from "../lib/abi/oilskin";
import { MAX_QUOTE_DIVERGENCE } from "../lib/quote";
import { buildOpenPlan, DEMO_DEPLOYMENT, keeperVenuesHash, type Deployment, type OpenPlanInput } from "../lib/plan";
import { assessGas, estimateForWrite } from "../lib/gas";
import { bandFromSqrtPrice, isInRange, isqrt, token1ShareOfValue, usdcShareOfValue } from "../lib/tickmath";
import { clearInflight, isInterrupted, loadInflight, nextPendingStep, saveInflight, type InflightFlow } from "../lib/inflight";
import { recommend } from "../lib/recommend";
import { DEMO_MARKET, demoGate, demoForecast } from "../lib/demo";
import type { WriteSpec } from "../lib/plan";

/** viem's encoder typed loosely: the error names here are runtime data. */
const encodeErr = encodeErrorResult as unknown as (p: { abi: unknown; errorName: string; args: unknown }) => `0x${string}`;

const OWNER = "0x1111111111111111111111111111111111111111" as const;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false, keeper: "0x9999999999999999999999999999999999999999" };
const SIG = ("0x" + "cd".repeat(65)) as Hex;
const HASH = ("0x" + "11".repeat(32)) as Hex;

const openInput: OpenPlanInput = {
  owner: OWNER,
  strategy: "lp",
  accountDeployed: false,
  predictedAccount: ACCOUNT,
  collateral: "cbBTC",
  collateralAmount: "0.5",
  borrowUsdc: 15926.178,
  enginePoolId: "0x0ea72f44ccaf524e3fda5e4a6682fda7a79e42dc2858ee27be311e9337aa72a8",
  poolLabel: "WETH/USDC",
  lpParams: { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
  deployment: LIVE,
  deadline: 1_800_000_000,
  bandToleranceBps: 100,
  keeperProtection: true,
};

/**
 * A fake chain. `multicall` throws so every read goes through the documented
 * per-call fallback — which is also what a chain with a missing Multicall3
 * does, so the tests exercise the path a real user could hit.
 */
function fakeCtx(
  over: Partial<{
    chainId: number;
    balance: bigint;
    estimateThrows: string;
    sqrtP: bigint;
    receipt: "success" | "reverted";
    /** Aave oracle answers, 8-dp USD. Set null to make the oracle unreadable. */
    oracle: Record<string, bigint | null>;
    poolSqrtP: bigint;
    minOut: bigint | null;
    /** FS-2: answer estimateGas per call (the unwind's withdrawAmount decides which way the chain goes). */
    estimate: (data: Hex) => Promise<bigint>;
    /** The entry guard (MASTER-PLAN D18): unset = the venue has none; a name = `checkEntry` refuses with it; "down" = unreadable. */
    entry: "clear" | "down" | string;
    /** The wallet's ERC-20 allowance to Permit2, read at sign time; undefined = the read fails. */
    allowance: bigint;
    /** Reduction 2: the account's live unwind grant (per-token per-day lines); undefined = unreadable. */
    grant: { active: boolean; expiry: number; lines: Record<string, bigint> };
    /** D26: the registry's switch over new liquidity positions; unset = open, "down" = unreadable. */
    lpEntries: { closed: boolean; reason: number } | "down";
    /** RT-20261124-28: a registry change announced for the collateral; unset = none, "down" = unreadable. */
    pending: "venue" | "removal" | "down";
    /** Next up 45: the predicted account's code at sign time ("0x" by default: new); "throw" = the read fails. */
    accountCode: `0x${string}`;
    accountCodeThrows: boolean;
    /** Review of Next up 44: the registry's previous venues for the collateral. */
    previousVenues: string[];
  }> = {},
) {
  const writes: WriteSpec[] = [];
  const signed: unknown[] = [];
  const WETH = BASE_TOKENS.WETH.address.toLowerCase();
  const USDC = BASE_TOKENS.USDC.address.toLowerCase();
  // A WETH/USDC Slipstream pool priced at ~2453.45 USDC per WETH.
  // token0 = WETH (18 dp), token1 = USDC (6 dp) → sqrtP = sqrt(price · 10^(d0−d1)) · 2^96.
  const POOL_SQRT_P = 3_924_354_119_174_829_377_585_152n;
  const read = {
    multicall: async () => {
      throw new Error("no multicall in this fake");
    },
    readContract: async (a: { address: string; functionName: string; args?: readonly unknown[] }) => {
      switch (a.functionName) {
        case "poolSqrtPriceX96":
          return over.sqrtP ?? 3_897_149_340_279_738_881_397_267n;
        case "slot0":
          return [over.poolSqrtP ?? POOL_SQRT_P, -198_407, 0, 0, 0, 0, true];
        case "tickSpacing":
          return 100;
        case "token0":
          return BASE_TOKENS.WETH.address;
        case "token1":
          return BASE_TOKENS.USDC.address;
        case "decimals":
          return String(a.args?.[0] ?? "").toLowerCase() === USDC ? 6 : 18;
        case "symbol":
          return "WETH";
        case "getAssetPrice": {
          const t = String(a.args?.[0] ?? "").toLowerCase();
          const table = over.oracle ?? { [WETH]: 245_345_000_000n, [USDC]: 100_000_000n };
          const v = table[t];
          if (v === null || v === undefined) throw new Error("oracle unreadable");
          return v;
        }
        case "grantOf": {
          if (!over.grant) throw new Error("grant unreadable");
          return [over.grant.active, 0n, 0n, 86_400, over.grant.expiry, 1_700_000_000, true];
        }
        case "grantTokens":
          if (!over.grant) throw new Error("grant unreadable");
          return Object.keys(over.grant.lines);
        case "tokenBudgetOf": {
          const t = String(a.args?.[3] ?? "");
          return [over.grant?.lines[t] ?? 0n, 0n];
        }
        case "allowance": {
          if (over.allowance === undefined) throw new Error("allowance unreadable");
          return over.allowance;
        }
        case "minOutFor": {
          if (over.minOut === null) throw new Error("adapter unreadable");
          if (over.minOut !== undefined) return over.minOut;
          const [amountIn, quotedIn, quotedOut, bps] = a.args as [bigint, bigint, bigint, number];
          return (((amountIn * quotedOut) / quotedIn) * BigInt(10_000 - bps)) / 10_000n;
        }
        // The entry guard (MASTER-PLAN D18): the registry names a venue; whether it has a guard is read from its
        // code (getCode below), so by default these opens are unguarded and `entryGuardOf` is never asked.
        case "venueOf":
          if (over.entry === "down") throw new Error("HTTP request failed: fetch failed");
          return "0x00000000000000000000000000000000000a4e01";
        case "previousVenues":
          return over.previousVenues ?? (over.pending === "removal" ? ["0x00000000000000000000000000000000000c4e03"] : []);
        case "pendingVenue":
          if (over.pending === "down") throw new Error("HTTP request failed: fetch failed");
          if (over.pending === "venue") return { venue: "0x00000000000000000000000000000000000b4e02", priceFeed: "0x0000000000000000000000000000000000000000", eta: 1_800_000_000 };
          return { venue: "0x0000000000000000000000000000000000000000", priceFeed: "0x0000000000000000000000000000000000000000", eta: 0 };
        case "pendingPreviousVenueRemoval":
          if (over.pending === "removal") return { venue: "0x00000000000000000000000000000000000c4e03", eta: 1_800_000_000 };
          return { venue: "0x0000000000000000000000000000000000000000", eta: 0 };
        case "entryGuardOf":
          return "0x000000000000000000000000000000000000c0de";
        case "lpEntriesClosed":
          if (over.lpEntries === "down") throw new Error("HTTP request failed: fetch failed");
          return over.lpEntries?.closed ?? false;
        case "lpEntriesReason":
          if (over.lpEntries === "down") throw new Error("HTTP request failed: fetch failed");
          return over.lpEntries?.reason ?? 0;
        case "checkEntry": {
          if (over.entry === "clear") return [];
          const data = encodeErr({ abi: ENTRY_CHECK_ABI as never, errorName: over.entry as string, args: [1n, 2n, 3n] as never });
          throw new ContractFunctionRevertedError({ abi: ENTRY_CHECK_ABI as never, data, functionName: "checkEntry" });
        }
        default:
          throw new Error(`unexpected read ${a.functionName}`);
      }
    },
    // A venue with the entry guard carries `entryGuardOf`'s selector in its code; the default venue does not.
    // Next up 45: the predicted account has no code while the input says it is new (runOpen reads it at sign time).
    getCode: async (a: { address: string }) => {
      if (a.address.toLowerCase() === ACCOUNT.toLowerCase() && over.accountCodeThrows) throw new Error("HTTP request failed. Status: 429 Too Many Requests");
      return a.address.toLowerCase() === ACCOUNT.toLowerCase() ? (over.accountCode ?? ("0x" as const)) : over.entry === undefined ? ("0x6080" as const) : ("0x60806040526352e1953414" as const);
    },
  };
  const ctx: RunContext = {
    wallet: {
      chainId: over.chainId ?? CHAIN_ID,
      writeContract: async (spec) => {
        writes.push(spec);
        return HASH;
      },
      signTypedData: async (td) => {
        signed.push(td);
        return SIG;
      },
      waitForReceipt: async () => ({ status: over.receipt ?? "success" }),
    },
    read: read as never,
    gas: {
      estimateGas: async (a: { data: Hex }) => {
        if (over.estimate) return over.estimate(a.data);
        if (over.estimateThrows) throw new Error(over.estimateThrows);
        return 500_000n;
      },
      getGasPrice: async () => 10_000_000n, // 0.01 gwei
      getBalance: async () => over.balance ?? 10n ** 16n, // 0.01 ETH
    },
    owner: OWNER,
    ethPriceUsd: 2453.45,
    nowSeconds: () => 1_700_000_000,
  };
  return { ctx, writes, signed };
}

const collect = () => {
  const events: StepEvent[] = [];
  return { events, emit: (e: StepEvent) => events.push(e) };
};

test("runOpen: approve → sign permit (spender = account) → band quoted → createAccountAndExec → grant; every tx gas-checked first", async () => {
  const { ctx, writes, signed } = fakeCtx();
  const { events, emit } = collect();
  const calls = buildOpenPlan(openInput);
  const res = await runOpen(ctx, openInput, calls, emit, grantTokenLimits(15926.178, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79630.89 }, []));
  assert.deepEqual(res, { account: ACCOUNT });
  assert.equal(writes.length, 3, "approve, open, grant");
  assert.equal(writes[0].functionName, "approve");
  assert.equal(writes[1].functionName, "createAccountAndExec");
  assert.equal(writes[2].functionName, "grant");
  assert.equal(signed.length, 1);
  assert.equal((signed[0] as { message: { spender: string } }).message.spender, ACCOUNT);
  // gas assessed before each transaction, and "signing" only after the gas check passed
  const kinds = events.map((e) => e.type);
  assert.deepEqual(kinds, ["gas", "signing", "submitted", "done", "signing", "done", "gas", "signing", "submitted", "done", "gas", "signing", "submitted", "done"]);
  assert.ok(events.filter((e) => e.type === "gas").every((e) => e.type === "gas" && e.gas.ok));
});

test("runOpen: wrong network is blocked before any wallet prompt", async () => {
  const { ctx, writes } = fakeCtx({ chainId: 1 });
  const { events, emit } = collect();
  const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), emit);
  assert.equal(res, null);
  assert.equal(writes.length, 0);
  assert.equal(events[0].type, "blocked");
  assert.match((events[0] as { reason: string }).reason, /switch it to Base/);
});

test("runOpen (D26): new liquidity positions closed by the registry owner stops an LP open before any wallet prompt, with the fixed sentence for the owner's reason code", async () => {
  const { ctx, writes, signed } = fakeCtx({ lpEntries: { closed: true, reason: 1 } });
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, openInput, buildOpenPlan(openInput), emit), null);
  assert.equal(writes.length, 0);
  assert.equal(signed.length, 0);
  const reason = (events[0] as { type: string; reason: string }).reason;
  assert.equal((events[0] as { type: string }).type, "blocked");
  assert.match(reason, /closed by the registry owner: the pools' rewards stopped paying\. Holding, spot, closing and every exit are unaffected\. Nothing was signed\./);
});

test("RT-20261124-28: an open re-reads the registry's announced changes before any prompt; one announced, or an unreadable registry, signs nothing", async () => {
  for (const [pending, why] of [["venue", /change of this collateral's lending contract is announced for 2027-01-15/], ["removal", /removal of one of this collateral's previous lending contracts is announced/], ["down", /could not be read just now/]] as const) {
    const f = fakeCtx({ pending });
    const { events, emit } = collect();
    assert.equal(await runOpen(f.ctx, openInput, buildOpenPlan(openInput), emit), null, pending);
    assert.equal(f.writes.length + f.signed.length, 0, `${pending}: no wallet prompt`);
    assert.match((events[0] as { reason: string }).reason, why);
    assert.match((events[0] as { reason: string }).reason, /Nothing was signed/);
  }
});

test("runOpen (D26): an unreadable switch fails closed for an LP open; a hold open never reads it", async () => {
  const down = fakeCtx({ lpEntries: "down" });
  const { events, emit } = collect();
  assert.equal(await runOpen(down.ctx, openInput, buildOpenPlan(openInput), emit), null);
  assert.equal(down.writes.length + down.signed.length, 0);
  assert.match((events[0] as { reason: string }).reason, /New liquidity positions are closed by the registry owner; holding, spot/);
  // A hold open is not an LP entry: the switch, even closed, is not asked.
  const holdInput: OpenPlanInput = { ...openInput, strategy: "hold" };
  const closed = fakeCtx({ lpEntries: { closed: true, reason: 0 } });
  const res = await runOpen(closed.ctx, holdInput, buildOpenPlan(holdInput), collect().emit, grantTokenLimits(15926.178, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79630.89 }, []));
  assert.ok(res, "the hold open goes ahead");
  assert.ok(closed.writes.length > 0);
});

test("runOpen: the venue's entry guard refusing stops the open before any wallet prompt, with its sentence (D18)", async () => {
  const { ctx, writes, signed } = fakeCtx({ entry: "PegBreak" });
  const { events, emit } = collect();
  const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), emit);
  assert.equal(res, null);
  assert.equal(writes.length, 0, "no approve, no open");
  assert.equal(signed.length, 0, "no Permit2 signature");
  assert.equal(events[0].type, "blocked");
  assert.equal((events[0] as { reason: string }).reason, entryGuardPlain("PegBreak", "cbBTC"));
});

test("runOpen: an entry guard that cannot be read fails closed before any prompt", async () => {
  const { ctx, writes, signed } = fakeCtx({ entry: "down" });
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, openInput, buildOpenPlan(openInput), emit), null);
  assert.equal(writes.length + signed.length, 0);
  assert.match((events[0] as { reason: string }).reason, /could not .*Nothing was signed/);
});

test("runOpen: a guarded venue whose check passes goes ahead exactly as an unguarded one", async () => {
  const { ctx, writes } = fakeCtx({ entry: "clear" });
  const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), collect().emit, grantTokenLimits(15926.178, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79630.89 }, []));
  assert.deepEqual(res, { account: ACCOUNT });
  assert.deepEqual(writes.map((w) => w.functionName), ["approve", "createAccountAndExec", "grant"]);
});

test("runOpen: not enough ETH for the fee is blocked with a plain sentence, wallet never asked", async () => {
  const { ctx, writes } = fakeCtx({ balance: 1_000n });
  const { events, emit } = collect();
  const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), emit);
  assert.equal(res, null);
  assert.equal(writes.length, 0);
  const blocked = events.find((e) => e.type === "blocked") as { reason: string };
  assert.match(blocked.reason, /add at least/);
});

test("runOpen: a transaction the network says would revert is blocked before the wallet, with the reason", async () => {
  const { ctx, writes } = fakeCtx({ estimateThrows: "execution reverted: EntryHfTooLow(1200000000000000000, 1250000000000000000)" });
  const { events, emit } = collect();
  await runOpen(ctx, openInput, buildOpenPlan(openInput), emit);
  assert.equal(writes.length, 0);
  assert.match((events.find((e) => e.type === "blocked") as { reason: string }).reason, /EntryHfTooLow/);
});

test("runOpen: a reverted receipt is reported as failed; approve skipped when allowance suffices; band quote failure blocks the open", async () => {
  const { ctx } = fakeCtx({ receipt: "reverted" });
  const { events, emit } = collect();
  await runOpen(ctx, openInput, buildOpenPlan(openInput), emit);
  assert.ok(events.some((e) => e.type === "failed"));

  const c2 = fakeCtx({ allowance: 10n ** 18n });
  const input2 = { ...openInput, permit2Allowance: 10n ** 18n };
  await runOpen(c2.ctx, input2, buildOpenPlan(input2), collect().emit);
  assert.equal(c2.writes[0].functionName, "createAccountAndExec");

  const c3 = fakeCtx({ sqrtP: 0n });
  const ev3 = collect();
  await runOpen(c3.ctx, openInput, buildOpenPlan(openInput), ev3.emit);
  assert.ok(ev3.events.some((e) => e.type === "blocked" && /pool price unreadable/.test(e.reason)));
  assert.equal(c3.writes.length, 1, "only the approve went out");
});

test("runOpen (hold): no band read — the router's openBorrowOnly enforces the entry floor instead", async () => {
  const { ctx, writes } = fakeCtx();
  const input: OpenPlanInput = { ...openInput, strategy: "hold", enginePoolId: undefined, accountDeployed: true, keeperProtection: false };
  const res = await runOpen(ctx, input, buildOpenPlan(input), collect().emit);
  assert.ok(res);
  assert.equal(writes[1].functionName, "execWithCallback");
});

const POS = { enginePoolId: openInput.enginePoolId!, poolAddress: "0xb2cc224c1c9fee385f8ad6a55b4d94e92359dc59" as Address };
const UNWIND_IN = { account: ACCOUNT, positionIds: [7n], collateral: "cbBTC" as const, deployment: LIVE, deadline: 1_800_000_000, bandToleranceBps: 100 };

test("runUnwind: fetches a REAL quote, reads the enforced floor from the adapter, then signs execWithCallback", async () => {
  const { ctx, writes } = fakeCtx();
  const ev = collect();
  const hash = await runUnwind(ctx, UNWIND_IN, POS, ev.emit);
  assert.equal(hash, HASH);
  assert.equal(writes[0].functionName, "execWithCallback");
  const q = (ev.events.find((e) => e.type === "quoted") as { quote: { quotedIn: bigint; quotedOut: bigint; maxSlippageBps: number; minOutForQuotedIn: bigint; tickSpacing: number } }).quote;
  assert.equal(q.quotedIn, 10n ** 18n, "one whole WETH");
  // ~2453.45 USDC per WETH from the pool's own sqrtPrice, 6 dp.
  assert.ok(q.quotedOut > 2_400_000_000n && q.quotedOut < 2_500_000_000n, String(q.quotedOut));
  assert.equal(q.maxSlippageBps, 100);
  assert.equal(q.tickSpacing, 100);
  // The floor is the adapter's own arithmetic, not ours.
  assert.equal(q.minOutForQuotedIn, (q.quotedOut * 9_900n) / 10_000n);
  assert.ok(q.minOutForQuotedIn > 0n);
});

test("runUnwind refuses — it never degrades to a 1-base-unit minimum — when the pool price is unreadable", async () => {
  const { ctx, writes } = fakeCtx({ poolSqrtP: 0n });
  const ev = collect();
  assert.equal(await runUnwind(ctx, UNWIND_IN, POS, ev.emit), null);
  assert.equal(writes.length, 0);
  assert.match((ev.events[0] as { reason: string }).reason, /no honest minimum/);
});

test("runUnwind refuses when the pool is far from the Chainlink price Aave uses (a manipulated pool is not a quote)", async () => {
  const WETH = BASE_TOKENS.WETH.address.toLowerCase();
  const USDC = BASE_TOKENS.USDC.address.toLowerCase();
  // Oracle says WETH is worth 20% more than the pool does.
  const { ctx, writes } = fakeCtx({ oracle: { [WETH]: 294_414_000_000n, [USDC]: 100_000_000n } });
  const ev = collect();
  assert.equal(await runUnwind(ctx, UNWIND_IN, POS, ev.emit), null);
  assert.equal(writes.length, 0);
  const reason = (ev.events[0] as { reason: string }).reason;
  assert.match(reason, /Chainlink/);
  assert.match(reason, /nothing was signed/i);
  assert.ok(MAX_QUOTE_DIVERGENCE > 0 && MAX_QUOTE_DIVERGENCE < 0.1);
});

test("runUnwind refuses when the swap adapter will not confirm the floor it will enforce", async () => {
  const { ctx, writes } = fakeCtx({ minOut: null });
  const ev = collect();
  assert.equal(await runUnwind(ctx, UNWIND_IN, POS, ev.emit), null);
  assert.equal(writes.length, 0);
  assert.match((ev.events[0] as { reason: string }).reason, /would not confirm the minimum/);
});

test("runUnwind still quotes when the oracle is unreadable — the pool price is the quote, the oracle only cross-checks", async () => {
  const { ctx, writes } = fakeCtx({ oracle: {} });
  const ev = collect();
  assert.equal(await runUnwind(ctx, UNWIND_IN, POS, ev.emit), HASH);
  assert.equal(writes.length, 1);
  const q = (ev.events.find((e) => e.type === "quoted") as { quote: { crossCheckDelta: number | null } }).quote;
  assert.equal(q.crossCheckDelta, null);
});

test("runClaim goes through the account as execBatch, with a band quoted from the pool", async () => {
  const { ctx, writes } = fakeCtx();
  const input = { account: ACCOUNT, positionIds: [7n], sweepTokens: [{ symbol: "AERO", address: BASE_TOKENS.AERO.address }], deployment: LIVE, deadline: 1_800_000_000, bandToleranceBps: 100 };
  const hash = await runClaim(ctx, input, openInput.enginePoolId!, collect().emit);
  assert.equal(hash, HASH);
  assert.equal(writes[0].functionName, "execBatch");
  assert.equal(writes[0].address, ACCOUNT);
  // A claim without a pool cannot be band-bounded, and the engine may compound
  // (and therefore swap) inside it — so it is refused, not sent unbounded.
  const ev = collect();
  assert.equal(await runClaim(ctx, input, null, ev.emit), null);
  assert.match((ev.events[0] as { reason: string }).reason, /price limit/);
});

test("the keeper grant can be renewed and every permission revoked, each as its own guarded write", async () => {
  const { ctx, writes } = fakeCtx();
  const limits = grantTokenLimits(1_000, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 80_000 }, []);
  assert.equal(await runGrant(ctx, { account: ACCOUNT, deployment: LIVE, tokenLimits: limits }, collect().emit), HASH);
  assert.equal(writes[0].functionName, "grant");
  assert.equal(await runRevokeAll(ctx, ACCOUNT, collect().emit), HASH);
  assert.equal(writes[1].functionName, "revokeAll");
  assert.equal(writes[1].address, ACCOUNT);
});

test("grantTokenLimits lists USDC, the collateral, AERO and every pool token exactly once", () => {
  const l = grantTokenLimits(10_000, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 80_000 }, [
    { address: BASE_TOKENS.WETH.address, symbol: "WETH", decimals: 18, priceUsd: 2_000 },
    { address: BASE_TOKENS.USDC.address, symbol: "USDC", decimals: 6, priceUsd: 1 },
  ]);
  assert.deepEqual(
    l.map((x) => x.token),
    [BASE_TOKENS.USDC.address, BASE_TOKENS.cbBTC.address, BASE_TOKENS.AERO.address, BASE_TOKENS.WETH.address],
  );
  assert.equal(l[0].amountPerPeriod, 20_000_000_000n); // 2 × 10,000 USDC
  assert.equal(l[1].amountPerPeriod, 25_000_000n); // 2 × 10,000 / 80,000 BTC = 0.25 cbBTC
  assert.equal(l[3].amountPerPeriod, 10n * 10n ** 18n); // 2 × 10,000 / 2,000 = 10 WETH, in wei
});

/**
 * Audit wave 2, G-HIGH-1. The pool-token line used to be the COLLATERAL's number reused for a
 * different token: a cbBTC user in the WETH/USDC pool signed a WETH budget of ~7.5e-11 WETH, the
 * keeper's swap approve failed TokenBudgetExceeded on every rung, and the panel said "active".
 */
test("G-HIGH-1: a pool token is sized in ITS OWN decimals and price, never the collateral's", () => {
  // cbBTC $79,593.77, debt 30,000 USDC, LP in WETH/USDC at $2,453.45 (VERIFIED-BASE-FACTS 2026-09-05).
  const l = grantTokenLimits(30_000, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79_593.77 }, [
    { address: BASE_TOKENS.WETH.address, symbol: "WETH", decimals: 18, priceUsd: 2_453.45 },
    { address: BASE_TOKENS.USDC.address, symbol: "USDC", decimals: 6, priceUsd: 1 },
  ]);
  const weth = l.find((x) => x.token.toLowerCase() === BASE_TOKENS.WETH.address.toLowerCase())!;
  const cbbtc = l.find((x) => x.token.toLowerCase() === BASE_TOKENS.cbBTC.address.toLowerCase())!;
  // 2 × 30,000 / 2,453.45 = 24.455… WETH → in wei, not in cbBTC base units.
  assert.equal(weth.amountPerPeriod, BigInt(Math.ceil((60_000 / 2_453.45) * 1e18)));
  assert.ok(weth.amountPerPeriod > 24n * 10n ** 18n && weth.amountPerPeriod < 25n * 10n ** 18n, `WETH line is ${weth.amountPerPeriod} wei`);
  assert.notEqual(weth.amountPerPeriod, cbbtc.amountPerPeriod, "the WETH line is not the cbBTC line reused");
  // A 6.11 WETH leg (half of a $30k LP) fits comfortably inside the line the keeper will need.
  assert.ok(weth.amountPerPeriod > 611n * 10n ** 16n);
});

test("G-HIGH-1: a pool token this app does not know, or has no USD price for, is refused — never a wrong line", () => {
  const coll = { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79_593.77 };
  assert.throws(() => grantPoolTokenPricing(["USDT", "USDC"], DEMO_MARKET), /USDT.*not a token this app knows/);
  assert.throws(() => grantTokenLimits(30_000, coll, [{ address: BASE_TOKENS.cbZEC.address, symbol: "cbZEC", decimals: 8, priceUsd: NaN }]), /no USD price for cbZEC/);
  // …and the collateral itself: a NaN price used to become a 1-base-unit line that read as "listed".
  assert.throws(() => grantTokenLimits(30_000, { ...coll, priceUsd: NaN }, []), /no USD price for cbBTC/);
  // The two offerable pools resolve from the market read: USDC at $1, cbBTC and WETH from their reserves.
  const priced = grantPoolTokenPricing(["WETH", "USDC"], DEMO_MARKET);
  assert.deepEqual(
    priced.map((p) => [p.symbol, p.decimals, p.priceUsd]),
    [
      ["WETH", 18, DEMO_MARKET.reserves.WETH!.priceUsd],
      ["USDC", 6, 1],
    ],
  );
  // With no debt there is nothing to size against: one base unit per line, never zero (the chain refuses zero).
  const idle = grantTokenLimits(0, coll, []);
  assert.ok(idle.every((x) => x.amountPerPeriod > 0n));
});

test("gas: assessGas headroom, plain sentences, estimateForWrite surfaces reverts", async () => {
  const ok = assessGas(500_000n, 10_000_000n, 10n ** 16n, 2453.45);
  assert.equal(ok.ok, true);
  assert.equal(ok.costWei, (500_000n * 10_000_000n * 15_000n) / 10_000n);
  assert.match(ok.plain, /enough/);
  const short = assessGas(500_000n, 10_000_000n, 1_000n, null);
  assert.equal(short.ok, false);
  assert.match(short.plain, /add at least/);
  assert.equal(short.costUsd, null);
  const r = await estimateForWrite({ estimateGas: async () => { throw new Error("execution reverted: AssetDisabled(cbZEC)\nmore"); }, getGasPrice: async () => 1n, getBalance: async () => 1n }, OWNER, { address: PERMIT2, data: "0x" }, null);
  assert.ok("revert" in r && /AssetDisabled/.test(r.revert));
});

test("tickmath: isqrt exact; band brackets the price by the tolerance; value split by ticks", () => {
  assert.equal(isqrt(0n), 0n);
  assert.equal(isqrt(15n), 3n);
  assert.equal(isqrt(16n), 4n);
  assert.equal(isqrt(10n ** 36n), 10n ** 18n);
  const sqrtP = 3_897_149_340_279_738_881_397_267n;
  const b = bandFromSqrtPrice(sqrtP, 100);
  // price ratio = (sqrt)^2 → min ≈ 0.99 × P, max ≈ 1.01 × P
  const ratio = (x: bigint) => Number((x * x * 10_000n) / (sqrtP * sqrtP)) / 10_000;
  assert.ok(Math.abs(ratio(b.minSqrtPriceX96) - 0.99) < 0.001);
  assert.ok(Math.abs(ratio(b.maxSqrtPriceX96) - 1.01) < 0.001);
  assert.ok(b.minSqrtPriceX96 < sqrtP && sqrtP < b.maxSqrtPriceX96);
  assert.throws(() => bandFromSqrtPrice(0n, 100), RangeError);
  assert.throws(() => bandFromSqrtPrice(sqrtP, 0), RangeError);
  assert.equal(isInRange(5, 0, 10), true);
  assert.equal(isInRange(10, 0, 10), false);
  assert.equal(token1ShareOfValue(-1000, 0, 100), 0);
  assert.equal(token1ShareOfValue(100, 0, 100), 1);
  const mid = token1ShareOfValue(50, 0, 100);
  assert.ok(mid > 0.45 && mid < 0.55, `mid ${mid}`);
});

test("inflight: save / load / interrupted / next pending (with a fake localStorage)", () => {
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } };
  const flow: InflightFlow = {
    id: "open-1",
    kind: "open",
    wallet: OWNER,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
    summary: "0.5 cbBTC",
    steps: [
      { step: 1, kind: "approve", title: "Approve", state: "done", txHash: HASH },
      { step: 2, kind: "permit-signature", title: "Sign", state: "signing" },
      { step: 3, kind: "open", title: "Open", state: "todo" },
    ],
  };
  assert.equal(loadInflight(), null);
  saveInflight(flow);
  const back = loadInflight()!;
  assert.equal(back.id, "open-1");
  assert.equal(isInterrupted(back), true);
  assert.equal(nextPendingStep(back)?.step, 2);
  saveInflight({ ...flow, steps: flow.steps.map((s) => ({ ...s, state: "done" })), completedAt: "x" });
  assert.equal(isInterrupted(loadInflight()), false);
  clearInflight();
  assert.equal(loadInflight(), null);
  delete (globalThis as { window?: unknown }).window;
});

test("recommend: with the model's forecast nothing beats the borrow → the least bad cell, named as a loss; a positive cell → the best user net; nothing priced → hold", () => {
  const f = demoForecast();
  const r = recommend(f, "cbBTC", 4000);
  assert.equal(r.kind, "lp");
  if (r.kind === "lp") {
    assert.equal(r.cell.poolId, "aero-cbbtc-usdc");
    assert.equal(r.positive, false);
    assert.match(r.why, new RegExp(`${DEMO_MARKET.usdcBorrowAprPct.toFixed(2)}% borrow rate`), "the sentence names the snapshot's borrow at two decimals");
    assert.match(r.why, /still a loss/);
  }
  const best = f.cells.find((c) => c.poolId === "aero-cbbtc-usdc" && c.setting === "sheltered" && c.collateral === "cbBTC")!;
  const other = f.cells.find((c) => c.poolId === "aero-usdc-weth-5" && c.setting === "sheltered" && c.collateral === "cbBTC")!;
  // lpNet 12 at 40 % LTV against the snapshot's recorded borrow and cbBTC supply: supply + 0.4 × (12 − borrow)
  const view = { ...f, cells: f.cells.map((c) => (c === best ? { ...c, lpNetPct: 12, mcLpNetPct: 11 } : c === other ? { ...c, lpPriced: true, lpNetPct: 8, mcLpNetPct: 7 } : c)) };
  const r2 = recommend(view, "cbBTC", 4000);
  assert.equal(r2.kind, "lp");
  if (r2.kind === "lp") {
    assert.equal(r2.cell.poolId, "aero-cbbtc-usdc");
    assert.equal(r2.positive, true);
    assert.ok(Math.abs(r2.userNetPct - (DEMO_MARKET.reserves.cbBTC!.supplyAprPct + 0.4 * (12 - DEMO_MARKET.usdcBorrowAprPct))) < 1e-9);
    assert.match(r2.why, /highest forecast net return/);
  }
  const none = { ...f, cells: f.cells.map((c) => ({ ...c, lpPriced: false, lpNetPct: null, lpUnpricedReason: "emissions_unavailable" })) };
  const r3 = recommend(none, "cbBTC", 4000);
  assert.equal(r3.kind, "hold");
  if (r3.kind === "hold") assert.match(r3.why, /could not price any pool/);
});

/**
 * Audit wave 3, W3-MED-1. cbZEC has no Aave reserve, so `grantPoolTokenPricing` priced it NaN and
 * `grantTokenLimits` threw: a cbZEC/USDC position could never get a keeper grant — at open ("grant it
 * later") and later from the dashboard alike — while the keeper's unwind for that pool needs a cbZEC
 * budget (the pool-direct callback pays the pool by `transfer`; `SlipstreamLpVenue.t.sol`
 * `test_keeperUnwindOnTheDirectPoolIsBudgeted`). The pool's own USDC price now sizes that line.
 */
test("W3-MED-1: a pool token Aave does not list is refused without a pool price (the pre-fix product outcome), and sized from the pool's own price with one", () => {
  const cbbtc = { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79_593.77 };
  // Before the fix this is the only path: cbZEC → NaN → the grant cannot be built.
  const noPrice = grantPoolTokenPricing(["USDC", "cbZEC"], DEMO_MARKET);
  assert.ok(Number.isNaN(noPrice.find((t) => t.symbol === "cbZEC")!.priceUsd));
  assert.throws(() => grantTokenLimits(30_000, cbbtc, noPrice), /no USD price for cbZEC/);
  // With the pool-implied price (1,075.5 USDC per cbZEC on 2026-09-10) the line is sized in cbZEC's 8 decimals.
  // RT-20261128-18 (review of d2ed604): a cbZEC pool price is used only under a ZEC/USD floor, so ZEC/USD is read here.
  const priced = grantPoolTokenPricing(["USDC", "cbZEC"], { ...DEMO_MARKET, zecUsd: 1_075.5, zecUsdAgreed: 1_075.5 }, { cbZEC: 1_075.5 });
  const l = grantTokenLimits(30_000, cbbtc, priced);
  const zec = l.find((x) => x.token.toLowerCase() === BASE_TOKENS.cbZEC.address.toLowerCase())!;
  assert.ok(zec, "a cbZEC line exists");
  assert.equal(zec.amountPerPeriod, BigInt(Math.ceil(((30_000 * 2) / 1_075.5) * 1e8)));
  // An Aave price, when there is one, still wins over the pool's.
  const both = grantPoolTokenPricing(["cbBTC"], DEMO_MARKET, { cbBTC: 1 });
  assert.ok(Math.abs(both[0].priceUsd - DEMO_MARKET.reserves.cbBTC!.priceUsd) < 1e-6);
});

test("W3-MED-1: poolImpliedUsdPrices reads the pool's slot0 and token order; an unreadable pool contributes nothing", async () => {
  const POOL = "0x0fc47c17af86078d809358db1b4db2debc988566" as const;
  // sqrtPriceX96 at tick −23,756 (2026-09-10 read): ≈ 1,075.5 USDC per cbZEC with USDC as token0.
  const sqrtP = 24_158_478_068_572_882_064_475_621_010n;
  const read = {
    async multicall({ contracts }: { contracts: readonly { address: string; functionName: string }[] }) {
      return contracts.map((c) => {
        if (c.address.toLowerCase() !== POOL) return { status: "failure" as const };
        if (c.functionName === "slot0") return { status: "success" as const, result: [sqrtP, -23_756, 0, 1, 1, true] };
        if (c.functionName === "token0") return { status: "success" as const, result: BASE_TOKENS.USDC.address };
        return { status: "failure" as const };
      });
    },
    async readContract() {
      throw new Error("unused");
    },
    async getCode() {
      return "0x";
    },
  };
  const prices = await poolImpliedUsdPrices(read as never, [
    { poolAddress: POOL, token0: "USDC", token1: "cbZEC" },
    { poolAddress: "0x1111111111111111111111111111111111111111", token0: "WETH", token1: "USDC" },
  ]);
  assert.ok(prices.cbZEC !== undefined && Math.abs(prices.cbZEC - 1_075.5) < 1, `pool-implied cbZEC price ${prices.cbZEC}`);
  assert.equal(prices.WETH, undefined, "an unreadable pool contributes nothing — the grant refuses that token by name");
});


// ---- FS-2 (2026-11-23): the Close's withdrawal is decided by the chain, not by the page ----

const MAX = 2n ** 256n - 1n;
/** The withdrawAmount inside an encoded execWithCallback(router, unwind(...)). */
function withdrawOf(data: Hex): bigint {
  const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data });
  const u = decodeFunctionData({ abi: ROUTER_ABI, data: outer.args[2] as Hex });
  return (u.args[0] as { withdrawAmount: bigint }).withdrawAmount;
}
const reverted = (name: string) => Object.assign(new Error(`Execution reverted with reason: ${name}()`), { name: "EstimateGasExecutionError", cause: { name: "ExecutionRevertedError", message: `execution reverted: ${name}` } });
const QUOTED_IN = { ...UNWIND_IN, quote: { quotedIn: 10n ** 18n, quotedOut: 2_453_450_000n, maxSlippageBps: 100, routeData: ("0x" + "0".repeat(62) + "64") as Hex, minOutForQuotedIn: 2_428_915_500n, tickSpacing: 100, tokenSymbol: "WETH", source: "pool" as const, crossCheckDelta: 0.001, quotedAt: 1_700_000_000 } } as never;
const A_BAND = { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n ** 150n };

test("FS-2 decide: max passes → the Close returns the collateral (max)", async () => {
  const seen: bigint[] = [];
  const { ctx } = fakeCtx({ estimate: async (d) => (seen.push(withdrawOf(d)), 500_000n) });
  assert.deepEqual(await decideUnwindWithdraw(ctx, QUOTED_IN, A_BAND), { withdraw: true });
  assert.deepEqual(seen, [MAX], "max is tried first and 0 is never needed");
});

test("FS-2 decide: the chain REVERTS max (ExitHfTooLow — another position still owes) and accepts 0 → 0, with the reason", async () => {
  const { ctx } = fakeCtx({ estimate: async (d) => { if (withdrawOf(d) === MAX) throw reverted("ExitHfTooLow"); return 500_000n; } });
  const r = await decideUnwindWithdraw(ctx, QUOTED_IN, A_BAND);
  assert.equal(r.withdraw, false);
  assert.ok(!r.withdraw && /ExitHfTooLow/.test(r.reason), JSON.stringify(r));
});

test("FS-2 decide: a TRANSPORT failure on max is never read as a refusal — max stays (0 here would strand the collateral)", async () => {
  const seen: bigint[] = [];
  const { ctx } = fakeCtx({ estimate: async (d) => { seen.push(withdrawOf(d)); if (withdrawOf(d) === MAX) throw Object.assign(new Error("HTTP request failed. Status: 429"), { name: "HttpRequestError" }); return 500_000n; } });
  assert.deepEqual(await decideUnwindWithdraw(ctx, QUOTED_IN, A_BAND), { withdraw: true });
  assert.deepEqual(seen, [MAX]);
});

test("FS-2 decide: max and 0 both revert → max stays, so guardedWrite reports the real refusal", async () => {
  const { ctx } = fakeCtx({ estimate: async () => { throw reverted("SwapBelowFloor"); } });
  assert.deepEqual(await decideUnwindWithdraw(ctx, QUOTED_IN, A_BAND), { withdraw: true });
});

test("FS-2 decide: a disputed venue price keeps the collateral (residual (b)) without asking the chain to move it", async () => {
  const seen: bigint[] = [];
  const { ctx } = fakeCtx({ estimate: async (d) => (seen.push(withdrawOf(d)), 500_000n) });
  const r = await decideUnwindWithdraw(ctx, { ...(QUOTED_IN as object), withdrawRefusedReason: "venue 0xdddd reports HF 2.50 but prices imply 1.72" } as never, A_BAND);
  assert.ok(!r.withdraw && /disputed/.test(r.reason) && /1\.72/.test(r.reason), JSON.stringify(r));
  assert.deepEqual(seen, [], "no max simulation for a refused withdrawal");
});

test("isExecutionRevert: viem's revert shapes yes, transport shapes no", () => {
  assert.equal(isExecutionRevert(reverted("NothingToWithdraw")), true);
  assert.equal(isExecutionRevert({ code: 3, message: "execution reverted" }), true);
  assert.equal(isExecutionRevert(new Error("The request took too long to respond.")), false);
  assert.equal(isExecutionRevert(Object.assign(new Error("HTTP request failed."), { name: "HttpRequestError" })), false);
});

test("FS-2 runUnwind: the plan said 'returns your collateral' but the chain now refuses it → nothing signed, the page is told", async () => {
  const { ctx, writes } = fakeCtx({ estimate: async (d) => { if (withdrawOf(d) === MAX) throw reverted("ExitHfTooLow"); return 500_000n; } });
  const ev = collect();
  const decisions: unknown[] = [];
  assert.equal(await runUnwind(ctx, { ...UNWIND_IN, withdrawCollateral: true }, POS, ev.emit, (d) => decisions.push(d)), null);
  assert.equal(writes.length, 0);
  assert.equal(decisions.length, 1);
  assert.ok(ev.events.some((e) => e.type === "blocked" && /not what the plan you read said/.test(e.reason)), ev.events.map((e) => e.type).join(","));
});

test("FS-2 runUnwind: the plan said 'keeps your collateral' and the chain agrees → signs withdrawAmount 0", async () => {
  const { ctx, writes } = fakeCtx({ estimate: async (d) => { if (withdrawOf(d) === MAX) throw reverted("NothingToWithdraw"); return 500_000n; } });
  const ev = collect();
  assert.equal(await runUnwind(ctx, { ...UNWIND_IN, withdrawCollateral: false }, POS, ev.emit), HASH);
  assert.equal(writes.length, 1);
  assert.equal(withdrawOf(writes[0].data), 0n);
});


// ---- Reduction 1 (FLOWS.md §9, 2026-11-23): the Permit2 approve is asked only when the allowance is short ----

test("reduction 1: the plan asked for the approve, but at sign time the allowance already covers it → no approve prompt", async () => {
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n });
  const { events, emit } = collect();
  await runOpen(ctx, openInput, buildOpenPlan(openInput), emit);
  assert.notEqual(writes[0].functionName, "approve", "no approve transaction");
  assert.equal(writes[0].functionName, "createAccountAndExec");
  assert.ok(events.some((e) => e.type === "skipped" && e.step === 1), "the approve step is reported skipped, not as a sent transaction");
  assert.ok(!events.some((e) => e.type === "done" && e.step === 1), "and never as done");
});

test("reduction 1: the page's read said 'allowed' but at sign time the allowance is short (revoked since) → the approve IS asked", async () => {
  const { ctx, writes } = fakeCtx({ allowance: 0n });
  const input = { ...openInput, permit2Allowance: 2n ** 256n - 1n };
  await runOpen(ctx, input, buildOpenPlan(input), collect().emit);
  assert.equal(writes[0].functionName, "approve");
});

test("reduction 1: an unreadable allowance at sign time asks — even when the page's earlier read said 'enough'", async () => {
  const { ctx, writes } = fakeCtx();
  const input = { ...openInput, permit2Allowance: 2n ** 256n - 1n };
  await runOpen(ctx, input, buildOpenPlan(input), collect().emit);
  assert.equal(writes[0].functionName, "approve");
});

test("reduction 1: with the approve skipped, a wallet on the wrong chain is still refused before ANY prompt (the Permit2 signature included)", async () => {
  const { ctx, writes, signed } = fakeCtx({ allowance: 2n ** 256n - 1n, chainId: 1 });
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, openInput, buildOpenPlan(openInput), emit), null);
  assert.equal(signed.length, 0, "no signature asked");
  assert.equal(writes.length, 0, "no transaction asked");
  assert.ok(events.some((e) => e.type === "blocked" && /switch it to Base/.test(e.reason)));
});


// Next up 130: the account read a sizing came from, and a fresh read that says nothing has changed since.
const BASIS = { deployed: true, lpIds: [] as string[], debtUsdc: 15_926.178, complete: true };
const accountWith = (over: Partial<typeof BASIS> = {}) => {
  const b = { ...BASIS, ...over };
  return {
    deployed: b.deployed,
    aave: { totalDebtUsd: b.debtUsdc },
    venues: null,
    lpUnreadable: null,
    lpPositions: [],
    lpDirectConfigured: false,
    lpPositionIds: b.lpIds.filter((x) => x.startsWith("e:")).map((x) => BigInt(x.slice(2))),
    lpPositionIdsDirect: b.lpIds.filter((x) => x.startsWith("d:")).map((x) => BigInt(x.slice(2))),
  } as never;
};
const rereadSame = async () => accountWith();

// ---- Reduction 2 (FLOWS.md §9, 2026-11-23): a live grant that covers this open is not asked for again ----

const LIMITS = grantTokenLimits(15926.178, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79630.89 }, []);
const linesFrom = (scale: bigint) => Object.fromEntries(LIMITS.map((l) => [l.token, l.amountPerPeriod * scale]));

test("reduction 2: the account's live grant covers every line this open sizes → no grant prompt, the step is reported skipped", async () => {
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: { active: true, expiry: 1_700_000_000 + 20 * 86_400, lines: linesFrom(2n) } });
  const { events, emit } = collect();
  const input = { ...openInput, accountDeployed: true, existingGrantCovers: true, grantSizedFrom: BASIS };
  const res = await runOpen(ctx, input, buildOpenPlan(input), emit, LIMITS, undefined, rereadSame);
  assert.ok(res);
  assert.ok(!writes.some((w) => w.functionName === "grant"), writes.map((w) => w.functionName).join(","));
  const g = buildOpenPlan(input).find((c) => c.kind === "grant")!;
  assert.ok(events.some((e) => e.type === "skipped" && e.step === g.step));
});

test("reduction 2: the page said 'covered' but at sign time a line is short → the grant IS asked, re-sized", async () => {
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: { active: true, expiry: 1_700_000_000 + 20 * 86_400, lines: { ...linesFrom(1n), [BASE_TOKENS.USDC.address]: 1n } } });
  const input = { ...openInput, accountDeployed: true, existingGrantCovers: true, grantSizedFrom: BASIS };
  await runOpen(ctx, input, buildOpenPlan(input), collect().emit, LIMITS, undefined, rereadSame);
  assert.ok(writes.some((w) => w.functionName === "grant"));
});

test("reduction 2: a deployed account's grant cannot be read at sign time → refused before ANY prompt (a re-grant could delete lines it cannot see)", async () => {
  const { ctx, writes, signed } = fakeCtx({ allowance: 2n ** 256n - 1n });
  const { events, emit } = collect();
  const input = { ...openInput, accountDeployed: true, existingGrantCovers: true, grantSizedFrom: BASIS };
  assert.equal(await runOpen(ctx, input, buildOpenPlan(input), emit, LIMITS, undefined, rereadSame), null);
  assert.equal(writes.length + signed.length, 0);
  assert.ok(events.some((e) => e.type === "blocked" && /could not be read in full/.test(e.reason)));
});

test("reduction 2: a first-time account holds no grant, so nothing is read and the grant is asked", async () => {
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n });
  await runOpen(ctx, openInput, buildOpenPlan(openInput), collect().emit, LIMITS);
  assert.ok(writes.some((w) => w.functionName === "grant"));
});


// ---- Review of reduction 2: no line dropped, no refusal after the open, no duplicate open on retry ----

test("a re-grant at open carries forward a live line this open does not size (another position's WETH) — the keeper keeps its budget", async () => {
  const WETH = BASE_TOKENS.WETH.address;
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: { active: true, expiry: 1_700_000_000 + 20 * 86_400, lines: { [BASE_TOKENS.USDC.address]: 1n, [WETH]: 12_345n } } });
  const input = { ...openInput, accountDeployed: true, grantSizedFrom: BASIS };
  // Next up 13: a carried line is checked against what this app would set for it; a WETH cap well above 12,345.
  await runOpen(ctx, input, buildOpenPlan(input), collect().emit, LIMITS, { [WETH.toLowerCase()]: 10n ** 24n }, rereadSame);
  const g = writes.find((w) => w.functionName === "grant")!;
  assert.ok(g, "the grant is asked (the USDC line was short)");
  const perm = (g.args as unknown[])[1] as { tokenLimits: { token: string; amountPerPeriod: bigint }[] };
  const weth = perm.tokenLimits.find((l) => l.token.toLowerCase() === WETH.toLowerCase());
  assert.equal(weth?.amountPerPeriod, 12_345n, "the WETH line survives the re-grant");
});

test("Next up 13: a carried line the read RPC inflated is signed only at what this app would set for it", async () => {
  const WETH = BASE_TOKENS.WETH.address;
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: { active: true, expiry: 1_700_000_000 + 20 * 86_400, lines: { [BASE_TOKENS.USDC.address]: 1n, [WETH]: 10n ** 30n } } });
  const input = { ...openInput, accountDeployed: true, grantSizedFrom: BASIS };
  await runOpen(ctx, input, buildOpenPlan(input), collect().emit, LIMITS, { [WETH.toLowerCase()]: 10n ** 24n }, rereadSame);
  const g = writes.find((w) => w.functionName === "grant")!;
  assert.ok(g, "the grant is asked");
  const perm = (g.args as unknown[])[1] as { tokenLimits: { token: string; amountPerPeriod: bigint }[] };
  assert.equal(perm.tokenLimits.find((l) => l.token.toLowerCase() === WETH.toLowerCase())?.amountPerPeriod, 10n ** 24n, "never the RPC's 1e30");
});

test("Next up 13: a carried line this app cannot price refuses the open's grant before any prompt", async () => {
  const WETH = BASE_TOKENS.WETH.address;
  const { ctx, writes, signed } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: { active: true, expiry: 1_700_000_000 + 20 * 86_400, lines: { [BASE_TOKENS.USDC.address]: 1n, [WETH]: 5n } } });
  const { events, emit } = collect();
  const input = { ...openInput, accountDeployed: true, grantSizedFrom: BASIS };
  assert.equal(await runOpen(ctx, input, buildOpenPlan(input), emit, LIMITS, {}, rereadSame), null);
  assert.equal(writes.length, 0, "nothing was sent");
  assert.equal(signed.length, 0, "nothing was signed");
  assert.ok(events.some((e) => e.type === "blocked" && /WETH budget this app cannot check/.test(e.reason)));
});

test("a grant that cannot be sized is refused BEFORE any prompt — never after the position is open", async () => {
  const { ctx, writes, signed } = fakeCtx({ allowance: 0n });
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, openInput, buildOpenPlan(openInput), emit, new Error("your existing loan could not be read")), null);
  assert.equal(writes.length, 0);
  assert.equal(signed.length, 0);
  assert.ok(events.some((e) => e.type === "blocked" && /existing loan could not be read/.test(e.reason)));
});

test("a grant the user rejects AFTER the open landed returns the account, so 'try again' cannot open a second position", async () => {
  let n = 0;
  const { ctx } = fakeCtx({ allowance: 2n ** 256n - 1n });
  const wallet = ctx.wallet;
  ctx.wallet = { ...wallet, writeContract: async (spec) => { if (spec.functionName === "grant") throw new Error("User rejected the request."); n++; return wallet.writeContract(spec); } };
  const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), collect().emit, LIMITS).catch(() => "threw");
  assert.equal(n, 1, "the open went out once");
  assert.ok(res && res !== "threw" && "account" in (res as object), `got ${String(res)}`);
});


test("a pool token this app cannot know is permanent: the open goes ahead, and its grant is refused by name after it", async () => {
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n });
  const { events, emit } = collect();
  const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), emit, new GrantTokenUnknown("pool token LINK is not a token this app knows"));
  assert.ok(res, "the open's account is returned");
  assert.ok(writes.some((w) => w.functionName === "createAccountAndExec"), "the open went out");
  assert.ok(!writes.some((w) => w.functionName === "grant"));
  assert.ok(events.some((e) => e.type === "blocked" && /LINK/.test(e.reason) && /Your position is open/.test(e.reason)));
});

test("grantPoolTokenPricing throws the permanent kind for an unknown token", () => {
  assert.throws(() => grantPoolTokenPricing(["LINK"], DEMO_MARKET), GrantTokenUnknown);
});

// ---- Next up 14: the band's centre is the read RPC's answer, so it is bounded by the Aave oracle where one exists ----

describe("quoteBand: the centre is checked against the oracle (Next up 14)", () => {
  const WETH_USDC_ID = "0x0ea72f44ccaf524e3fda5e4a6682fda7a79e42dc2858ee27be311e9337aa72a8" as `0x${string}`; // aero-usdc-weth-5
  const WETH = BASE_TOKENS.WETH.address.toLowerCase();
  const USDC = BASE_TOKENS.USDC.address.toLowerCase();
  /** sqrtPriceX96 for WETH (token0, 18 dp) at `usd` USDC (token1, 6 dp). */
  const sqrtFor = (usd: number) => BigInt(Math.round(Math.sqrt(usd * 10 ** (6 - 18)) * 2 ** 96));
  function bandRead(sqrtP: bigint, oracle: Record<string, bigint> | null) {
    const calls: string[] = [];
    const read = {
      multicall: async () => {
        throw new Error("no multicall");
      },
      readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
        calls.push(a.functionName);
        if (a.functionName === "poolSqrtPriceX96") return sqrtP;
        if (a.functionName === "getAssetPrice") {
          if (!oracle) throw new Error("oracle unreadable");
          return oracle[String(a.args?.[0] ?? "").toLowerCase()];
        }
        throw new Error(`unexpected ${a.functionName}`);
      },
      getCode: async () => "0x60" as const,
    } as unknown as ReadClient;
    return { read, calls };
  }
  const ORACLE = { [WETH]: 245_345_000_000n, [USDC]: 100_000_000n }; // 2,453.45 USD, 1.00 USD (8 dp)

  it("a centre 10 % below the oracle's WETH price is refused, and nothing is signed", async () => {
    const { read } = bandRead(sqrtFor(2453.45 * 0.9), ORACLE);
    await assert.rejects(() => quoteBand(read, DEMO_DEPLOYMENT.lpVenue, WETH_USDC_ID, 500), /nothing was signed/i);
  });

  it("a centre 2 % from the oracle is quoted", async () => {
    const { read } = bandRead(sqrtFor(2453.45 * 1.02), ORACLE);
    const band = await quoteBand(read, DEMO_DEPLOYMENT.lpVenue, WETH_USDC_ID, 500);
    assert.ok(band.minSqrtPriceX96 < band.maxSqrtPriceX96);
  });

  it("a pool id that is not on the curated list is refused before any read", async () => {
    const { read, calls } = bandRead(sqrtFor(2453.45), ORACLE);
    await assert.rejects(() => quoteBand(read, DEMO_DEPLOYMENT.lpVenue, ("0x" + "11".repeat(32)) as `0x${string}`, 500), /not on Oilskin's list/);
    assert.deepEqual(calls, []);
  });

  it("a cbZEC pool has no Aave oracle to bound it: its band is quoted without asking one", async () => {
    const { read, calls } = bandRead(2n ** 96n, null);
    const id = directPoolId(AERODROME.pools.cbZEC_USDC.address);
    const band = await quoteBand(read, DEMO_DEPLOYMENT.lpVenue, id, 500);
    assert.ok(band.minSqrtPriceX96 > 0n);
    assert.ok(!calls.includes("getAssetPrice"), "no oracle read for a pair without one");
  });

  it("an oracle that cannot be read, or answers 0, is skipped (a stated residual: the same RPC can force it; the follow-up closes it)", async () => {
    const band = await quoteBand(bandRead(sqrtFor(2453.45 * 0.9), null).read, DEMO_DEPLOYMENT.lpVenue, WETH_USDC_ID, 500);
    assert.ok(band.minSqrtPriceX96 > 0n);
    const zero = await quoteBand(bandRead(sqrtFor(2453.45 * 0.9), { [WETH]: 0n, [USDC]: 100_000_000n }).read, DEMO_DEPLOYMENT.lpVenue, WETH_USDC_ID, 500);
    assert.ok(zero.minSqrtPriceX96 > 0n);
  });

  it("USDC as token0 (the cbBTC/USDC pool): a centre 10 % off the oracle is refused, 1 % passes", async () => {
    const CBBTC_USDC_ID = "0xb1830be2f9077713501ee7b52c92f6c8307ea8ceb16309d1f7fb1ad2643837e6" as `0x${string}`; // token0 USDC (6), token1 cbBTC (8)
    const CBBTC = BASE_TOKENS.cbBTC.address.toLowerCase();
    const oracle = { [USDC]: 100_000_000n, [CBBTC]: 8_000_000_000_000n }; // 1 USD, 80,000 USD
    const sqrtUsdcInBtc = (btcUsd: number) => BigInt(Math.round(Math.sqrt((1 / btcUsd) * 10 ** (8 - 6)) * 2 ** 96));
    await assert.rejects(() => quoteBand(bandRead(sqrtUsdcInBtc(80_000 * 0.9), oracle).read, DEMO_DEPLOYMENT.lpVenue, CBBTC_USDC_ID, 500), /nothing was signed/i);
    const band = await quoteBand(bandRead(sqrtUsdcInBtc(80_000 * 1.01), oracle).read, DEMO_DEPLOYMENT.lpVenue, CBBTC_USDC_ID, 500);
    assert.ok(band.minSqrtPriceX96 > 0n);
  });

  it("a pair with no USDC leg (WETH/cbBTC, 18 vs 8 decimals) is bounded by the oracle ratio too", async () => {
    const WETH_CBBTC_ID = "0xc97cb5ca633aa7364b3c5789cb0b59b6de362ec48a09b5e4c8e805cedd99c35f" as `0x${string}`; // token0 WETH (18), token1 cbBTC (8)
    const CBBTC = BASE_TOKENS.cbBTC.address.toLowerCase();
    const oracle = { [WETH]: 250_000_000_000n, [CBBTC]: 8_000_000_000_000n }; // 2,500 and 80,000 USD → 0.03125 cbBTC per WETH
    const sqrtWethInBtc = (ratio: number) => BigInt(Math.round(Math.sqrt(ratio * 10 ** (8 - 18)) * 2 ** 96));
    await assert.rejects(() => quoteBand(bandRead(sqrtWethInBtc(0.03125 * 1.1), oracle).read, DEMO_DEPLOYMENT.lpVenue, WETH_CBBTC_ID, 500), /nothing was signed/i);
    const band = await quoteBand(bandRead(sqrtWethInBtc(0.03125 * 1.01), oracle).read, DEMO_DEPLOYMENT.lpVenue, WETH_CBBTC_ID, 500);
    assert.ok(band.minSqrtPriceX96 > 0n);
  });
});

// ---- Next up 130: the account is re-read beside the live grant; a re-grant from an outgrown read is refused ----

const shortGrant = () => ({ active: true, expiry: 1_700_000_000 + 20 * 86_400, lines: { ...linesFrom(1n), [BASE_TOKENS.USDC.address]: 1n } });

test("130: a position opened in another tab since the page read the account → the re-grant is refused before ANY prompt", async () => {
  const { ctx, writes, signed } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: shortGrant() });
  const { events, emit } = collect();
  const input = { ...openInput, accountDeployed: true, grantSizedFrom: BASIS };
  const res = await runOpen(ctx, input, buildOpenPlan(input), emit, LIMITS, undefined, async () => accountWith({ lpIds: ["e:42"] }));
  assert.equal(res, null);
  assert.equal(writes.length + signed.length, 0, "nothing signed, nothing sent");
  assert.ok(events.some((e) => e.type === "blocked" && /a liquidity position was opened/.test(e.reason) && /re-read your account/.test(e.reason)));
});

test("130: a borrow since the read (debt up 50 %) → refused; interest alone (+0.01 %) → the grant is asked", async () => {
  const input = { ...openInput, accountDeployed: true, grantSizedFrom: BASIS };
  const a = fakeCtx({ allowance: 2n ** 256n - 1n, grant: shortGrant() });
  const ev = collect();
  assert.equal(await runOpen(a.ctx, input, buildOpenPlan(input), ev.emit, LIMITS, undefined, async () => accountWith({ debtUsdc: BASIS.debtUsdc * 1.5 })), null);
  assert.equal(a.writes.length + a.signed.length, 0);
  assert.ok(ev.events.some((e) => e.type === "blocked" && /debt rose/.test(e.reason)));
  const b = fakeCtx({ allowance: 2n ** 256n - 1n, grant: shortGrant() });
  await runOpen(b.ctx, input, buildOpenPlan(input), collect().emit, LIMITS, undefined, async () => accountWith({ debtUsdc: BASIS.debtUsdc * 1.0001 }));
  assert.ok(b.writes.some((w) => w.functionName === "grant"));
});

test("130: an account that cannot be re-read, or a sizing with no basis, refuses the re-grant before ANY prompt", async () => {
  for (const [input, reread] of [
    [{ ...openInput, accountDeployed: true, grantSizedFrom: BASIS }, async () => null],
    [{ ...openInput, accountDeployed: true, grantSizedFrom: BASIS }, async () => { throw new Error("rpc down"); }],
    [{ ...openInput, accountDeployed: true, grantSizedFrom: BASIS }, undefined],
    [{ ...openInput, accountDeployed: true, grantSizedFrom: null }, rereadSame],
  ] as const) {
    const { ctx, writes, signed } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: shortGrant() });
    const { events, emit } = collect();
    assert.equal(await runOpen(ctx, input, buildOpenPlan(input), emit, LIMITS, undefined, reread as never), null);
    assert.equal(writes.length + signed.length, 0);
    assert.ok(events.some((e) => e.type === "blocked" && /could not be re-read/.test(e.reason)));
  }
});

test("130: a covering grant is re-read and skipped when nothing changed; a first-time account another tab created is refused", async () => {
  let reads = 0;
  const covered = fakeCtx({ allowance: 2n ** 256n - 1n, grant: { active: true, expiry: 1_700_000_000 + 20 * 86_400, lines: linesFrom(2n) } });
  const inputC = { ...openInput, accountDeployed: true, existingGrantCovers: true, grantSizedFrom: BASIS };
  assert.ok(await runOpen(covered.ctx, inputC, buildOpenPlan(inputC), collect().emit, LIMITS, undefined, async () => (reads++, accountWith())));
  assert.ok(!covered.writes.some((w) => w.functionName === "grant"));
  assert.equal(reads, 1, "read once before the first prompt; nothing is granted, so no second read");
  // The page read "no account yet"; another tab has since created it (and opened there).
  const first = { ...openInput, grantSizedFrom: { ...BASIS, deployed: false, debtUsdc: 0 } };
  const b = fakeCtx({ allowance: 2n ** 256n - 1n });
  const ev = collect();
  assert.equal(await runOpen(b.ctx, first, buildOpenPlan(first), ev.emit, LIMITS, undefined, async () => accountWith({ lpIds: ["e:5"] })), null);
  assert.equal(b.writes.length + b.signed.length, 0, "nothing signed: the live grant was never read");
  assert.ok(ev.events.some((e) => e.type === "blocked" && /was created \(another tab\?\)/.test(e.reason)));
});

test("130 review: a first-time open is granted when, after it lands, only its own position and borrow appeared", async () => {
  let n = 0;
  const reread = async () => (n++ === 0 ? accountWith({ deployed: false, debtUsdc: 0 }) : accountWith({ lpIds: ["e:1"], debtUsdc: openInput.borrowUsdc }));
  const first = { ...openInput, grantSizedFrom: { ...BASIS, deployed: false, debtUsdc: 0 } };
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n });
  assert.ok(await runOpen(ctx, first, buildOpenPlan(first), collect().emit, LIMITS, undefined, reread));
  assert.ok(writes.some((w) => w.functionName === "grant"), "its own position and borrow are not a change");
  assert.equal(n, 2, "read before the first prompt and again just before the grant");
});

test("130 review: another tab's position that lands while this open waits on the wallet → the grant is not sent, the open is reported", async () => {
  let n = 0;
  const reread = async () => (n++ === 0 ? accountWith() : accountWith({ lpIds: ["e:1", "e:2"], debtUsdc: BASIS.debtUsdc + openInput.borrowUsdc + 5_000 }));
  const input = { ...openInput, accountDeployed: true, grantSizedFrom: BASIS };
  const { ctx, writes } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: shortGrant() });
  const { events, emit } = collect();
  const res = await runOpen(ctx, input, buildOpenPlan(input), emit, LIMITS, undefined, reread);
  assert.ok(res, "the open is reported, never null (a retry would open a second position)");
  assert.ok(writes.some((w) => w.functionName === "createAccountAndExec" || w.functionName === "execWithCallback"), writes.map((w) => w.functionName).join(","));
  assert.ok(!writes.some((w) => w.functionName === "grant"), "the grant is not sent");
  assert.ok(events.some((e) => e.type === "blocked" && /was not sent: a liquidity position was opened/.test(e.reason) && /grant the keeper permission from the dashboard/.test(e.reason)));
});

test("130 review: a position list that could not all be read on the re-read is a change when the sizing's list was whole", async () => {
  const input = { ...openInput, accountDeployed: true, grantSizedFrom: BASIS };
  const { ctx, writes, signed } = fakeCtx({ allowance: 2n ** 256n - 1n, grant: shortGrant() });
  const { events, emit } = collect();
  const cutOff = async () => ({ ...(accountWith() as object), lpDirectConfigured: true, lpDirectOverflow: { held: 600, scanned: 512 } }) as never;
  assert.equal(await runOpen(ctx, input, buildOpenPlan(input), emit, LIMITS, undefined, cutOff), null);
  assert.equal(writes.length + signed.length, 0);
  assert.ok(events.some((e) => e.type === "blocked" && /could not all be listed/.test(e.reason)));
  const unread = fakeCtx({ allowance: 2n ** 256n - 1n, grant: shortGrant() });
  const ev = collect();
  assert.equal(await runOpen(unread.ctx, input, buildOpenPlan(input), ev.emit, LIMITS, undefined, async () => ({ ...(accountWith() as object), lpUnreadable: "LP positions unreadable" }) as never), null);
  assert.ok(ev.events.some((e) => e.type === "blocked" && /could not be re-read/.test(e.reason)));
});

// ---- Next up 46 (RT-20261126-7): once the open is sent, a failed receipt read never sends the owner back to the start ----

const limitsForOpen = () => grantTokenLimits(15926.178, { address: BASE_TOKENS.cbBTC.address, symbol: "cbBTC", decimals: 8, priceUsd: 79630.89 }, []);

test("Next up 46: the open is sent and its receipt read fails → runOpen resolves 'unconfirmed' with the hash; one open, no grant, nothing failed or blocked after", async () => {
  const { ctx, writes } = fakeCtx();
  let reads = 0;
  ctx.wallet.waitForReceipt = async () => {
    reads += 1;
    if (reads === 2) throw new Error("HTTP request failed. Status: 429 Too Many Requests"); // the open's receipt (the approve's is read first)
    return { status: "success" };
  };
  const { events, emit } = collect();
  const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), emit, limitsForOpen());
  assert.ok(res && res.unconfirmed, JSON.stringify(res));
  assert.equal(res.account, ACCOUNT);
  assert.equal(writes.filter((w) => w.functionName === "createAccountAndExec").length, 1);
  assert.equal(writes.filter((w) => w.functionName === "grant").length, 0, "no keeper permission is asked after an unread open");
  const u = events.find((e) => e.type === "unconfirmed") as Extract<StepEvent, { type: "unconfirmed" }>;
  assert.ok(u, "the owner is told");
  assert.match(u.reason, new RegExp(res.unconfirmed!.hash));
  assert.match(u.reason, /Do not sign again/);
  assert.match(u.reason, /keeper permission was not asked/);
  const after = events.slice(events.findIndex((e) => e.type === "submitted" && e.step === res.unconfirmed!.step) + 1);
  assert.ok(!after.some((e) => e.type === "failed" || e.type === "blocked"), "no failed or blocked event after the open was sent");
});

test("Next up 46: a wallet that refuses before any hash still rejects — nothing was sent, so starting again stays offered", async () => {
  const { ctx, writes } = fakeCtx();
  const write = ctx.wallet.writeContract;
  ctx.wallet.writeContract = async (spec) => {
    if (spec.functionName === "createAccountAndExec") throw new Error("User rejected the request.");
    return write(spec);
  };
  const { events, emit } = collect();
  await assert.rejects(runOpen(ctx, openInput, buildOpenPlan(openInput), emit, limitsForOpen()), /User rejected/);
  assert.ok(!events.some((e) => e.type === "unconfirmed"));
  assert.equal(writes.filter((w) => w.functionName === "createAccountAndExec").length, 0);
});

test("Next up 46: a mined-but-reverted open still returns null with the failed event — nothing opened, starting again is right", async () => {
  const { ctx } = fakeCtx();
  let reads = 0;
  ctx.wallet.waitForReceipt = async () => ((reads += 1), { status: reads === 2 ? "reverted" : "success" });
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, openInput, buildOpenPlan(openInput), emit, limitsForOpen()), null);
  assert.ok(events.some((e) => e.type === "failed"));
  assert.ok(!events.some((e) => e.type === "unconfirmed"));
});


// ---- Next up 45 (RT-20261124-16): "new" is checked again at sign time, before any prompt ----

test("Next up 45: the predicted account's code read fails at sign time → refused before any prompt, nothing signed", async () => {
  const { ctx, writes, signed } = fakeCtx({ accountCodeThrows: true });
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, openInput, buildOpenPlan(openInput), emit, limitsForOpen()), null);
  assert.equal(writes.length + signed.length, 0);
  assert.match((events.find((e) => e.type === "blocked") as { reason: string }).reason, /could not be checked/);
});

test("Next up 45: the page read the account as new but it has code → refused before any prompt ('already exists')", async () => {
  const { ctx, writes, signed } = fakeCtx({ accountCode: "0x6080" });
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, openInput, buildOpenPlan(openInput), emit, limitsForOpen()), null);
  assert.equal(writes.length + signed.length, 0);
  assert.match((events.find((e) => e.type === "blocked") as { reason: string }).reason, /already exists/);
});

test("Next up 45: a live deployment with no account read says so — not 'No live deployment configured'", async () => {
  const { ctx } = fakeCtx();
  const { events, emit } = collect();
  assert.equal(await runOpen(ctx, { ...openInput, predictedAccount: null as never }, buildOpenPlan(openInput), emit, limitsForOpen()), null);
  const r = (events.find((e) => e.type === "blocked") as { reason: string }).reason;
  assert.match(r, /could not be read just now/);
  assert.doesNotMatch(r, /No live deployment/);
});


test("Next up 46 review: the unconfirmed event says whether a keeper permission is still owed — not when protection is off", async () => {
  const run = async (input: typeof openInput) => {
    const { ctx } = fakeCtx();
    let reads = 0;
    ctx.wallet.waitForReceipt = async () => {
      reads += 1;
      if (reads === 2) throw new Error("HTTP 429");
      return { status: "success" };
    };
    const { events, emit } = collect();
    await runOpen(ctx, input, buildOpenPlan(input), emit, limitsForOpen());
    return events.find((e) => e.type === "unconfirmed") as Extract<StepEvent, { type: "unconfirmed" }>;
  };
  assert.equal((await run(openInput)).grantLeft, true);
  const off = await run({ ...openInput, keeperProtection: false });
  assert.equal(off.grantLeft, false);
  assert.doesNotMatch(off.reason, /keeper permission was not asked/);
});


// ---- Review of Next up 44: an open whose collateral has a previous lending contract adds the owner's explicit allow ----

const CUR_VENUE = "0x00000000000000000000000000000000000a4e01";
const OLD_VENUE = "0x00000000000000000000000000000000000b0b02";

test("review of Next up 44: the allow step comes after the open and before the grant, and signs exec(setKeeperAsset)", async () => {
  const input = { ...openInput, keeperAssetVenues: [CUR_VENUE, OLD_VENUE] as Address[] };
  const calls = buildOpenPlan(input);
  assert.deepEqual(calls.filter((c) => c.required).map((c) => c.kind), ["approve", "permit-signature", "open", "keeper-asset", "grant"]);
  const { ctx, writes } = fakeCtx({ previousVenues: [OLD_VENUE] });
  const { emit } = collect();
  assert.deepEqual(await runOpen(ctx, input, calls, emit, limitsForOpen()), { account: ACCOUNT });
  assert.deepEqual(writes.map((w) => w.functionName), ["approve", "createAccountAndExec", "exec", "grant"]);
  const inner = decodeFunctionData({ abi: ROUTER_ABI, data: (writes[2].args as unknown as [string, bigint, Hex])[2] });
  assert.equal(inner.functionName, "setKeeperAsset");
  // Next up 149: /new signs the hash of the list it showed (input.keeperAssetVenues), not of a re-read.
  assert.deepEqual(inner.args, [BASE_TOKENS.cbBTC.address, keeperVenuesHash([CUR_VENUE as Address, OLD_VENUE as Address])]);
});

test("review of Next up 44: no list passed adds no allow step; a one-contract list passed (an out-of-date record) adds it", () => {
  assert.ok(!buildOpenPlan({ ...openInput, keeperAssetVenues: undefined }).some((c) => c.kind === "keeper-asset"));
  assert.ok(buildOpenPlan({ ...openInput, keeperAssetVenues: [CUR_VENUE as Address] }).some((c) => c.kind === "keeper-asset"));
});

test("review of 443edd8: an allow that was SENT but whose result could not be read says so, with its hash", async () => {
  const input = { ...openInput, keeperAssetVenues: [CUR_VENUE, OLD_VENUE] as Address[] };
  const { ctx } = fakeCtx({ previousVenues: [OLD_VENUE] });
  let reads = 0;
  ctx.wallet.waitForReceipt = async () => {
    reads += 1;
    if (reads === 3) throw new Error("HTTP 429"); // approve, open, then the allow
    return { status: "success" };
  };
  const { events, emit } = collect();
  assert.deepEqual(await runOpen(ctx, input, buildOpenPlan(input), emit, limitsForOpen()), { account: ACCOUNT });
  const f = events.find((e) => e.type === "failed") as { error: string };
  assert.match(f.error, /allow was sent \(transaction 0x/);
  assert.doesNotMatch(f.error, /was not allowed/);
});

test("review of Next up 44: an allow refused after the open never fails the open — the account comes back, nothing is re-run", async () => {
  const input = { ...openInput, keeperAssetVenues: [CUR_VENUE, OLD_VENUE] as Address[] };
  const { ctx, writes } = fakeCtx({ previousVenues: [OLD_VENUE, "0x000000000000000000000000000000000000dead"] }); // the list changed since Review
  const { events, emit } = collect();
  assert.deepEqual(await runOpen(ctx, input, buildOpenPlan(input), emit, limitsForOpen()), { account: ACCOUNT });
  assert.ok(!writes.some((w) => w.functionName === "exec"), "nothing signed for a list the owner did not read");
  assert.ok(events.some((e) => e.type === "failed" && /allow it from the dashboard/.test(e.error)));
  assert.equal(writes.filter((w) => w.functionName === "createAccountAndExec").length, 1);
});

test("Next up 153: a keeper grant with no sized lines is never signed — the open goes ahead and the grant is refused by name", async () => {
  // account.grant replaces every line: a grant with none deletes every budget the keeper holds. A caller that passes no
  // limits (undefined) or an empty list must never reach a grant write.
  for (const limits of [undefined, []] as const) {
    const { ctx, writes } = fakeCtx();
    const { events, emit } = collect();
    const res = await runOpen(ctx, openInput, buildOpenPlan(openInput), emit, limits as never);
    assert.ok(!writes.some((w) => w.functionName === "grant"), `no grant write for limits ${JSON.stringify(limits)}`);
    assert.equal(writes.filter((w) => w.functionName === "createAccountAndExec").length, 1, "the open went out once");
    assert.deepEqual(res, { account: openInput.predictedAccount }, "the position is open, so it is not reported as nothing");
    const grantStep = buildOpenPlan(openInput).find((c) => c.kind === "grant")!.step;
    const blocked = events.find((e) => e.type === "blocked" && e.step === grantStep) as { reason: string } | undefined;
    assert.ok(blocked, "the grant step is refused by name");
    assert.match(blocked!.reason, /no (token )?budgets.*Your position is open/);
  }
});

test("Next up 153: runGrant refuses an empty token list (it would delete every keeper budget) and sends nothing", async () => {
  const { ctx, writes } = fakeCtx();
  const { events, emit } = collect();
  assert.equal(await runGrant(ctx, { account: ACCOUNT, deployment: LIVE, tokenLimits: [] }, emit), null);
  assert.equal(writes.length, 0);
  assert.equal(events[0].type, "blocked");
  assert.match((events[0] as { reason: string }).reason, /no token budgets/);
});
