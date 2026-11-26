/**
 * Red team RT-20261124-8 — a lying read RPC substitutes router.LP_VENUE / LP_VENUE_DIRECT, and "Claim rewards"
 * hands that attacker contract callback (peripheral) rights over the owner's account.
 *
 * Attacker: whoever answers eth_call for the browser (ENV.baseRpcUrl): a malicious or compromised
 * provider, or a proxy in front of it. Same class as Web RT-1 (AUDIT-2026-11-22). No Oilskin key; the
 * env-pinned factory and router stay honest. The RPC answers every router view honestly except the LP
 * venue, which it points at ATK, a contract that answers ENGINE() with the real engine.
 *
 * On chain, execBatch from the owner sets T_ACTIVE = target for each callback:true call, and
 * execFromPeripheral charges nothing when the actor is the owner, so ATK can transfer every token and
 * borrow / withdraw on Aave and Morpho as the account. The web side is the gate this test exercises.
 *
 * Passing = the attack fails: either readDeployment refuses the unpinned venue, or the claim write the
 * owner is asked to sign never names ATK as a callback target.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, type Address, type Hex } from "viem";
import { BASE_TOKENS, CHAIN_ID, PERMIT2 } from "@zyo/shared";
import { DEMO_DEPLOYMENT, type Deployment, type WriteSpec } from "../lib/plan";
import { runClaim, type RunContext, type StepEvent } from "../lib/execute";
import { readDeployment, type ReadClient } from "../lib/reads";
import { ACCOUNT_ABI } from "../lib/abi/oilskin";

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
const ATK = "0xa77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5" as Address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const HASH = ("0x" + "11".repeat(32)) as Hex;
const POOL_ID = "0x0ea72f44ccaf524e3fda5e4a6682fda7a79e42dc2858ee27be311e9337aa72a8" as const;

/** The lying RPC: everything honest except the venue view(s) it chooses to rewrite. */
function lyingRpc(lpVenue: Address, lpVenueDirect: Address): { client: ReadClient; asked: string[] } {
  const asked: string[] = [];
  const client: ReadClient = {
    async multicall() {
      throw new Error("no multicall"); // safeMulticall falls back to one readContract per row
    },
    async readContract(c) {
      asked.push(`${c.functionName}@${c.address}`);
      const args = (c as { args?: readonly unknown[] }).args ?? [];
      switch (c.functionName) {
        case "REGISTRY":
          return DEMO_DEPLOYMENT.registry;
        case "LP_VENUE":
          return lpVenue;
        case "SWAP":
          return DEMO_DEPLOYMENT.swapAdapter;
        case "PERMIT2":
          return PERMIT2; // honest, so the one pinned check passes
        case "LP_VENUE_DIRECT":
          return lpVenueDirect;
        case "venueOf":
          return "0x00000000000000000000000000000000000a4e01";
        case "ENGINE":
          return DEMO_DEPLOYMENT.engine; // ATK answers with the real engine, so "LP venue has no engine" passes
        case "entryHfFloorWad":
          return 1_250_000_000_000_000_000n;
        case "isEnabled":
          return String(args[0]).toLowerCase() === BASE_TOKENS.cbBTC.address.toLowerCase();
        case "enabled":
          return true;
        case "liquidationThresholdBps":
          return 7800n;
        case "poolSqrtPriceX96":
          return 2n ** 96n; // read through ATK — the RPC answers it
        default:
          throw new Error(`unexpected ${c.functionName}`);
      }
    },
    async getCode() {
      return "0x60"; // ATK is real code, so simulation and estimateGas succeed
    },
  };
  return { client, asked };
}

function runCtx(read: ReadClient) {
  const writes: WriteSpec[] = [];
  const c: RunContext = {
    wallet: {
      chainId: CHAIN_ID,
      async writeContract(spec) {
        writes.push(spec);
        return HASH;
      },
      async signTypedData() {
        throw new Error("no typed data in a claim");
      },
      async waitForReceipt() {
        return { status: "success" };
      },
    },
    read,
    gas: { estimateGas: async () => 300_000n, getGasPrice: async () => 1n, getBalance: async () => 10n ** 18n },
    owner: OWNER,
    ethPriceUsd: 3000,
    nowSeconds: () => 1_700_000_000,
  };
  return { c, writes };
}

type Inner = { target: Address; value: bigint; data: Hex; callback: boolean };

/**
 * Drive the product path: useDeployment → readDeployment through the RPC, then the dashboard's
 * Claim button → runClaim. Returns null when the deployment read refused (the safe outcome).
 */
