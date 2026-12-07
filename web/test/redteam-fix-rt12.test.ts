/**
 * RT-20261203-12 (Low) — a cbZEC open skipped fd3af7f's sign-time block on an announced exit-list change.
 *
 * `runOpen` ran `readPendingListChange` only for collateral other than cbZEC. The cbZEC lane read checked
 * `pendingVenue` but never `pendingPreviousVenueRemoval`, so an announced removal of a previous cbZEC lending
 * contract did not stop a new open. Once applied, the removal changes `_exitVenues` and the keeper is refused
 * `KeeperAssetNotAllowed` until the owner re-allows — on a grant the open had just signed.
 *
 * What this proves: with a previous cbZEC venue whose removal is announced, `runOpen` blocks before any wallet
 * prompt with the same sentence the other collaterals get. Control: with no pending change it does not block on
 * this read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { B20ProbeVerdict } from "@zyo/shared";
import { buildOpenPlan, type Deployment, type OpenPlanInput } from "../lib/plan";
import { readPendingListChange } from "../lib/reads";
import { runOpen, type RunContext } from "../lib/execute";
import { CHAIN_ID } from "../lib/chain";
import { ACCOUNT, ATK, PINS, REGISTRY, ZERO, chain } from "./support/cbzecChain";
import { BASE_TOKENS } from "@zyo/shared";

const FLOOR_WAD = 1_250_000_000_000_000_000n;
const CLEAR: B20ProbeVerdict = { multiplierRatio: 1, multiplierWad: 10n ** 18n, sentence: "Not blocked now.", status: "clear" };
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
  borrowUsdc: 365,
  borrowAtomic: 365_000_000n,
  lpParams: { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
  deployment: DEPLOYMENT,
  deadline: 1_900_000_000,
  bandToleranceBps: 50,
  keeperProtection: false,
  entryHf: 1.256,
  ...over,
});

function ctxWith(over: Record<string, unknown>): RunContext & { prompts: string[] } {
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
    cbZec: { pins: PINS, probeB20: async () => [CLEAR, CLEAR] },
  } as never;
}

const NO_REMOVAL = { "registry.previousVenues": [ATK], "registry.pendingPreviousVenueRemoval": { venue: ZERO, eta: 0n } };
const REMOVAL = { "registry.previousVenues": [ATK], "registry.pendingPreviousVenueRemoval": { venue: ATK, eta: 1n } };

test("RT-20261203-12 control: no announced removal reads as no pending list change for cbZEC", async () => {
  assert.equal(await readPendingListChange(chain(NO_REMOVAL).client, REGISTRY, BASE_TOKENS.cbZEC.address as `0x${string}`), null);
});

test("RT-20261203-12: a cbZEC open blocks before any prompt while a previous venue's removal is announced", async () => {
  const ctx = ctxWith(REMOVAL);
  const input = planInput();
  const events: { type: string; reason?: string }[] = [];
  const out = await runOpen(ctx, input, buildOpenPlan(input), (e) => events.push(e as never));
  assert.equal(out, null);
  const blocked = events.find((e) => e.type === "blocked");
  assert.ok(blocked, JSON.stringify(events));
  assert.match(blocked.reason ?? "", /removal of one of this collateral's previous lending contracts is announced/);
  assert.deepEqual(ctx.prompts, [], "no wallet prompt");
});

test("RT-20261203-12 control: with no pending removal the cbZEC open passes this read", async () => {
  const ctx = ctxWith(NO_REMOVAL);
  const input = planInput();
  const events: { type: string; reason?: string }[] = [];
  await runOpen(ctx, input, buildOpenPlan(input), (e) => events.push(e as never));
  assert.ok(!events.some((e) => e.type === "blocked" && /previous lending contracts is announced/.test(e.reason ?? "")), JSON.stringify(events));
});
