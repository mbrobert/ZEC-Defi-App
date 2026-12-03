/**
 * RT-20261126-23 — nothing ties the health factor (HF) the user is shown to the HF the open lands at.
 *
 * Attacker: a lying or compromised browser RPC (remote procedure call endpoint, NEXT_PUBLIC_BASE_RPC_URL) that
 * answers AaveOracle.getAssetPrice(cbBTC) 24% high. With no attacker, the same happens from a stale read: the
 * price falls between Review and the open landing (the deadline allows 20 minutes).
 *
 * The borrow is a fixed USDC amount sized from the browser's price read (math.ts planLoan); the open call
 * (StrategyRouter.openBorrowOnly / openLeveragedLp) carries no user minimum HF, and the chain refuses only
 * under the registry floor (1.25). So a "Sheltered 1.55" choice — which asks no acknowledgment — lands at
 * about 1.25 on the chain's own price, and liquidates on a ~20% fall instead of the 35.5% the screen named.
 *
 * Passing = the attack fails: the signed open binds the HF shown on Review (a minimum entry HF the chain
 * checks), and runOpen refuses before any prompt when the price has moved under the planned one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, type Hex } from "viem";
import { BASE_TOKENS, CHAIN_ID, ENTRY_HF_FLOOR } from "@zyo/shared";
import { ACCOUNT_ABI, FACTORY_ABI, ROUTER_ABI } from "../lib/abi/oilskin";
import { DEMO_MARKET, demoGate, demoForecast } from "../lib/demo";
import { defaultWizardState, deriveReview, needsHfAcknowledgment, type WizardState } from "../lib/wizard";
import { buildOpenPlan, encodeOpenWrite, DEMO_DEPLOYMENT, type Deployment, type OpenPlanInput, type WriteSpec } from "../lib/plan";
import { runOpen, type RunContext, type StepEvent } from "../lib/execute";

const OWNER = "0x1111111111111111111111111111111111111111" as const;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false, keeper: "0x9999999999999999999999999999999999999999" };
const SIG = ("0x" + "cd".repeat(65)) as Hex;
const HASH = ("0x" + "11".repeat(32)) as Hex;
const SHOWN_HF = 1.55;

const HONEST_PRICE = DEMO_MARKET.reserves.cbBTC!.priceUsd; // what the chain's own oracle says
const LT_BPS = DEMO_MARKET.reserves.cbBTC!.liquidationThresholdBps;

function marketAt(priceUsd: number) {
  const m = structuredClone(DEMO_MARKET);
  m.source = "live";
  m.reserves.cbBTC!.priceUsd = priceUsd;
  return m;
}

function reviewAt(priceUsd: number) {
  const st: WizardState = { ...defaultWizardState("cbBTC"), amount: "1", entryHf: SHOWN_HF, strategy: { kind: "hold" }, acknowledged: true };
  const d = deriveReview(st, marketAt(priceUsd), demoGate(), demoForecast());
  assert.ok(d, "review derives");
  return d!;
}

function openInputFor(borrowUsdc: number, entryHf: number): OpenPlanInput {
  return {
    owner: OWNER,
    strategy: "hold",
    accountDeployed: false,
    predictedAccount: ACCOUNT,
    collateral: "cbBTC",
    collateralAmount: "1",
    borrowUsdc,
    lpParams: { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
    deployment: LIVE,
    deadline: 1_800_000_000,
    bandToleranceBps: 100,
    keeperProtection: false,
    entryHf,
  };
}

/** The router call inside the factory wrapper, decoded with the generated ABI. */
function decodeOpenParams(spec: WriteSpec): Record<string, unknown> {
  const outer = decodeFunctionData({ abi: spec.functionName === "createAccountAndExec" ? FACTORY_ABI : ACCOUNT_ABI, data: spec.data });
  const calls = outer.args![0] as readonly { data: Hex }[];
  const inner = decodeFunctionData({ abi: ROUTER_ABI, data: calls[0]!.data });
  assert.equal(inner.functionName, "openBorrowOnly");
  return inner.args![0] as Record<string, unknown>;
}

/** HF the chain measures: collateral at the chain's price × LT ÷ debt (Aave's identity, USDC at $1). */
function landedHf(borrowAtomic: bigint, chainPriceUsd: number): number {
  return (1 * chainPriceUsd * LT_BPS) / 10_000 / (Number(borrowAtomic) / 1e6);
}

function findMinHfField(params: Record<string, unknown>): bigint | null {
  for (const [k, v] of Object.entries(params)) if (/hf|health/i.test(k) && typeof v === "bigint") return v;
  return null;
}

test("control: with an honest price read, the 1.55 the user is shown is the HF the open lands at", () => {
  const d = reviewAt(HONEST_PRICE);
  assert.deepEqual(d.problems, []);
  const spec = encodeOpenWrite(openInputFor(d.loan.borrowUsdc, d.loan.entryHf), { nonce: 1n, deadline: 1_800_000_000n, signature: SIG }, { minSqrtPriceX96: 1n, maxSqrtPriceX96: 1n });
  const p = decodeOpenParams(spec);
  const hf = landedHf(p.borrowAmount as bigint, HONEST_PRICE);
  assert.ok(Math.abs(hf - SHOWN_HF) < 0.001, `honest landing ${hf}`);
});

