/**
 * Next up 1b: closing a borrow-only position on Base (no LP) — cbZEC on Morpho Blue and cbBTC on Aave alike. Before
 * this, such a position had no Close at all: the only one sat on an LP card and needed a swap quote.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, maxUint256, type Address } from "viem";
import { BASE_TOKENS } from "@zyo/shared";
import { CLOSE_TOPUP_MARGIN_BPS, DEMO_DEPLOYMENT, buildHoldClosePlan, holdClosableAssets, lpCloseCollateral, buildUnwindPlan, encodeUnwindWrite, encodeHoldCloseWrites, holdCloseTopUp, planIsSignable, type Deployment, type HoldCloseInput } from "../lib/plan";
import { ACCOUNT_ABI, ROUTER_ABI } from "../lib/abi/oilskin";
import { ERC20_ABI } from "../lib/abi/aave";
import { COLLATERAL_ASSETS } from "../lib/chain";
import { readCbZecExit } from "../lib/cbzec";
import { readHoldCloseNeeds } from "../lib/reads";
import { MORPHO_BLUE } from "@zyo/shared";
import { runHoldClose, type RunContext, type StepEvent } from "../lib/execute";
import type { Hex } from "viem";

const ACCOUNT = "0x1646587E543bC2f63137bAa86F8598E1274aED78" as Address;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false, router: "0x2000000000000000000000000000000000000001" as Address };

const input = (over: Partial<HoldCloseInput> = {}): HoldCloseInput => ({
  account: ACCOUNT,
  collateral: "cbZEC",
  deployment: LIVE,
  venueName: "Morpho Blue's cbZEC market",
  debtUnits: 10_000_000_000n, // 10,000 USDC
  accountUsdc: 9_900_000_000n,
  withdrawCollateral: true,
  deadline: 2_000_000_000,
  ...over,
});

test("the top-up is exactly ceil(debt × 1.001) − held, and none when the account already holds enough", () => {
  assert.equal(CLOSE_TOPUP_MARGIN_BPS, 10, "the founder's 0.1 % (2026-11-28)");
  assert.equal(holdCloseTopUp(10_000_000_000n, 9_900_000_000n), 10_010_000_000n - 9_900_000_000n);
  assert.equal(holdCloseTopUp(1n, 0n), 2n, "rounded up, never short");
  assert.equal(holdCloseTopUp(10_000_000_000n, 10_010_000_000n), 0n);
  assert.equal(holdCloseTopUp(0n, 0n), 0n, "nothing owed, nothing sent");
});

test("a cbZEC hold close: top-up, then unwind with NO ids and no quote, then a separate sweep — and it is signable", () => {
  const plan = buildHoldClosePlan(input());
  assert.deepEqual(plan.map((c) => c.kind), ["topup", "unwind", "sweep"]);
  assert.ok(planIsSignable(plan), "no quote, no pool: still signable");
  assert.match(plan[1]!.plain, /Morpho Blue's cbZEC market/);
  assert.doesNotMatch(plan.map((c) => c.plain).join(" "), /Aave/, "a Morpho close never says Aave");
  assert.match(plan[2]!.plain, /fails on its own and your repaid loan stays repaid/);

  const w = encodeHoldCloseWrites(input());
  assert.deepEqual(w.map((x) => x.kind), ["topup", "unwind", "sweep"]);
  // 1. USDC.transfer(account, top-up) from the wallet
  assert.equal(getAddress(w[0]!.spec.address), getAddress(BASE_TOKENS.USDC.address));
  assert.deepEqual(decodeFunctionData({ abi: ERC20_ABI, data: w[0]!.spec.data }).args, [ACCOUNT, 110_000_000n]);
  // 2. execWithCallback(router, unwind{ cbZEC, ids [], repay max, withdraw max })
  const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data: w[1]!.spec.data });
  assert.equal(outer.functionName, "execWithCallback");
  const [target, , inner] = outer.args as unknown as [Address, bigint, `0x${string}`];
  assert.equal(target, LIVE.router);
  const u = decodeFunctionData({ abi: ROUTER_ABI, data: inner });
  assert.equal(u.functionName, "unwind");
  const p = (u.args as unknown as [{ collateralAsset: Address; positionIds: bigint[]; repayAmount: bigint; withdrawAmount: bigint }])[0];
  assert.equal(getAddress(p.collateralAsset), getAddress(COLLATERAL_ASSETS.cbZEC.address));
  assert.deepEqual(p.positionIds, []);
  assert.equal(p.repayAmount, maxUint256);
  assert.equal(p.withdrawAmount, maxUint256);
  // 3. execBatch([router.sweep([cbZEC, USDC])]) — the router pays only the owner
  const sw = decodeFunctionData({ abi: ACCOUNT_ABI, data: w[2]!.spec.data });
  assert.equal(sw.functionName, "execBatch");
  const [calls] = sw.args as unknown as [{ target: Address; data: `0x${string}` }[]];
  const s = decodeFunctionData({ abi: ROUTER_ABI, data: calls[0]!.data });
  assert.equal(s.functionName, "sweep");
  assert.deepEqual((s.args as unknown as [Address[]])[0].map((a) => getAddress(a)), [getAddress(COLLATERAL_ASSETS.cbZEC.address), getAddress(BASE_TOKENS.USDC.address)]);
});

test("a cbBTC hold on Aave with enough USDC already in the account: no top-up, names Aave, withdraws 0 when told to keep", () => {
  const plan = buildHoldClosePlan(input({ collateral: "cbBTC", venueName: "Aave v3", accountUsdc: 20_000_000_000n, withdrawCollateral: false, withdrawKeptReason: "the chain refuses the withdrawal while debt remains" }));
  assert.deepEqual(plan.map((c) => c.kind), ["unwind", "sweep"]);
  assert.match(plan[0]!.plain, /Aave v3/);
  assert.match(plan[0]!.plain, /stays where it is \(the chain refuses/);
  const w = encodeHoldCloseWrites(input({ collateral: "cbBTC", accountUsdc: 20_000_000_000n, withdrawCollateral: false }));
  const [, , inner] = decodeFunctionData({ abi: ACCOUNT_ABI, data: w[0]!.spec.data }).args as unknown as [Address, bigint, `0x${string}`];
  const p = (decodeFunctionData({ abi: ROUTER_ABI, data: inner }).args as unknown as [{ collateralAsset: Address; withdrawAmount: bigint }])[0];
  assert.equal(getAddress(p.collateralAsset), getAddress(COLLATERAL_ASSETS.cbBTC.address));
  assert.equal(p.withdrawAmount, 0n);
});

test("demo or no account: never signable, never encoded; warnings and an unread price are said, never a refusal", () => {
  assert.equal(planIsSignable(buildHoldClosePlan(input({ deployment: DEMO_DEPLOYMENT }))), false);
  assert.throws(() => encodeHoldCloseWrites(input({ account: null })));
  const plan = buildHoldClosePlan(input({ warnings: ["The cbZEC venue the chain names is not the one this site has on record."], priceUnreadNote: "The cbZEC price could not be read; with nothing left owed, that does not stop the close." }));
  assert.ok(planIsSignable(plan), "an exit is never gated on a pin or a price (founder, 2026-11-28)");
  assert.match(plan.find((c) => c.kind === "unwind")!.plain, /not the one this site has on record/);
  assert.match(plan.find((c) => c.kind === "unwind")!.plain, /price could not be read/);
});

// ---------------------------------------------------------------------------
// runHoldClose — the three prompts against a fake chain
// ---------------------------------------------------------------------------

function chain(over: { refuseMax?: boolean; refuseZero?: boolean; refuseSweep?: boolean } = {}) {
  const sent: string[] = [];
  const events: StepEvent[] = [];
  const kindOf = (data: Hex): string => {
    try {
      const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data });
      if (outer.functionName === "execBatch") return "sweep";
      const [, , inner] = outer.args as unknown as [Address, bigint, Hex];
      const p = (decodeFunctionData({ abi: ROUTER_ABI, data: inner }).args as unknown as [{ withdrawAmount: bigint }])[0];
      return p.withdrawAmount === 0n ? "close-keep" : "close-max";
    } catch {
      return "topup";
    }
  };
  const revert = () => Object.assign(new Error("execution reverted: ExitHfTooLow()"), { name: "ExecutionRevertedError" });
  const ctx = {
    wallet: {
      chainId: 8453,
      writeContract: async (spec: { data: Hex }) => {
        const k = kindOf(spec.data);
        sent.push(k);
        return `0x${String(sent.length).padStart(64, "0")}` as Hex;
      },
      signTypedData: async () => "0x" as Hex,
      waitForReceipt: async () => ({ status: (over.refuseSweep && sent[sent.length - 1] === "sweep" ? "reverted" : "success") as "success" | "reverted" }),
    },
    read: {} as never,
    gas: {
      estimateGas: async (a: { data: Hex }) => {
        const k = kindOf(a.data);
        if (k === "close-max" && over.refuseMax) throw revert();
        if (k === "close-keep" && over.refuseZero) throw revert();
        return 100_000n;
      },
      getGasPrice: async () => 1_000_000n,
      getBalance: async () => 10n ** 18n,
    },
    owner: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D" as Address,
    ethPriceUsd: 3000,
    nowSeconds: () => 1_900_000_000,
  } as unknown as RunContext;
  return { ctx, sent, events, emit: (e: StepEvent) => events.push(e) };
}

test("runHoldClose: top-up, then the close with the collateral back, then the sweep — in that order", async () => {
  const c = chain();
  const h = await runHoldClose(c.ctx, input(), async () => ({ debtUnits: 10_000_000_000n, accountUsdc: 9_900_000_000n }), c.emit);
  assert.ok(h);
  assert.deepEqual(c.sent, ["topup", "close-max", "sweep"]);
});

test("runHoldClose: a sweep the token refuses leaves the repaid close done", async () => {
  const c = chain({ refuseSweep: true });
  const h = await runHoldClose(c.ctx, input(), async () => ({ debtUnits: 10_000_000_000n, accountUsdc: 9_900_000_000n }), c.emit);
  assert.ok(h, "the close's hash is returned");
  assert.deepEqual(c.sent, ["topup", "close-max", "sweep"]);
  assert.ok(c.events.some((e) => e.type === "failed" && e.step === 3), "only the sweep failed");
  assert.ok(c.events.some((e) => e.type === "done" && e.step === 2), "the close stands");
});

test("runHoldClose: a debt that grew past the shown top-up signs nothing and asks for a re-read; no need skips the top-up", async () => {
  const c = chain();
  let asked = false;
  const h = await runHoldClose(c.ctx, input(), async () => ({ debtUnits: 11_000_000_000n, accountUsdc: 9_900_000_000n }), c.emit, (d) => (asked = "refresh" in d));
  assert.equal(h, null);
  assert.equal(asked, true);
  assert.deepEqual(c.sent, []);
  const c2 = chain();
  await runHoldClose(c2.ctx, input(), async () => ({ debtUnits: 10_000_000_000n, accountUsdc: 10_020_000_000n }), c2.emit);
  assert.deepEqual(c2.sent, ["close-max", "sweep"]);
  assert.ok(c2.events.some((e) => e.type === "skipped" && e.step === 1));
});

test("runHoldClose: the chain refuses the withdrawal and accepts 0 while the plan said 'take it back' → nothing more signed, the plan is redrawn", async () => {
  const c = chain({ refuseMax: true });
  let decided: unknown = null;
  const h = await runHoldClose(c.ctx, input(), async () => ({ debtUnits: 10_000_000_000n, accountUsdc: 9_900_000_000n }), c.emit, (d) => (decided = d));
  assert.equal(h, null);
  assert.deepEqual(c.sent, ["topup"], "the top-up landed; the close was not signed");
  assert.match(JSON.stringify(decided), /ExitHfTooLow/);
  // the redrawn plan (keep) then goes through
  const c2 = chain({ refuseMax: true });
  await runHoldClose(c2.ctx, input({ withdrawCollateral: false }), async () => ({ debtUnits: 10_000_000_000n, accountUsdc: 10_020_000_000n }), c2.emit);
  assert.deepEqual(c2.sent, ["close-keep", "sweep"]);
});

// ---------------------------------------------------------------------------
// The reads a hold close uses
// ---------------------------------------------------------------------------

const REGISTRY = "0x3000000000000000000000000000000000000003" as Address;
const VENUE = "0x4000000000000000000000000000000000000004" as Address;
const OLD = "0x5000000000000000000000000000000000000005" as Address;
const GUARD = "0x6000000000000000000000000000000000000006" as Address;

test("readCbZecExit only warns: a venue the registry names differently, a wiring mismatch, an unreadable venue — never a refusal", async () => {
  const client = (answers: Record<string, unknown>, fail = false) =>
    ({
      readContract: async (a: { functionName: string }) => {
        if (fail) throw new Error("rpc down");
        return answers[a.functionName];
      },
    }) as never;
  const pins = { status: "pinned" as const, venue: VENUE, guard: GUARD };
  const good = { venueOf: VENUE, MORPHO: MORPHO_BLUE.address, REGISTRY: REGISTRY, LOAN_TOKEN: BASE_TOKENS.USDC.address };
  assert.deepEqual(await readCbZecExit(client(good), { registry: REGISTRY, pins }), { warnings: [] });
  assert.match((await readCbZecExit(client({ ...good, venueOf: OLD }), { registry: REGISTRY, pins })).warnings.join(), /not the one this site has on record/);
  assert.match((await readCbZecExit(client({ ...good, MORPHO: OLD }), { registry: REGISTRY, pins })).warnings.join(), /do not match the deployment/);
  assert.match((await readCbZecExit(client({}, true), { registry: REGISTRY, pins })).warnings.join(), /could not be checked/);
  assert.match((await readCbZecExit(client(good), { registry: REGISTRY, pins: { status: "unset" } })).warnings.join(), /no valid record/);
});

test("readHoldCloseNeeds sums the debt on the current and every previous venue, once each, and refuses an unreadable answer", async () => {
  const debts: Record<string, bigint | null> = { [VENUE.toLowerCase()]: 7_000_000n, [OLD.toLowerCase()]: 3_000_000n };
  const client = (usdc: bigint | null) =>
    ({
      multicall: async (a: { contracts: { address: string; functionName: string }[] }) =>
        a.contracts.map((c) => {
          const r =
            c.functionName === "venueOf" ? VENUE : c.functionName === "previousVenues" ? [OLD, VENUE, "0x0000000000000000000000000000000000000000"] : c.functionName === "debt" ? debts[c.address.toLowerCase()] : c.functionName === "balanceOf" ? usdc : null;
          return r === null || r === undefined ? { status: "failure" } : { status: "success", result: r };
        }),
    }) as never;
  const n = await readHoldCloseNeeds(client(1_000_000n), REGISTRY, ACCOUNT, "cbZEC");
  assert.equal(n.debtUnits, 10_000_000n, "current + previous, the repeat counted once");
  assert.equal(n.accountUsdc, 1_000_000n);
  assert.deepEqual(n.venues, [VENUE, OLD]);
  await assert.rejects(readHoldCloseNeeds(client(null), REGISTRY, ACCOUNT, "cbZEC"), /could not be read/);
});

test("one Close per held asset: every asset with no LP open; only cbZEC beside open LPs; a split asset once", () => {
  const h = [
    { symbol: "cbBTC" as const, amount: 1 },
    { symbol: "cbZEC" as const, amount: 2 },
    { symbol: "cbBTC" as const, amount: 0.5 },
    { symbol: "WETH" as const, amount: 0 },
  ];
  assert.deepEqual(holdClosableAssets(h, 0), ["cbBTC", "cbZEC"]);
  assert.deepEqual(holdClosableAssets(h, 2), ["cbZEC"], "a cbBTC beside an LP closes with its LP");
});

test("the dashboard wires it: the cbZEC price from ZEC/USD, the LP Close never names cbZEC, no bridge-out after a borrow-only close", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../app/dashboard/page.tsx", import.meta.url), "utf8");
  assert.match(src, /priceUsd: collateralPriceUsd\(market, c\.symbol\)/);
  assert.match(src, /const lpPick = lpCloseCollateral\(view\.holdings\)/);
  assert.match(src, /collateral: lpCollateral,/);
  assert.match(src, /action\.kind === "unwind" && unwindDone/, "Door 1 follows an LP unwind only");
  assert.match(src, /holdClosableAssets\(view\.holdings, view\.positions\.length, /);
  // review H1: the plan shown and the run share ONE input object
  assert.match(src, /return holdInput \? buildHoldClosePlan\(holdInput\) : \[\]/);
  assert.match(src, /runHoldClose\(\s*c,\s*holdInput,/);
});

test("review M2/M3: an unreadable LP list offers only cbZEC; the LP Close never names cbZEC, repays nothing for a cross-chain LP, refuses an ambiguous one", () => {
  const h = [{ symbol: "cbBTC" as const, amount: 1 }, { symbol: "cbZEC" as const, amount: 2 }];
  assert.deepEqual(holdClosableAssets(h, 0, true), ["cbZEC"], "LP state unknown is not 'no LPs'");
  assert.deepEqual(lpCloseCollateral([{ symbol: "cbZEC", venue: "0xm" }]), { collateral: null, refused: null }, "cbZEC never backs an LP");
  assert.deepEqual(lpCloseCollateral([{ symbol: "cbBTC", venue: null }, { symbol: "WETH", venue: null }]).collateral, "cbBTC", "one venue: its debt is repaid whole either way");
  const amb = lpCloseCollateral([{ symbol: "cbBTC", venue: "0xmorpho" }, { symbol: "WETH", venue: null }]);
  assert.equal(amb.collateral, null);
  assert.match(amb.refused!, /cbBTC and WETH on different lending venues/);
  const base = { account: ACCOUNT, positionIds: [7n], collateral: "cbBTC" as const, deployment: LIVE, deadline: 2_000_000_000, bandToleranceBps: 100, quote: null };
  const refused = buildUnwindPlan({ ...base, collateralRefused: amb.refused });
  assert.equal(refused[0]!.encodable, false);
  assert.match(refused[0]!.plain, /cannot be signed here/);
  assert.match(buildUnwindPlan({ ...base, repayNothing: true })[0]!.plain, /backs no loan on Base/);
  assert.throws(() => encodeUnwindWrite({ ...base, collateralRefused: amb.refused }, { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }));
});

test("review M1/L2: nothing owed and nothing on a venue goes straight to the sweep; a top-up sends what is needed now; a refused sweep is caught", async () => {
  const c = chain();
  await runHoldClose(c.ctx, input(), async () => ({ debtUnits: 0n, accountUsdc: 5n, venueCollateral: 0n }), c.emit);
  assert.deepEqual(c.sent, ["sweep"], "only the coins move");
  const c2 = chain();
  await runHoldClose(c2.ctx, input(), async () => ({ debtUnits: 10_000_000_000n, accountUsdc: 9_990_000_000n }), c2.emit);
  assert.deepEqual(c2.sent, ["topup", "close-max", "sweep"]);
  const c3 = chain();
  const throwingSweep = { ...c3.ctx, wallet: { ...c3.ctx.wallet, writeContract: async (spec: { data: Hex }) => {
    const r = await c3.ctx.wallet.writeContract(spec as never);
    if (c3.sent[c3.sent.length - 1] === "sweep") throw new Error("User rejected the request.");
    return r;
  } } } as RunContext;
  const h = await runHoldClose(throwingSweep, input(), async () => ({ debtUnits: 10_000_000_000n, accountUsdc: 9_900_000_000n }), c3.emit);
  assert.ok(h, "the close stands");
  assert.ok(c3.events.some((e) => e.type === "failed" && e.step === 3 && /loan stays repaid/.test(e.error)));
});
