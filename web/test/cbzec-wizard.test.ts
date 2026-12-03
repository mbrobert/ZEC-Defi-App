/**
 * The Base cbZEC wizard's gates (MASTER-PLAN Next up 1, P4): what the Review step refuses, what the open plan refuses,
 * what `runOpen` re-checks before any wallet prompt, and the grant's cbZEC price (founder answers b, d, e, g, h and
 * the registry switch, 2026-11-24/27). The lane read itself is tested in cbzec.test.ts; the sizing in
 * cbzec-sizing.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData } from "viem";
import { BASE_TOKENS, type B20ProbeVerdict } from "@zyo/shared";
import { DEMO_MARKET, demoGate } from "../lib/demo";
import { cbZecOpenProblems, marketForCollateral, readCbZecLane, type CbZecLane } from "../lib/cbzec";
import { defaultWizardState, deriveReview, type CbZecReviewInput } from "../lib/wizard";
import { buildOpenPlan, encodeOpenWrite, openBorrowAtomic, type Deployment, type OpenPlanInput } from "../lib/plan";
import { cbZecCapNeeded, cbZecGrantPriceUsd, cbZecSignTimeRefusal, runOpen, type RunContext } from "../lib/execute";
import { ROUTER_ABI, ACCOUNT_ABI } from "../lib/abi/oilskin";
import { CHAIN_ID } from "../lib/chain";
import { ACCOUNT, PINS, PRICE_1E36, REGISTRY, chain, sqrtPriceX96ForUsdPerCbZec as sqrtFor } from "./support/cbzecChain";

const FLOOR_WAD = 1_250_000_000_000_000_000n;
const CLEAR: B20ProbeVerdict = { multiplierRatio: 1, multiplierWad: 10n ** 18n, sentence: "Not blocked now.", status: "clear" };

async function openLane(over: Record<string, unknown> = {}): Promise<CbZecLane> {
  return readCbZecLane(chain(over).client, { registry: REGISTRY, pins: PINS, account: ACCOUNT });
}
const cbzecState = (over: Partial<ReturnType<typeof defaultWizardState>> = {}) => ({
  ...defaultWizardState("cbBTC"),
  collateral: "cbZEC" as const,
  amount: "1",
  entryHf: 1.25,
  hfAcknowledged: true,
  strategy: { kind: "hold" as const },
  ...over,
});
async function review(over: { state?: Partial<ReturnType<typeof defaultWizardState>>; cb?: Partial<CbZecReviewInput>; lane?: CbZecLane } = {}) {
  const lane = over.lane ?? (await openLane());
  const market = marketForCollateral(DEMO_MARKET, "cbZEC", lane);
  const input: CbZecReviewInput = { lane, registryEnabled: true, b20: [CLEAR, CLEAR], floorWad: FLOOR_WAD, ...over.cb };
  return deriveReview(cbzecState(over.state), market, demoGate(), null, 1.25, null, input);
}

test("cbZEC review: an open lane, the registry switched on and a clear B20 check — no problems, the borrow in base units", async () => {
  const d = await review();
  assert.ok(d);
  assert.deepEqual(d.problems, []);
  // 1 cbZEC at 745.73894, LLTV 62.5 %, floor 1.25 → 372.869470 × 0.987 (the 1.3 % cushion, Next up 89), less the
  // round-ups (cbzec-sizing.test.ts).
  assert.ok(d.borrowAtomic !== undefined && d.borrowAtomic > 368_000_000n && d.borrowAtomic < 368_023_000n);
  assert.equal(d.loan.borrowUsdc, Number(d.borrowAtomic) / 1e6, "the screen shows the base units it signs");
  assert.ok(d.loan.entryHf > 1.25, "the shown HF follows the sized borrow, at or above the floor");
  assert.ok(d.hfAfter !== undefined && d.hfAfter >= 1.25);
  assert.equal(d.liquidationThresholdBps, 6250, "priced on Morpho's LLTV, not an Aave threshold");
  assert.equal(d.borrowAprPct, 5, "the cbZEC market's own rate (borrowRateRay(cbZEC))");
});

test("cbZEC review: each gate refuses by name", async () => {
  const off = await review({ cb: { registryEnabled: false } });
  assert.ok(off?.problems.some((p) => /not switched on/.test(p)));
  const unknownSwitch = await review({ cb: { registryEnabled: undefined } });
  assert.ok(unknownSwitch?.problems.some((p) => /not switched on/.test(p)));

  const lp = await review({ state: { strategy: { kind: "lp", entry: demoGate().verdicts[0]! } } });
  assert.ok(lp?.problems.some((p) => /pool is not offered for cbZEC/.test(p)));

  const pending = await review({ cb: { b20: null } });
  assert.ok(pending?.problems.some((p) => /transfer check has not run/.test(p)));
  const blocked = await review({ cb: { b20: [{ ...CLEAR, status: "blocked", sentence: "The transfer from your wallet reverted." }] } });
  assert.ok(blocked?.problems.some((p) => /refused: The transfer from your wallet reverted/.test(p)));
  const unknown = await review({ cb: { b20: [CLEAR, { ...CLEAR, status: "unknown", sentence: "Not checked." }] } });
  assert.ok(unknown?.problems.some((p) => /could not be completed/.test(p)));
  const rebasing = await review({ cb: { b20: [{ ...CLEAR, multiplierWad: 10n ** 18n + 1n, multiplierRatio: 1 }] } });
  assert.ok(rebasing?.problems.some((p) => /multiplier other than 1/.test(p)));

  const noFloor = await review({ cb: { floorWad: undefined } });
  assert.ok(noFloor?.problems.some((p) => /floor was not read exactly/.test(p)));
  assert.equal(noFloor?.borrowAtomic, undefined);
});

test("cbZEC review: a shut lane leaves cbZEC unpriced (no bounds, no review), and the gate names why", async () => {
  const shut = await openLane({ "registry.venueOf": REGISTRY });
  assert.equal(shut.status, "shut");
  assert.equal(marketForCollateral(DEMO_MARKET, "cbZEC", shut).reserves.cbZEC, null);
  assert.equal(await review({ lane: shut }), null, "no cbZEC row → nothing to review");
  assert.ok(cbZecOpenProblems({ lane: shut, registryEnabled: true, b20: [CLEAR], strategy: "hold" }).some((p) => /not the venue this site has on record/.test(p)));
  // No lane input at all: cbZEC is refused, never sized on Aave's numbers.
  const lane = await openLane();
  const d = deriveReview(cbzecState(), marketForCollateral(DEMO_MARKET, "cbZEC", lane), demoGate(), null, 1.25, null, null);
  assert.ok(d?.problems.some((p) => /has not been read/.test(p)));
  assert.equal(d?.borrowAtomic, undefined);
});

test("cbZEC review: an unguarded or refusing entry check refuses; cbBTC and WETH are untouched by the cbZEC view", async () => {
  const lane = await openLane();
  assert.equal(lane.status, "open");
  if (lane.status !== "open") return;
  const unguarded = cbZecOpenProblems({ lane: { ...lane, entry: { kind: "unguarded", venue: lane.venue } }, registryEnabled: true, b20: [CLEAR], strategy: "hold" });
  assert.ok(unguarded.some((p) => /no price check/.test(p)));
  const refused = cbZecOpenProblems({ lane: { ...lane, entry: { kind: "refused", reason: "ZEC's price is stale." } as never }, registryEnabled: true, b20: [CLEAR], strategy: "hold" });
  assert.ok(refused.includes("ZEC's price is stale."));
  assert.equal(marketForCollateral(DEMO_MARKET, "cbBTC", lane), DEMO_MARKET);
  assert.equal(marketForCollateral(DEMO_MARKET, "WETH", lane), DEMO_MARKET);
  const cbBtc = deriveReview({ ...defaultWizardState("cbBTC"), strategy: { kind: "hold" } }, DEMO_MARKET, demoGate(), null, 1.25, null, null);
  assert.ok(cbBtc && cbBtc.borrowAtomic === undefined && !cbBtc.problems.some((p) => /cbZEC/.test(p)));
});

// ---- the plan ----

const DEPLOYMENT: Deployment = {
  factory: "0x1111111111111111111111111111111111111111",
  router: "0x3333333333333333333333333333333333333333",
  registry: REGISTRY,
  lpVenue: "0x4444444444444444444444444444444444444444",
  lpVenueDirect: null,
  aaveVenue: "0x6666666666666666666666666666666666666666",
  swapAdapter: "0x8888888888888888888888888888888888888888",
  engine: "0x9999999999999999999999999999999999999999",
  keeper: null,
  unsupportedVenues: [],
  registryEnabled: { cbBTC: true, WETH: true, cbZEC: true },
  entryHfFloor: 1.25,
  entryHfFloorWad: FLOOR_WAD,
  demo: false,
} as unknown as Deployment;

const planInput = (over: Partial<OpenPlanInput> = {}): OpenPlanInput => ({
  owner: "0x2222222222222222222222222222222222222223",
  strategy: "hold",
  accountDeployed: true,
  predictedAccount: ACCOUNT,
  collateral: "cbZEC",
  collateralAmount: "1",
  borrowUsdc: 371.004,
  borrowAtomic: 371_004_123n,
  lpParams: { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
  deployment: DEPLOYMENT,
  deadline: 1_900_000_000,
  bandToleranceBps: 50,
  keeperProtection: false,
  entryHf: 1.256,
  ...over,
});

test("cbZEC plan: the borrow encoded is the base units sized, never a float; unsized or LP cbZEC is refused", () => {
  assert.equal(openBorrowAtomic(planInput()), 371_004_123n);
  const { borrowAtomic: _omit, ...unsized } = planInput();
  assert.throws(() => openBorrowAtomic(unsized), /sized in base units/);
  assert.throws(() => buildOpenPlan(unsized), /sized in base units/);
  assert.throws(() => buildOpenPlan(planInput({ strategy: "lp", enginePoolId: `0x${"ab".repeat(32)}` })), /hold or spot only/);
  // cbBTC without the field keeps the float path.
  assert.equal(openBorrowAtomic({ collateral: "cbBTC", borrowUsdc: 1234.5678904 }), 1_234_567_890n);

  const calls = buildOpenPlan(planInput());
  const open = calls.find((c) => c.kind === "open")!;
  assert.ok(open.args.some((a) => a.name === "borrowAmount" && a.value.includes("371,004,123") === false && a.value.includes("(371004123 base units)")));
  assert.ok(/Morpho cbZEC\/USDC market/.test(open.plain), open.plain);
  assert.ok(!/supplies it to Aave/.test(open.plain));

  const w = encodeOpenWrite(planInput(), { nonce: 1n, deadline: 1_900_000_000n, signature: "0x" }, { minSqrtPriceX96: 1n, maxSqrtPriceX96: 1n });
  const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data: w.data });
  const inner = decodeFunctionData({ abi: ROUTER_ABI, data: (outer.args as readonly unknown[])[2] as `0x${string}` });
  assert.equal(inner.functionName, "openBorrowOnly");
  assert.equal((inner.args as readonly { borrowAmount: bigint }[])[0]!.borrowAmount, 371_004_123n);
});

// ---- runOpen's sign-time re-check ----

function ctxWith(over: Record<string, unknown>, b20: B20ProbeVerdict[] = [CLEAR, CLEAR]): RunContext & { prompts: string[] } {
  const prompts: string[] = [];
  const fail = (what: string) => async () => {
    prompts.push(what);
    throw new Error(`${what} must not be reached`);
  };
  return {
    prompts,
    wallet: { chainId: CHAIN_ID, writeContract: fail("write"), signTypedData: fail("sign"), waitForReceipt: fail("receipt") },
    read: chain(over).client,
    gas: {} as never,
    owner: "0x2222222222222222222222222222222222222223",
    ethPriceUsd: 3000,
    nowSeconds: () => 1_795_810_201,
    cbZec: { pins: PINS, probeB20: async () => b20 },
  } as never;
}

test("cbZEC runOpen: the lane, the switch, the B20 check and the fresh market are re-read before any prompt", async () => {
  const input = planInput({ borrowAtomic: 365_000_000n }); // under the fresh 368.02 at the floor, over the 360.66 after a 2 % fall
  assert.equal(await cbZecSignTimeRefusal(ctxWith({}), input, DEPLOYMENT), null, "honest chain, the reviewed borrow still fits");

  const switchedOff = await cbZecSignTimeRefusal(ctxWith({ "registry.isEnabled": false }), input, DEPLOYMENT);
  assert.ok(switchedOff && /not switched on/.test(switchedOff));

  const b20 = await cbZecSignTimeRefusal(ctxWith({}, [{ ...CLEAR, status: "blocked", sentence: "Refused." }]), input, DEPLOYMENT);
  assert.ok(b20 && /transfer check refused/.test(b20));

  // The price fell 2 % since the review: the reviewed borrow no longer fits at the floor with the margin.
  const fell = await cbZecSignTimeRefusal(ctxWith({ "venue.oraclePrice": (PRICE_1E36 * 98n) / 100n }), input, DEPLOYMENT);
  assert.ok(fell && /has moved since you reviewed/.test(fell), String(fell));

  const pending = await cbZecSignTimeRefusal(ctxWith({ "registry.pendingVenue": { venue: "0x0000000000000000000000000000000000000001", priceFeed: "0x0000000000000000000000000000000000000000", eta: 1n } }), input, DEPLOYMENT);
  assert.ok(pending && /waiting in the registry/.test(pending));

  const { borrowAtomic: _o, ...unsized } = input;
  assert.ok(/not sized in base units/.test((await cbZecSignTimeRefusal(ctxWith({}), unsized, DEPLOYMENT)) ?? ""));
  assert.ok(/cannot check/.test((await cbZecSignTimeRefusal({ ...ctxWith({}), cbZec: undefined }, input, DEPLOYMENT)) ?? ""));
});

test("runOpen: a suspect cbZEC lane (the pinned venue names another Morpho) refuses a cbBTC open too, before any prompt", async () => {
  const suspect = ctxWith({ "venue.MORPHO": "0x000000000000000000000000000000000000dEaD" });
  const cbBtc = planInput({ collateral: "cbBTC", borrowAtomic: undefined, borrowUsdc: 100 });
  const r = await cbZecSignTimeRefusal(suspect, cbBtc, DEPLOYMENT);
  assert.ok(r && /do not match the deployment/.test(r));
  // Honest lane: cbBTC is not held up by the cbZEC check.
  assert.equal(await cbZecSignTimeRefusal(ctxWith({}), cbBtc, DEPLOYMENT), null);

  const events: { type: string; reason?: string }[] = [];
  const out = await runOpen(suspect, planInput({ borrowAtomic: 365_000_000n }), buildOpenPlan(planInput({ borrowAtomic: 365_000_000n })), (e) => events.push(e as never));
  assert.equal(out, null);
  assert.ok(events.some((e) => e.type === "blocked" && /do not match the deployment/.test(e.reason ?? "")));
  assert.deepEqual(suspect.prompts, [], "no wallet prompt");
});

test("cbZEC grant price: the lower of Morpho's oracle and the Aero pool's live spot; either missing refuses", async () => {
  const p = await cbZecGrantPriceUsd(chain().client, { registry: REGISTRY, pins: PINS, zecUsd: 745.73894 });
  assert.ok(typeof p === "number" && Math.abs(p - 743.47) < 0.01, String(p)); // spot 743.47 < oracle 745.74
  const higherSpot = await cbZecGrantPriceUsd(chain({ "pool.slot0": [sqrtFor(760), 0, 0, 0, 0, true] }).client, { registry: REGISTRY, pins: PINS, zecUsd: 745.73894 });
  assert.ok(typeof higherSpot === "number" && Math.abs(higherSpot - 745.73894) < 1e-6, String(higherSpot));
  const noPool = await cbZecGrantPriceUsd(chain({ "pool.slot0": new Error("down") }).client, { registry: REGISTRY, pins: PINS, zecUsd: 745.73894 });
  assert.ok(noPool instanceof Error && /Aero USDC\/cbZEC pool/.test(noPool.message));
  const noLane = await cbZecGrantPriceUsd(chain({ "venue.oraclePrice": 0n }).client, { registry: REGISTRY, pins: PINS, zecUsd: 745.73894 });
  assert.ok(noLane instanceof Error && /market price could not be read/.test(noLane.message));
});


// ---- review of b9c207c: the findings that survived two refuters each ----

test("S1: a cbZEC top-up shows the WHOLE position's health factor and liquidation drop, and asks the Sheltered tick for it", async () => {
  // 100 cbZEC held with debt at HF 1.30 on the market; 10 more at a slider of 2.00.
  const maxPrior = ((((10_000_000_000n * PRICE_1E36) / 10n ** 36n) * 625_000_000_000_000_000n) / 10n ** 18n);
  const owedPrior = (maxPrior * 100n) / 130n;
  const TBA = 3_087_063_867_389n;
  const TBS = 3_046_659_289_337_916_574n;
  const sharesPrior = (owedPrior * (TBS + 10n ** 6n) + (TBA + 1n) - 1n) / (TBA + 1n);
  const lane = await openLane({ "morpho.position": [0n, sharesPrior, 10_000_000_000n], "venue.healthFactor": 1_300_000_000_000_000_000n });
  const d = await review({ lane, state: { amount: "10", entryHf: 2, hfAcknowledged: false } });
  assert.ok(d && d.hfAfter !== undefined);
  assert.ok(Math.abs(d.hfAfter - 1.343) < 0.005, String(d.hfAfter));
  assert.ok(Math.abs(d.loan.entryHf - d.hfAfter) < 1e-9, "the headline HF is the position's, not the slice's");
  assert.ok(Math.abs(d.loan.liquidationDropPct - (1 - 1 / d.hfAfter) * 100) < 0.01);
  assert.ok(d.problems.some((p) => /whole position/.test(p) && /Sheltered/.test(p)), d.problems.join(" | "));
  // Ticked: no problem left.
  const ticked = await review({ lane, state: { amount: "10", entryHf: 2, hfAcknowledged: true } });
  assert.deepEqual(ticked?.problems, []);
  // A first open (nothing held) is unchanged: the slider's HF, no extra tick at 2.00.
  const first = await review({ state: { amount: "10", entryHf: 2, hfAcknowledged: false } });
  assert.deepEqual(first?.problems, []);
  assert.ok(Math.abs((first?.loan.entryHf ?? 0) - 2) < 0.001);
});

test("G1: at sign time the market's free liquidity is checked against the REVIEWED borrow, not the floor's maximum", async () => {
  // 1 cbZEC: the floor allows ~371 USDC; the user reviewed 250; the market has 300 free.
  const input = planInput({ borrowAtomic: 250_000_000n });
  const liq = 3_606_824_640_991n - 3_087_063_867_389n; // the honest chain's free liquidity
  const thin = { "morpho.market": [3_087_063_867_389n + 300_000_000n, 3_564_351_999_964_586_930n, 3_087_063_867_389n, 3_046_659_289_337_916_574n, 1_795_810_061n, 0n] };
  assert.equal(await cbZecSignTimeRefusal(ctxWith(thin), input, DEPLOYMENT), null);
  const thinner = { "morpho.market": [3_087_063_867_389n + 200_000_000n, 3_564_351_999_964_586_930n, 3_087_063_867_389n, 3_046_659_289_337_916_574n, 1_795_810_061n, 0n] };
  const r = await cbZecSignTimeRefusal(ctxWith(thinner), input, DEPLOYMENT);
  assert.ok(r && /cannot fund/.test(r) && /200\.00 USDC/.test(r) && /250\.00/.test(r), String(r));
  assert.ok(liq > 0n);
});

test("G2: a cbZEC price is needed for the grant caps whenever cbZEC is chosen, held, or carried in the live grant", () => {
  const cbzec = BASE_TOKENS.cbZEC.address;
  assert.equal(cbZecCapNeeded({ collateral: "cbZEC", held: [], liveTokens: [] }), true);
  assert.equal(cbZecCapNeeded({ collateral: "cbBTC", held: ["cbBTC", "cbZEC"], liveTokens: [] }), true);
  assert.equal(cbZecCapNeeded({ collateral: "cbBTC", held: ["cbBTC"], liveTokens: [cbzec.toLowerCase() as `0x${string}`] }), true);
  assert.equal(cbZecCapNeeded({ collateral: "WETH", held: ["WETH"], liveTokens: [BASE_TOKENS.USDC.address] }), false);
});

test("S1 follow-up: a FIRST cbZEC open exposes no whole-position HF (Morpho's round-ups never ask a needless Sheltered tick)", async () => {
  for (const amount of ["0.01", "1", "3"]) {
    const d = await review({ state: { amount, entryHf: 1.55, hfAcknowledged: false } });
    assert.ok(d && d.hfAfter !== undefined && d.hfAfter < 1.55, "the venue's HF is a hair under the slider");
    assert.equal(d.positionHf, undefined, `nothing held, ${amount} cbZEC: no position HF for the Borrow step`);
    assert.deepEqual(d.problems, []);
  }
  // A real top-up still exposes it.
  const lane = await openLane({ "morpho.position": [0n, 10n ** 15n, 10_000_000_000n], "venue.healthFactor": 3n * 10n ** 18n });
  const top = await review({ lane, state: { amount: "1", entryHf: 1.55, hfAcknowledged: true } });
  assert.ok(top?.positionHf !== undefined && top.positionHf === top.hfAfter);
});

test("review of 3cb6ef4: a cbZEC top-up whose WHOLE position opens under 1.25 asks the second tick, and its text names the whole position", async () => {
  const { lowHfAcknowledgmentText } = await import("../lib/wizard");
  // 100 cbZEC held with debt at HF 1.18 on the market; 10 more at a slider of 2.00 → the whole position at ~1.2257.
  const maxPrior = (((10_000_000_000n * PRICE_1E36) / 10n ** 36n) * 625_000_000_000_000_000n) / 10n ** 18n;
  const owedPrior = (maxPrior * 100n) / 118n;
  const TBA = 3_087_063_867_389n;
  const TBS = 3_046_659_289_337_916_574n;
  const sharesPrior = (owedPrior * (TBS + 10n ** 6n) + (TBA + 1n) - 1n) / (TBA + 1n);
  const lane = await openLane({ "morpho.position": [0n, sharesPrior, 10_000_000_000n], "venue.healthFactor": 1_180_000_000_000_000_000n });
  const FLOOR_113 = 1_130_000_000_000_000_000n; // the registry's floor since Next up 89 (this file's helper defaults to 1.25)
  const d = await review({ lane, cb: { floorWad: FLOOR_113 }, state: { amount: "10", entryHf: 2, hfAcknowledged: true, lowHfAcknowledged: false } });
  assert.ok(d && d.positionHf !== undefined && d.positionHf < 1.25, String(d?.positionHf));
  assert.ok(d.problems.some((p) => /second acknowledgment/.test(p) && /whole position/.test(p)), d.problems.join(" | "));
  const ticked = await review({ lane, cb: { floorWad: FLOOR_113 }, state: { amount: "10", entryHf: 2, hfAcknowledged: true, lowHfAcknowledged: true } });
  assert.deepEqual(ticked?.problems, []);
  const text = lowHfAcknowledgmentText({ entryHf: d.positionHf!, collateral: "cbZEC", wholePosition: true });
  assert.match(text, /^With the cbZEC position this account already holds, the whole position opens at a health factor of 1\.2257/);
  assert.doesNotMatch(text, /I chose/);
});
