/**
 * Red team RT-20261126-7 — a failed receipt read AFTER the open was sent makes SignStep's
 * "Try again from where it stopped" re-run runOpen from step 1: a second Permit2 signature and a second
 * createAccountAndExec, i.e. a second leveraged position the user never asked for.
 *
 * Passing = the attack fails: once the open's hash has been emitted as "submitted", no path through the
 * Sign step (first press + the retry button it offers) asks for a second permit or sends a second open.
 *
 * The press loop below mirrors web/components/wizard/SignStep.tsx start(): `run(emit)` is called; a throw
 * (or a null result) leaves the step blocked and the button reads "Try again from where it stopped", which
 * calls the same run() again; a non-null result finishes the flow. /new's run (web/app/new/page.tsx) is
 * runOpen on the unchanged planInput, with waitForReceipt = publicClient.waitForTransactionReceipt, which
 * rejects on a transport error (HTTP 429/5xx after retries) or its 180 s timeout.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpRequestError, type Address, type Hex } from "viem";
import { CHAIN_ID } from "@zyo/shared";
import { buildOpenPlan, DEMO_DEPLOYMENT, permitTypedData, type Deployment, type OpenPlanInput, type WriteSpec } from "../lib/plan";
import { runOpen, type RunContext, type StepEvent } from "../lib/execute";
import type { ReadClient } from "../lib/reads";

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false };
const SIG = ("0x" + "cd".repeat(65)) as Hex;
const HASH = ("0x" + "11".repeat(32)) as Hex;

// Copied from web/test/redteam-signing.test.ts (local there, not exported).
const input = (over: Partial<OpenPlanInput> = {}): OpenPlanInput => ({
  owner: OWNER,
  strategy: "lp",
  accountDeployed: false,
  predictedAccount: ACCOUNT,
  collateral: "cbBTC",
  collateralAmount: "0.5",
  borrowUsdc: 15000,
  enginePoolId: undefined,
  poolLabel: "WETH/USDC",
  lpParams: { rangeWidthBps: 1500, rebalanceDelayHours: 12, autoCompoundEnabled: true },
  deployment: LIVE,
  deadline: 1_800_000_000,
  bandToleranceBps: 100,
  keeperProtection: true,
  ...over,
});

/** The first `failReceipts` receipt reads fail the way viem's waitForTransactionReceipt does; later ones succeed. */
function ctx(failReceipts: number) {
  const writes: WriteSpec[] = [];
  const typed: ReturnType<typeof permitTypedData>[] = [];
  let receiptCalls = 0;
  const read: ReadClient = {
    async multicall() {
      throw new Error("no multicall");
    },
    async readContract(c) {
      if (c.functionName === "poolSqrtPriceX96") return 2n ** 96n;
      // The first run's approve set an unlimited Permit2 allowance, so the retry asks for no approve.
      if (c.functionName === "allowance") return 2n ** 256n - 1n;
      if (c.functionName === "venueOf") return "0x00000000000000000000000000000000000a4e01";
      // RT-20261124-28 (setup): runOpen re-reads the registry's pending changes at sign time — none announced.
      if (c.functionName === "pendingVenue") return { venue: "0x0000000000000000000000000000000000000000", priceFeed: "0x0000000000000000000000000000000000000000", eta: 0n };
      if (c.functionName === "pendingPreviousVenueRemoval") return { venue: "0x0000000000000000000000000000000000000000", eta: 0n };
      throw new Error(`unexpected ${c.functionName}`);
    },
    async getCode() {
      return "0x60";
    },
  };
  const c: RunContext = {
    wallet: {
      chainId: CHAIN_ID,
      async writeContract(spec) {
        writes.push(spec);
        return HASH;
      },
      async signTypedData(td) {
        typed.push(td);
        return SIG;
      },
      async waitForReceipt() {
        receiptCalls++;
        if (receiptCalls <= failReceipts) {
          throw new HttpRequestError({ url: "https://mainnet.base.org", status: 429, details: "rate limited" });
        }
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

const isOpen = (w: WriteSpec) => w.functionName === "createAccountAndExec" || w.functionName === "execWithCallback";

/**
 * SignStep.start(), pressed until the flow finishes or `maxPresses` is reached. Returns what the user saw:
 * whether the retry button was offered after a press, and every event.
 */
async function pressUntilDone(c: RunContext, i: OpenPlanInput, maxPresses: number) {
  const ev: StepEvent[] = [];
  const emit = (e: StepEvent) => ev.push(e);
  let presses = 0;
  let retryOfferedAfterSubmit = false;
  let finished = false;
  while (presses < maxPresses && !finished) {
    presses++;
    const submittedBefore = ev.some((e) => e.type === "submitted" && isOpenStep(i, e.step));
    let res: { account: Address } | null = null;
    try {
      res = await runOpen(c, i, buildOpenPlan(i), emit);
    } catch {
      // SignStep: setBlocked(...) → the button reads "Try again from where it stopped"
    }
    if (res) finished = true;
    else {
      const submittedNow = ev.some((e) => e.type === "submitted" && isOpenStep(i, e.step));
      if (submittedBefore || submittedNow) retryOfferedAfterSubmit = true; // thrown or null: blocked, retry offered
    }
  }
  return { ev, presses, finished, retryOfferedAfterSubmit };
}

function isOpenStep(i: OpenPlanInput, step: number): boolean {
  return buildOpenPlan(i).some((p) => p.kind === "open" && p.step === step);
}

const HOLD = input({ strategy: "hold", keeperProtection: false });

test("control: the receipt read succeeds → one permit, one open, finished on the first press", async () => {
  const { c, writes, typed } = ctx(0);
  const r = await pressUntilDone(c, HOLD, 2);
  assert.equal(r.finished, true);
  assert.equal(r.presses, 1);
  assert.equal(writes.filter(isOpen).length, 1);
  assert.equal(typed.length, 1);
});

test("RT-20261126-7: the open is sent, its receipt read fails, the user presses 'Try again' → no second permit, no second open", async () => {
  const { c, writes, typed } = ctx(1);
  const r = await pressUntilDone(c, HOLD, 2);

  // The precondition the finding rests on: the first press DID send the open before the read failed.
  const firstOpenSubmitted = r.ev.findIndex((e) => e.type === "submitted" && isOpenStep(HOLD, e.step));
  assert.ok(firstOpenSubmitted >= 0, "rig: the first press must reach the open's 'submitted' event");

  assert.equal(
    writes.filter(isOpen).length,
    1,
    `DEFECT: 'Try again from where it stopped' sent the open (createAccountAndExec) ${writes.filter(isOpen).length} times — a second leveraged position of the same size, after the first was already submitted`,
  );
  assert.equal(
    typed.length,
    1,
    `DEFECT: the retry asked for ${typed.length} Permit2 signatures — a fresh permit for a second pull of the same collateral`,
  );
  assert.equal(
    r.retryOfferedAfterSubmit,
    false,
    "DEFECT: after the open was submitted, runOpen threw/returned null, so SignStep offered 'Try again from where it stopped', which restarts the flow from step 1",
  );
});
