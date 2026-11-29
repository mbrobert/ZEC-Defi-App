/**
 * RT-20261128-8 (Low) — the cbZEC lane opens on a guard whose peg, average window, grace period or sequencer feed
 * were never checked.
 *
 * `readCbZecLane` (web/lib/cbzec.ts, step 4) checks the guard's FEED, POOL and maxAge, and nothing else the guard
 * was built with. The founder's numbers for that guard are D21 (docs/MASTER-PLAN.md, the D21 row and the table
 * "The cbZEC guard's numbers (D18, D20)"): maxDeviationBps 300 bps, twapWindow 1,800 s, grace period 3,600 s after a
 * sequencer restart; the sequencer feed is Chainlink's Base L2 sequencer uptime feed
 * 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433 (docs/VERIFIED-BASE-FACTS.md Addendum 22;
 * contracts/script/Deploy.s.sol BaseAddresses.CHAINLINK_L2_SEQUENCER_UPTIME). Deploy.s.sol only range-checks the
 * env overrides, so a mis-set deploy (CBZEC_GUARD_PEG_BPS=9999, a one-second TWAP (time-weighted average price)
 * window, a one-second grace period, a stand-in sequencer feed) yields a guard whose price check does not do what
 * the copy promises, and today the web opens the lane on it.
 *
 * What this proves: with each of those four guard values mis-set, and every other answer the deploy's, the lane
 * should be "shut". The cbZEC fake (test/support/cbzecChain.ts) has no key for these four views, so the test wraps
 * its client's readContract to answer them for the pinned guard (encoding each call against the ABI it is given,
 * as viem does). Note: the web's CHAINLINK_ORACLE_ADAPTER_ABI (web/scripts/sync-abi.mjs) carries maxDeviationBps,
 * twapWindow and gracePeriod but NOT SEQUENCER_FEED, so the fix must add that view to the synced ABI.
 *
 * Passing = the attack fails (each mis-set guard keeps the lane shut). Fails on today's code: the lane opens.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, getAddress } from "viem";
import { ACCOUNT, ATK, GUARD, PINS, REGISTRY, chain, eq, type Call } from "./support/cbzecChain";
import { readCbZecLane } from "../lib/cbzec";
import type { ReadClient } from "../lib/reads";

// D21 (MASTER-PLAN) and Addendum 22 (VERIFIED-BASE-FACTS): what the deployed guard should answer.
const SEQUENCER_UPTIME = getAddress("0xBCF85224fc0756B9Fa45aA7892530B47e10b6433");
const HONEST_GUARD: Record<string, unknown> = {
  maxDeviationBps: 300n, // uint256
  twapWindow: 1800, // uint32 -> number in viem
  gracePeriod: 3600n, // uint256
  SEQUENCER_FEED: SEQUENCER_UPTIME,
};

/** The honest cbZEC chain, plus answers for the guard views the fake does not know. */
function guardChain(guardOver: Record<string, unknown> = {}) {
  const base = chain();
  const answers = { ...HONEST_GUARD, ...guardOver };
  const inner = base.client as unknown as { readContract: (c: Call & { abi: readonly unknown[] }) => Promise<unknown> };
  const asked: string[] = [];
  const client = {
    ...(base.client as unknown as Record<string, unknown>),
    multicall: (base.client as unknown as { multicall: () => Promise<unknown> }).multicall,
    getCode: (base.client as unknown as { getCode: (x: unknown) => Promise<unknown> }).getCode,
    async readContract(c: Call & { abi: readonly unknown[] }) {
      if (eq(c.address, GUARD) && c.functionName in answers) {
        // As viem does: a function missing from the ABI throws before any request.
        (encodeFunctionData as (x: unknown) => unknown)({ abi: c.abi, functionName: c.functionName, args: c.args ?? [] });
        asked.push(`guard.${c.functionName}`);
        return answers[c.functionName];
      }
      return inner.readContract(c);
    },
  } as unknown as ReadClient;
  return { client, asked };
}

const read = (guardOver: Record<string, unknown> = {}) => readCbZecLane(guardChain(guardOver).client, { registry: REGISTRY, pins: PINS, account: ACCOUNT });
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

test("control: the honest guard (D21's numbers, Base's sequencer feed) opens the lane", async () => {
  const l = await read();
  assert.equal(l.status, "open", show(l));
});

test("RT-20261128-8: a guard whose peg bound is 9,999 bps (not D21's 300) keeps the lane shut", async () => {
  const l = await read({ maxDeviationBps: 9999n });
  assert.equal(l.status, "shut", `a 99.99 % peg bound checks nothing, yet the lane is: ${show(l)}`);
});

test("RT-20261128-8: a guard averaging the pool over 1 s (not D21's 1,800 s) keeps the lane shut", async () => {
  const l = await read({ twapWindow: 1 });
  assert.equal(l.status, "shut", `a one-second average is the spot price, yet the lane is: ${show(l)}`);
});

test("RT-20261128-8: a guard with a 1 s sequencer grace period (not D21's 3,600 s) keeps the lane shut", async () => {
  const l = await read({ gracePeriod: 1n });
  assert.equal(l.status, "shut", `a one-second grace accepts prices posted right after an outage, yet the lane is: ${show(l)}`);
});

test("RT-20261128-8: a guard reading a stand-in sequencer feed (not Chainlink's Base uptime feed) keeps the lane shut", async () => {
  const l = await read({ SEQUENCER_FEED: ATK });
  assert.equal(l.status, "shut", `a sequencer feed the attacker controls can always say 'up', yet the lane is: ${show(l)}`);
});
