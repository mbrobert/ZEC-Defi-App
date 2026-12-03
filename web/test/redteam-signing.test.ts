/**
 * Red team 2026-11-21 — what is shown against what is signed, on Base. Each test is an attack; passing means
 * the attacker's goal is NOT reached. A test named "EXPLOIT:" is an attack that still succeeds; it is marked
 * `todo` so the suite stays green while it stays visible in every run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { concatHex, decodeFunctionData, encodeAbiParameters, keccak256, type Address, type Hex } from "viem";
import { BASE_TOKENS, CHAIN_ID, COW_PROTOCOL, PERMIT2 } from "@zyo/shared";
import { buildOpenPlan, DEMO_DEPLOYMENT, encodeGrantWrite, encodeOpenWrite, encodeUnwindWrite, permitTypedData, UNWIND_SELECTOR, type Deployment, type OpenPlanInput, type WriteSpec } from "../lib/plan";
import { grantPoolTokenPricing, runOpen, type RunContext, type StepEvent } from "../lib/execute";
import { predictAccountAddress, readDeployment, verifyAccountAddress, type ReadClient } from "../lib/reads";
import { readVaultRelayer } from "../lib/cow";
import { normalizeForecast } from "../lib/forecast";
import { DEMO_MARKET } from "../lib/demo";
import { ACCOUNT_ABI, FACTORY_ABI, ROUTER_ABI } from "../lib/abi/oilskin";
import demoForecastRaw from "../lib/demo-forecast.json";

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
const ATTACKER = "0xa77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5" as Address;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false };
const SIG = ("0x" + "cd".repeat(65)) as Hex;
const HASH = ("0x" + "11".repeat(32)) as Hex;
const POOL_ID = "0x0ea72f44ccaf524e3fda5e4a6682fda7a79e42dc2858ee27be311e9337aa72a8" as const;

const input = (over: Partial<OpenPlanInput> = {}): OpenPlanInput => ({
  owner: OWNER,
  strategy: "lp",
  accountDeployed: false,
  predictedAccount: ACCOUNT,
  collateral: "cbBTC",
  collateralAmount: "0.5",
  borrowUsdc: 15000,
  enginePoolId: POOL_ID,
  poolLabel: "WETH/USDC",
  lpParams: { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
  deployment: LIVE,
  deadline: 1_800_000_000,
  bandToleranceBps: 100,
  keeperProtection: true,
  ...over,
});

function ctx(over: { chainId?: number; signFails?: boolean; allowance?: bigint } = {}) {
  const writes: WriteSpec[] = [];
  const typed: ReturnType<typeof permitTypedData>[] = [];
  const read: ReadClient = {
    async multicall() {
      throw new Error("no multicall");
    },
    async readContract(c) {
      if (c.functionName === "poolSqrtPriceX96") return 2n ** 96n;
      // Reduction 1: runOpen reads the Permit2 allowance at sign time; unanswered, it asks for the approve.
      if (c.functionName === "allowance" && over.allowance !== undefined) return over.allowance;
      // The entry guard (MASTER-PLAN D18): the registry names a venue whose code has no `entryGuardOf`.
      if (c.functionName === "venueOf") return "0x00000000000000000000000000000000000a4e01";
      // RT-20261124-28 (setup): runOpen re-reads the registry's pending changes at sign time — none announced.
      if (c.functionName === "pendingVenue") return { venue: "0x0000000000000000000000000000000000000000", priceFeed: "0x0000000000000000000000000000000000000000", eta: 0n };
      if (c.functionName === "pendingPreviousVenueRemoval") return { venue: "0x0000000000000000000000000000000000000000", eta: 0n };
      // D26 (Next up 24): the registry's switch over new liquidity positions, open — runOpen re-reads it at sign time.
      if (c.functionName === "lpEntriesClosed") return false;
      if (c.functionName === "lpEntriesReason") return 0;
      throw new Error(`unexpected ${c.functionName}`);
    },
    async getCode(a: { address: string }) {
      return a.address.toLowerCase() === ACCOUNT.toLowerCase() ? "0x" : "0x60"; // the predicted account is new (Next up 45, founder-approved setup edit)
    },
  };
  const c: RunContext = {
    wallet: {
      chainId: over.chainId ?? CHAIN_ID,
      async writeContract(spec) {
        writes.push(spec);
        return HASH;
      },
      async signTypedData(td) {
        if (over.signFails) throw new Error("User rejected the request.");
        typed.push(td);
        return SIG;
      },
      async waitForReceipt() {
        return { status: "success" };
      },
    },
    read,
    gas: { estimateGas: async () => 200_000n, getGasPrice: async () => 1_000_000n, getBalance: async () => 10n ** 18n },
    owner: OWNER,
    ethPriceUsd: 3000,
    nowSeconds: () => 1_700_000_000,
  };
  return { c, writes, typed };
}

const calls = (i: OpenPlanInput) => buildOpenPlan(i);
const events = () => {
  const ev: StepEvent[] = [];
  return { ev, emit: (e: StepEvent) => ev.push(e) };
};

test("attack: make the approve go to a spender other than canonical Permit2 → the approve is always Permit2 on the pinned token", async () => {
  const { c, writes } = ctx();
  const { emit } = events();
  await runOpen(c, input(), calls(input()), emit, [{ token: BASE_TOKENS.USDC.address, amountPerPeriod: 1n }]);
  const approve = writes.find((w) => w.functionName === "approve")!;
  assert.equal(approve.address.toLowerCase(), BASE_TOKENS.cbBTC.address.toLowerCase());
  assert.equal((approve.args[0] as string).toLowerCase(), PERMIT2.toLowerCase());
});

test("attack: widen the Permit2 signature (other token, bigger amount, other chain or contract) → it names exactly the pinned token, the typed amount, the account, Base and Permit2", async () => {
  const { c, typed } = ctx();
  const { emit } = events();
  await runOpen(c, input(), calls(input()), emit);
  const td = typed[0]!;
  assert.equal(td.domain.verifyingContract, PERMIT2);
  assert.equal(td.domain.chainId, CHAIN_ID);
  assert.equal(td.message.permitted.token, BASE_TOKENS.cbBTC.address);
  assert.equal(td.message.permitted.amount, 50_000_000n);
  assert.equal(td.message.spender, ACCOUNT);
});

test("attack: route the open through a contract other than the pinned factory/router → outer target = factory, inner target = router, flagged as the only callback", async () => {
  const { c, writes } = ctx();
  const { emit } = events();
  await runOpen(c, input({ keeperProtection: false }), calls(input({ keeperProtection: false })), emit);
  const open = writes.find((w) => w.functionName === "createAccountAndExec")!;
  assert.equal(open.address, LIVE.factory);
  const dec = decodeFunctionData({ abi: FACTORY_ABI, data: open.data });
  const inner = (dec.args as unknown as [{ target: Address; callback: boolean; data: Hex }[]])[0];
  assert.equal(inner.length, 1);
  assert.equal(inner[0]!.target, LIVE.router);
  const routerCall = decodeFunctionData({ abi: ROUTER_ABI, data: inner[0]!.data });
  assert.equal(routerCall.functionName, "openLeveragedLp");
  const p = (routerCall.args as unknown as [{ poolId: Hex; borrowAmount: bigint; collateralAmount: bigint }])[0];
  assert.equal(p.poolId, POOL_ID);
  assert.equal(p.borrowAmount, 15_000_000_000n);
  assert.equal(p.collateralAmount, 50_000_000n);
});

test("attack: broaden the keeper grant (other selector, ETH value, longer expiry, other keeper) → unwind only, zero ETH, 30 days, the deployment's keeper and router", () => {
  const spec = encodeGrantWrite({ account: ACCOUNT, deployment: LIVE, tokenLimits: [{ token: BASE_TOKENS.USDC.address, amountPerPeriod: 10n }], nowSeconds: 1_700_000_000 });
  const dec = decodeFunctionData({ abi: ACCOUNT_ABI, data: spec.data });
  assert.equal(dec.functionName, "grant");
  const [keeper, perm] = dec.args as unknown as [Address, { target: Address; selector: Hex; maxValuePerPeriod: bigint; period: number; expiry: number | bigint }];
  assert.equal(keeper, LIVE.keeper);
  assert.equal(perm.target, LIVE.router);
  assert.equal(perm.selector, UNWIND_SELECTOR);
  assert.equal(perm.maxValuePerPeriod, 0n);
  assert.equal(Number(perm.period), 86_400);
  assert.equal(Number(perm.expiry), 1_700_000_000 + 30 * 86_400);
  assert.equal(spec.address, ACCOUNT);
});

test("attack: slip a zero or duplicate budget line into the grant → refused before the wallet", () => {
  const base = { account: ACCOUNT, deployment: LIVE, nowSeconds: 1 };
  assert.throws(() => encodeGrantWrite({ ...base, tokenLimits: [{ token: BASE_TOKENS.USDC.address, amountPerPeriod: 0n }] }), /zero/);
  assert.throws(() => encodeGrantWrite({ ...base, tokenLimits: [{ token: BASE_TOKENS.USDC.address, amountPerPeriod: 1n }, { token: BASE_TOKENS.USDC.address.toLowerCase() as Address, amountPerPeriod: 1n }] }), /duplicate/);
});

test("attack: a tampered pool names a token the app does not know, to get a budget line for it → refused by name", () => {
  assert.throws(() => grantPoolTokenPricing(["USDC", "EVIL"], DEMO_MARKET), /not a token this app knows/);
});

test("attack: a malicious yield service injects its own pool address / engine id into a forecast cell → the cell carries the curated pool, not the JSON's", () => {
  const raw = structuredClone(demoForecastRaw) as unknown as { cells: Record<string, unknown>[] };
  const cell = raw.cells[0]!;
  const curatedId = cell.poolId;
  raw.cells = [{ ...cell, poolAddress: ATTACKER, enginePoolId: "0x" + "ab".repeat(32), pool: { poolAddress: ATTACKER } }];
  const v = normalizeForecast(raw, "live");
  assert.equal(v.cells.length, 1);
  assert.equal(v.cells[0]!.poolId, curatedId);
  assert.notEqual(v.cells[0]!.pool.poolAddress?.toLowerCase(), ATTACKER);
  assert.notEqual(v.cells[0]!.pool.enginePoolId, "0x" + "ab".repeat(32));
});

test("attack: a yield service serves a pool id that is not curated → the cell is dropped, never invented", () => {
  const raw = structuredClone(demoForecastRaw) as unknown as { cells: Record<string, unknown>[] };
  raw.cells = [{ ...raw.cells[0]!, poolId: "attacker-pool" }];
  assert.equal(normalizeForecast(raw, "live").cells.length, 0);
});

test("attack: a yield service flags a refused or stale cell as allowed → `allowed` is re-derived, never trusted", () => {
  const raw = structuredClone(demoForecastRaw) as unknown as { cells: Record<string, unknown>[]; stale: boolean };
  raw.cells = [{ ...raw.cells[0]!, allowed: true, refusals: ["oracle_stale"] }];
  assert.equal(normalizeForecast(raw, "live").cells[0]!.allowed, false);
  raw.cells = [{ ...raw.cells[0]!, refusals: [] }];
  raw.stale = true;
  assert.equal(normalizeForecast(raw, "live").cells[0]!.allowed, false);
});

test("attack: get the demo deployment's synthetic addresses signed → runOpen refuses before any wallet prompt", async () => {
  const { c, writes, typed } = ctx();
  const { ev, emit } = events();
  const i = input({ deployment: DEMO_DEPLOYMENT });
  const r = await runOpen(c, i, calls(i), emit);
  assert.equal(r, null);
  assert.equal(writes.length + typed.length, 0);
  assert.equal(ev[0]!.type, "blocked");
});

test("attack: a wallet switched to another chain mid-flow → blocked before the prompt", async () => {
  const { c, writes } = ctx({ chainId: 1 });
  const { ev, emit } = events();
  await runOpen(c, input(), calls(input()), emit);
  assert.equal(writes.length, 0);
  assert.ok(ev.some((e) => e.type === "blocked" && /switch it to Base/.test(e.reason)));
});

test("attack: a rejected permit signature still leads to an open transaction → nothing after the refusal", async () => {
  // The allowance already covers the amount, so the chain confirms the approve is not needed either.
  const { c, writes } = ctx({ signFails: true, allowance: 2n ** 256n - 1n });
  const { emit } = events();
  const i = input({ keeperProtection: false });
  await runOpen(c, i, calls(i).map((x) => (x.kind === "approve" ? { ...x, required: false } : x)), emit);
  assert.equal(writes.length, 0);
});

test("attack: an RPC answers router.PERMIT2 with its own contract → the deployment read refuses", async () => {
  const client: ReadClient = {
    async multicall() {
      throw new Error("x");
    },
    async readContract(c) {
      const m: Record<string, unknown> = { REGISTRY: DEMO_DEPLOYMENT.registry, LP_VENUE: DEMO_DEPLOYMENT.lpVenue, SWAP: DEMO_DEPLOYMENT.swapAdapter, PERMIT2: ATTACKER, LP_VENUE_DIRECT: "0x0000000000000000000000000000000000000000" };
      if (c.functionName in m) return m[c.functionName];
      throw new Error(c.functionName);
    },
    async getCode() {
      return "0x60";
    },
  };
  await assert.rejects(readDeployment(client, DEMO_DEPLOYMENT.factory, DEMO_DEPLOYMENT.router, null), /not the canonical Permit2/);
});

// RT-1 — the account address (permit spender, call target) used to be whatever the RPC said accountOf returned.
const FACTORY = "0x3333333333333333333333333333333333333333" as Address;
const IMPL = "0x4242424242424242424242424242424242424242" as Address;
const implClient = (impl: unknown): ReadClient => ({
  async multicall() {
    throw new Error("x");
  },
  async readContract(c) {
    if (c.functionName !== "IMPLEMENTATION") throw new Error(c.functionName);
    if (impl instanceof Error) throw impl;
    return impl;
  },
  async getCode() {
    return "0x";
  },
});

test("attack (RT-1): a lying RPC answers factory.accountOf(owner) with the attacker's address, so the permit names the attacker as spender → the address is checked against CREATE2 and refused", async () => {
  assert.equal(await verifyAccountAddress(implClient(IMPL), FACTORY, OWNER, ATTACKER), false);
  assert.equal(await verifyAccountAddress(implClient(IMPL), FACTORY, OWNER, predictAccountAddress(FACTORY, OWNER, IMPL)), true);
});

test("attack (RT-1): the RPC also lies about IMPLEMENTATION to make its address check out → it cannot, the result is still an address only the pinned factory can deploy", async () => {
  // Whatever implementation the RPC names, the predicted address is CREATE2(factory, salt(owner), …): the attacker
  // would need the pinned factory to deploy there. Their own address never matches.
  for (const impl of [IMPL, ATTACKER, "0x000000000000000000000000000000000000dEaD"]) {
    assert.equal(await verifyAccountAddress(implClient(impl), FACTORY, OWNER, ATTACKER), false);
  }
});

test("attack (RT-1): the RPC refuses or garbles IMPLEMENTATION to skip the check → fail closed", async () => {
  assert.equal(await verifyAccountAddress(implClient(new Error("rpc down")), FACTORY, OWNER, ACCOUNT), false);
  assert.equal(await verifyAccountAddress(implClient("0x1234"), FACTORY, OWNER, ACCOUNT), false);
  assert.equal(await verifyAccountAddress(implClient("0x0000000000000000000000000000000000000000"), FACTORY, OWNER, ACCOUNT), false);
});

test("RT-1: the local prediction is OpenZeppelin's Clones.predictDeterministicAddress byte for byte, and differs per owner", () => {
  // Built by hand from Clones.sol's assembly layout: 0xff ‖ deployer ‖ salt ‖ keccak256(55-byte EIP-1167 init code).
  const init = concatHex(["0x3d602d80600a3d3981f3363d3d373d3d3d363d73", IMPL.toLowerCase() as Hex, "0x5af43d82803e903d91602b57fd5bf3"]);
  assert.equal((init.length - 2) / 2, 55);
  const salt = keccak256(encodeAbiParameters([{ type: "address" }], [OWNER]));
  const h = keccak256(concatHex(["0xff", FACTORY, salt, keccak256(init)]));
  assert.equal(predictAccountAddress(FACTORY, OWNER, IMPL).toLowerCase(), ("0x" + h.slice(26)).toLowerCase());
  assert.notEqual(predictAccountAddress(FACTORY, OWNER, IMPL), predictAccountAddress(FACTORY, ATTACKER, IMPL));
});

test("attack (RT-6): a lying RPC names its own address as the CoW vault relayer, the spot approve's spender → refused; only the pinned relayer is ever returned", async () => {
  const lying = { ...implClient(IMPL), async readContract() { return ATTACKER; } } as ReadClient;
  assert.equal(await readVaultRelayer(lying), null, "a relayer the RPC made up is refused");
  const honest = { ...implClient(IMPL), async readContract() { return COW_PROTOCOL.vaultRelayer.toLowerCase(); } } as ReadClient;
  assert.equal(await readVaultRelayer(honest), COW_PROTOCOL.vaultRelayer, "the pinned address, when the chain agrees");
  const down = { ...implClient(IMPL), async readContract() { throw new Error("rpc down"); } } as ReadClient;
  assert.equal(await readVaultRelayer(down), null, "no cross-check, no spender");
});

test("attack: build an unwind with no swap quote (the old minOut-of-1 path) → refused at encode time", () => {
  assert.throws(() => encodeUnwindWrite({ account: ACCOUNT, positionIds: [1n], collateral: "cbBTC", deployment: LIVE, deadline: 1, bandToleranceBps: 100 } as never, { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }), /quoted/);
});

test("attack (RT-4): type more decimals than the token has, so the screen says one amount and the permit another → the screen names the amount signed", () => {
  const i = input({ collateralAmount: "0.123456789" });
  const plan = buildOpenPlan(i);
  const permit = plan.find((c) => c.kind === "permit-signature")!;
  assert.match(permit.title, /exactly 0\.12345678 cbBTC/);
  assert.doesNotMatch(JSON.stringify(plan), /0\.123456789/);
});

test("attack: an lp plan with its pool id stripped, hoping the router picks a default → refused", () => {
  assert.throws(() => buildOpenPlan(input({ enginePoolId: undefined })), /engine pool id/);
});

test("attack: a collateral amount above uint256 → cannot be encoded into a transaction", () => {
  const i = input({ collateralAmount: "9".repeat(80) });
  assert.throws(() => encodeOpenWrite(i, { nonce: 1n, deadline: 1n, signature: SIG }, { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n }));
});
