// Red team RT-20261127-1 (Low): an unreadable early-withdraw penalty is shown as "no penalty".
// SlipstreamLpVenue.earlyWithdrawPenalty reverts PenaltyUnreadable so that a penalty it cannot read is never
// reported as none (SlipstreamLpVenue.sol:489-518). The web maps that failed row to null (reads.ts:807-825), and
// null is exactly what "outside the window" looks like, so the Close review drops the AERO-forfeit sentence
// (plan.ts:587) for a position the same read says is staked. Asserts the SAFE outcome: a staked position whose
// penalty could not be read never reaches the Close review as "nothing is forfeited".
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { DEMO_DEPLOYMENT, buildUnwindPlan, type Deployment, type QuotedSwap } from "../lib/plan";

const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const VENUE = "0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d" as const;
const POOL = "0x0fc47c17af86078d809358db1b4db2debc988566";
const LIVE: Deployment = { ...DEMO_DEPLOYMENT, demo: false, keeper: "0x9999999999999999999999999999999999999999" };
const CBZEC_QUOTE: QuotedSwap = {
  quotedIn: 10n ** 8n,
  quotedOut: 1_075_500_000n,
  maxSlippageBps: 100,
  routeData: ("0x" + "0".repeat(62) + "c8") as `0x${string}`,
  tokenSymbol: "cbZEC",
  tokenAddress: BASE_TOKENS.cbZEC.address,
  tokenDecimals: 8,
  tickSpacing: 200,
  source: "pool-spot",
  crossCheckDelta: null,
  minOutForQuotedIn: 1_064_745_000n,
};

test("RT-20261127-1: a staked direct position whose penalty read failed is not presented as forfeiting nothing", async () => {
  const { readDirectPositions } = await import("../lib/reads");
  // The same fake as W3-LOW-5's (reads.test.ts), except the earlyWithdrawPenalty row FAILS — the venue's own
  // PenaltyUnreadable, or one dropped multicall row — while positionRange says the position is staked.
  const client = {
    async multicall({ contracts }: { contracts: readonly { address: string; functionName: string; args?: readonly unknown[] }[] }) {
      return contracts.map((c) => {
        if (c.functionName === "POOL") return { status: "success" as const, result: POOL };
        if (c.functionName === "positionRange") return { status: "success" as const, result: [-24_000, -23_600, 123_456n, true] };
        if (c.functionName === "earlyWithdrawPenalty") return { status: "failure" as const, error: new Error("PenaltyUnreadable()") };
        if (c.functionName === "slot0") return { status: "success" as const, result: [24_158_478_068_572_882_064_475_621_010n, -23_756, 0, 1, 1, true] };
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
  const rows = await readDirectPositions(client as never, VENUE, ACCOUNT, [7n]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].staked, true, "harness: the position is staked");

  // Control: the same review with a penalty that WAS read states the forfeit (W3-LOW-5's behaviour).
  const known = buildUnwindPlan({ account: ACCOUNT, positionIds: [7n], collateral: "cbBTC", deployment: LIVE, deadline: 1_800_000_000, bandToleranceBps: 100, quote: CBZEC_QUOTE, positionVenue: "direct", earlyPenalty: { bps: 10_000, untilBlock: 62_668_678, secondsLeft: 14 } });
  assert.match(known[0].plain, /forfeits ALL of the AERO/, "harness: a read penalty is stated");

  // What the dashboard hands the Close review after that read.
  const plan = buildUnwindPlan({ account: ACCOUNT, positionIds: [7n], collateral: "cbBTC", deployment: LIVE, deadline: 1_800_000_000, bandToleranceBps: 100, quote: CBZEC_QUOTE, positionVenue: "direct", earlyPenalty: rows[0].earlyPenalty });
  const outside = buildUnwindPlan({ account: ACCOUNT, positionIds: [7n], collateral: "cbBTC", deployment: LIVE, deadline: 1_800_000_000, bandToleranceBps: 100, quote: CBZEC_QUOTE, positionVenue: "direct", earlyPenalty: null });
  assert.notEqual(
    plan[0].plain,
    outside[0].plain,
    "an unreadable penalty reached the Close review looking exactly like a position outside Aero's window: the user is told nothing is forfeited",
  );
  assert.match(plan[0].plain, /forfeit|could not be read|unknown/i, "the review must say the AERO penalty could not be read");
});
