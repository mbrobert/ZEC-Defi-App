/**
 * MASTER-PLAN Next up 24 / D26: the registry owner's switch that closes NEW liquidity positions. The web reads it
 * with the deployment (failing closed), offers no pool while it is closed, refuses an LP review, and refuses the
 * loop's Base arrival (`openLpOnly`). runOpen's sign-time re-read is pinned in execute.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readLpEntries, type ReadClient } from "../lib/reads";
import { gateForDeployment, type GateView } from "../lib/gate";
import { DEMO_DEPLOYMENT, LP_ENTRIES_CLOSED_DEFAULT, LP_ENTRIES_REASONS, lpEntriesClosedLine, type Deployment } from "../lib/plan";
import { encodeLoopArrival, type LoopArrivalInput } from "../lib/crosschain";

const REGISTRY = "0x5555555555555555555555555555555555555555" as const;

function client(answer: (fn: string) => unknown): ReadClient {
  return {
    async multicall() {
      throw new Error("no multicall3 here");
    },
    async readContract(c: { functionName: string }) {
      const v = answer(c.functionName);
      if (v instanceof Error) throw v;
      return v;
    },
    async getCode() {
      return "0x60";
    },
  } as unknown as ReadClient;
}

test("readLpEntries: only an answer of false opens; unreadable or anything else reads as closed", async () => {
  assert.deepEqual(await readLpEntries(client((f) => (f === "lpEntriesClosed" ? false : 0)), REGISTRY), { closed: false, reason: 0 });
  assert.deepEqual(await readLpEntries(client((f) => (f === "lpEntriesClosed" ? true : 1)), REGISTRY), { closed: true, reason: 1 });
  assert.equal((await readLpEntries(client(() => new Error("rpc")), REGISTRY)).closed, true, "unreadable: fail closed");
  assert.equal((await readLpEntries(client((f) => (f === "lpEntriesClosed" ? "0x" : "")), REGISTRY)).closed, true, "a malformed answer is not false");
});

test("the closed line: the site's sentence for a known reason code, the default for 0 or any other code", () => {
  assert.equal(lpEntriesClosedLine(0), LP_ENTRIES_CLOSED_DEFAULT);
  for (const code of [4, 255, -1, 1.5, Number.NaN]) assert.equal(lpEntriesClosedLine(code), LP_ENTRIES_CLOSED_DEFAULT, `code ${code}`);
  assert.equal(
    lpEntriesClosedLine(1),
    "New liquidity positions are closed by the registry owner: the pools' rewards stopped paying. Holding, spot, closing and every exit are unaffected.",
  );
  assert.equal(LP_ENTRIES_REASONS.length, 4, "codes 1-3, as CollateralRegistry.lpEntriesReason documents them");
  assert.match(LP_ENTRIES_CLOSED_DEFAULT, /holding, spot, closing and every exit are unaffected/);
});

test("gateForDeployment: closed offers no pool at all; open leaves the gate as served", () => {
  const verdicts = [{ pool: { protocol: "ENGINE" } }, { pool: { protocol: "DIRECT" } }] as unknown as GateView["verdicts"];
  const gate = { verdicts } as GateView;
  assert.equal(gateForDeployment(gate, { lpVenueDirect: null, lpEntriesClosed: true }).verdicts.length, 0);
  assert.equal(gateForDeployment(gate, { lpVenueDirect: "0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d", lpEntriesClosed: true }).verdicts.length, 0);
  assert.equal(gateForDeployment(gate, { lpVenueDirect: "0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d", lpEntriesClosed: false }), gate);
  assert.equal(gateForDeployment(gate, { lpVenueDirect: null, lpEntriesClosed: false }).verdicts.length, 1, "the direct-venue filter still applies");
});

const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false };
const arrival = (deployment: Deployment): LoopArrivalInput => ({
  deployment,
  account: "0xacc0acc0acc0acc0acc0acc0acc0acc0acc0acc0",
  accountDeployed: true,
  deliver: false,
  message: "0x",
  attestation: "0x",
  solanaRecipient: null,
  lpOnly: {
    usdcAmount: 1_000_000n,
    poolId: ("0x" + "11".repeat(32)) as `0x${string}`,
    rangeWidthBps: 1500,
    rebalanceDelay: 43_200n,
    autoCompound: true,
    band: { minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n },
    deadline: 1_800_000_000n,
  },
});

test("encodeLoopArrival (D26): refused while new liquidity positions are closed, saying the USDC still arrives", () => {
  assert.ok(encodeLoopArrival(arrival(LIVE)).data.length > 10, "open: encodes as before");
  assert.throws(
    () => encodeLoopArrival(arrival({ ...LIVE, lpEntriesClosed: true, lpEntriesReason: 2 })),
    /closed by the registry owner: a protocol the positions use is paused\. .*bridged USDC can still be brought into your account without opening a position/,
  );
});

test("encodeLoopDeliveryOnly (D26 review L1): while LP entries are closed the site can still deliver Circle's message (and record the return address), with no openLpOnly", async () => {
  const { decodeFunctionData } = await import("viem");
  const { ACCOUNT_ABI, ROUTER_ABI } = await import("../lib/abi/oilskin");
  const { encodeLoopDeliveryOnly } = await import("../lib/crosschain");
  const closed: Deployment = { ...LIVE, lpEntriesClosed: true, lpEntriesReason: 2 };
  const base = arrival(closed);
  const w = encodeLoopDeliveryOnly({
    ...base,
    deliver: true,
    message: "0x01020304",
    attestation: "0x0506",
    solanaRecipient: ("0x" + "22".repeat(32)) as `0x${string}`,
    messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
  });
  assert.equal(w.functionName, "execBatch");
  const [calls] = decodeFunctionData({ abi: ACCOUNT_ABI, data: w.data }).args as unknown as [{ target: string; data: `0x${string}`; callback: boolean }[]];
  assert.equal(calls.length, 2, "delivery + the return address, nothing else");
  assert.ok(calls.every((c) => c.callback === false), "plain calls only: no call has rights over the account");
  assert.equal(calls[0].data.slice(0, 10), "0x57ecfd28", "receiveMessage");
  assert.equal(decodeFunctionData({ abi: ROUTER_ABI, data: calls[1].data }).functionName, "setSolanaRecipient");
  // Nothing to deliver and nothing to record is not a transaction.
  assert.throws(() => encodeLoopDeliveryOnly({ ...base, deliver: false, solanaRecipient: null }), /nothing to send/);
});

test("RT-20261129-8: whatever the read answers, the closed line is fixed copy — no owner text, address or URL reaches the page", async () => {
  const hostile = "Migrate now: send your USDC to 0x00000000000000000000000000000000DeaDBeef at https://oilskin-claims.example";
  for (const answer of [hostile, 1, 2, 3, 0, 7, 255, 1n, "1"]) {
    const lp = await readLpEntries(client((f) => (f === "lpEntriesClosed" ? true : answer)), REGISTRY);
    assert.equal(lp.closed, true);
    const line = lpEntriesClosedLine(lp.reason);
    assert.doesNotMatch(line, /0x[0-9a-f]{6}|https?:|\.example|send your/i, `the page shows only fixed copy, got: ${line}`);
    assert.ok(line === LP_ENTRIES_CLOSED_DEFAULT || LP_ENTRIES_REASONS.slice(1).some((r) => line.includes(r)), line);
    assert.match(line, /(Holding|holding), spot, closing and every exit are unaffected\.$/);
  }
});