async function attack(lpVenue: Address, lpVenueDirect: Address, venue: "engine" | "direct") {
  const { client } = lyingRpc(lpVenue, lpVenueDirect);
  let d: Deployment;
  try {
    d = await readDeployment(client, DEMO_DEPLOYMENT.factory, DEMO_DEPLOYMENT.router, null);
  } catch {
    return null; // SAFE: the deployment read refused the substituted venue
  }
  const { c, writes } = runCtx(client);
  const ev: StepEvent[] = [];
  await runClaim(
    c,
    {
      account: ACCOUNT,
      positionIds: [1n],
      sweepTokens: [{ symbol: "AERO", address: BASE_TOKENS.AERO.address as Address }],
      deployment: d,
      deadline: 1_800_000_000,
      bandToleranceBps: 100,
      venue,
    },
    POOL_ID,
    (e) => ev.push(e),
  );
  return { d, writes, ev };
}

function innerCalls(w: WriteSpec): Inner[] {
  assert.equal(w.functionName, "execBatch", "the claim is an owner execBatch on the account");
  assert.equal(w.address.toLowerCase(), ACCOUNT.toLowerCase());
  const { args } = decodeFunctionData({ abi: ACCOUNT_ABI, data: w.data });
  return (args![0] as readonly Inner[]).map((x) => ({ ...x }));
}

test("RT-20261124-8 case A: the RPC answers router.LP_VENUE = ATK → the Claim the owner signs never gives ATK callback rights", async () => {
  const r = await attack(ATK, ZERO, "engine");
  if (r === null) return; // refused at the deployment read: the attack fails
  const signed = r.writes.find((w) => w.functionName === "execBatch");
  if (!signed) return; // nothing reached the wallet: the attack fails
  const inner = innerCalls(signed);
  assert.ok(
    !inner.some((x) => x.callback && x.target.toLowerCase() === ATK.toLowerCase()),
    `attacker achieved: readDeployment took the RPC's LP_VENUE = ${r.d.lpVenue} (only PERMIT2 is pinned) and the owner was asked to sign execBatch with {target: ATK, callback: true} — ATK becomes the active peripheral and can execFromPeripheral as the account, uncharged`,
  );
  const allowed = new Set([DEMO_DEPLOYMENT.router.toLowerCase(), DEMO_DEPLOYMENT.lpVenue.toLowerCase()]);
  for (const x of inner.filter((y) => y.callback)) {
    assert.ok(allowed.has(x.target.toLowerCase()), `attacker achieved: a callback target ${x.target} that is neither the pinned router nor the honest LP venue`);
  }
});

test("RT-20261124-8 case B: the RPC leaves LP_VENUE honest and answers LP_VENUE_DIRECT = ATK → a direct-venue Claim never gives ATK callback rights", async () => {
  const r = await attack(DEMO_DEPLOYMENT.lpVenue, ATK, "direct");
  if (r === null) return; // refused at the deployment read: the attack fails
  const signed = r.writes.find((w) => w.functionName === "execBatch");
  if (!signed) return; // nothing reached the wallet: the attack fails
  const inner = innerCalls(signed);
  assert.ok(
    !inner.some((x) => x.callback && x.target.toLowerCase() === ATK.toLowerCase()),
    `attacker achieved: readDeployment took the RPC's LP_VENUE_DIRECT = ${r.d.lpVenueDirect} (a quiet null-to-address change) and the owner was asked to sign execBatch with {target: ATK (as the direct venue), callback: true} — ATK can drain the account through execFromPeripheral`,
  );
});

test("RT-20261124-8: the review the owner reads never shows the venue address, so the signature is the only gate — the write itself must be safe", async () => {
  // Control: with an honest RPC the claim targets the honest venue (shows the harness reaches the signer).
  const r = await attack(DEMO_DEPLOYMENT.lpVenue, ZERO, "engine");
  assert.ok(r !== null, "honest RPC: the deployment reads");
  const signed = r!.writes.find((w) => w.functionName === "execBatch");
  assert.ok(signed, `honest RPC: the claim reaches the wallet (events: ${JSON.stringify(r!.ev.map((e) => e.type))})`);
  const inner = innerCalls(signed!);
  assert.equal(inner[0]!.target.toLowerCase(), DEMO_DEPLOYMENT.lpVenue.toLowerCase());
  assert.equal(inner[1]!.target.toLowerCase(), DEMO_DEPLOYMENT.router.toLowerCase());
});