test("RT-20261126-23: a 24%-high price from the browser RPC must not open a 'Sheltered 1.55' position at the floor", () => {
  const d = reviewAt(HONEST_PRICE * 1.24);
  // What the user sees: Sheltered, no acknowledgment asked, nothing blocking the button.
  assert.deepEqual(d.problems, [], "Review shows no problem");
  assert.equal(needsHfAcknowledgment(d.loan.entryHf), false, "no sub-Sheltered acknowledgment asked");
  assert.equal(d.loan.entryHf, SHOWN_HF);
  assert.ok(Math.abs(d.loan.liquidationDropPct - 35.48) < 0.1, `screen names a ${d.loan.liquidationDropPct}% drawdown`);

  const input = openInputFor(d.loan.borrowUsdc, d.loan.entryHf);
  const plan = buildOpenPlan(input);
  assert.ok(plan.find((c) => c.kind === "open")?.encodable, "the open is signable");
  const p = decodeOpenParams(encodeOpenWrite(input, { nonce: 1n, deadline: 1_800_000_000n, signature: SIG }, { minSqrtPriceX96: 1n, maxSqrtPriceX96: 1n }));
  const hf = landedHf(p.borrowAmount as bigint, HONEST_PRICE);
  // The chain's only check (StrategyRouter._supplyAndBorrow: healthFactor < entryHfFloorWad reverts) passes.
  assert.ok(hf >= ENTRY_HF_FLOOR, `landed ${hf.toFixed(4)} clears the registry floor ${ENTRY_HF_FLOOR}, so the router accepts it`);
  assert.ok(hf < SHOWN_HF / 1.2, `landed ${hf.toFixed(4)} — far under the 1.55 shown`);

  // SAFE OUTCOME: the signed open carries a minimum entry HF bound to what Review showed, so the chain refuses.
  const minHf = findMinHfField(p);
  assert.ok(
    minHf !== null && minHf >= (BigInt(Math.round(SHOWN_HF * 0.99 * 1e6)) * 10n ** 12n),
    `ATTACK WORKS: openBorrowOnly params [${Object.keys(p).join(", ")}] carry no minimum entry HF — the user saw HF 1.55 (35.5% to liquidation, no acknowledgment) and the open lands at ${hf.toFixed(3)} (${((1 - 1 / hf) * 100).toFixed(1)}% to liquidation), accepted by the floor-only check`,
  );
});

// ---- staleness, no attacker: runOpen re-reads nothing that sizes the borrow -------------------------------

function fakeCtx(cbBtcOracle8dp: bigint) {
  const writes: WriteSpec[] = [];
  const signed: unknown[] = [];
  const CBBTC = BASE_TOKENS.cbBTC.address.toLowerCase();
  const USDC = BASE_TOKENS.USDC.address.toLowerCase();
  const read = {
    multicall: async () => {
      throw new Error("no multicall in this fake");
    },
    readContract: async (a: { functionName: string; args?: readonly unknown[] }) => {
      switch (a.functionName) {
        case "venueOf":
          return "0x00000000000000000000000000000000000a4e01";
        case "allowance":
          return 2n ** 255n;
        case "getAssetPrice": {
          const t = String(a.args?.[0] ?? "").toLowerCase();
          if (t === CBBTC) return cbBtcOracle8dp;
          if (t === USDC) return 100_000_000n;
          throw new Error("oracle unreadable");
        }
        case "getReserveConfigurationData": // decimals, ltv, lt, bonus, reserveFactor, collateral, borrow, stable, active, frozen
          return [8n, 7300n, BigInt(LT_BPS), 10750n, 5000n, true, true, false, true, false];
        default:
          throw new Error(`unexpected read ${a.functionName}`);
      }
    },
    getCode: async () => "0x6080" as const, // unguarded venue
  };
  const ctx: RunContext = {
    wallet: {
      chainId: CHAIN_ID,
      writeContract: async (spec) => {
        writes.push(spec);
        return HASH;
      },
      signTypedData: async (td) => {
        signed.push(td);
        return SIG;
      },
      waitForReceipt: async () => ({ status: "success" }),
    },
    read: read as never,
    gas: { estimateGas: async () => 500_000n, getGasPrice: async () => 10_000_000n, getBalance: async () => 10n ** 16n },
    owner: OWNER,
    ethPriceUsd: 2453.45,
    nowSeconds: () => 1_700_000_000,
  };
  return { ctx, writes, signed };
}

test("RT-20261126-23 (stale): the price fell 10% since Review — runOpen must refuse before the wallet is asked", async () => {
  const d = reviewAt(HONEST_PRICE);
  const input = openInputFor(d.loan.borrowUsdc, d.loan.entryHf);
  const fell = BigInt(Math.round(HONEST_PRICE * 0.9 * 1e8)); // the chain's oracle at sign time
  const { ctx, writes, signed } = fakeCtx(fell);
  const events: StepEvent[] = [];
  await runOpen(ctx, input, buildOpenPlan(input), (e) => events.push(e));
  const open = writes.find((w) => w.functionName === "createAccountAndExec");
  const hfThen = open ? landedHf(decodeOpenParams(open).borrowAmount as bigint, HONEST_PRICE * 0.9) : null;
  assert.ok(
    signed.length === 0 && !open && events.some((e) => e.type === "blocked"),
    `ATTACK WORKS: runOpen signed the permit (${signed.length}) and sent the open (${open ? "yes" : "no"}) at the borrow sized for 1.55; on the chain's price it lands at ${hfThen?.toFixed(3)} with no acknowledgment. Events: ${events.map((e) => e.type).join(",")}`,
  );
});
