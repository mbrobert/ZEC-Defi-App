// RT-20261127-1 fix: "unread" is carried apart from "none" — and only for a position that may be staked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readDirectPositions } from "../lib/reads";

const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const VENUE = "0x1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d" as const;
const POOL = "0x0fc47c17af86078d809358db1b4db2debc988566";

function client(staked: boolean, penalty: "fail" | readonly bigint[]) {
  return {
    async multicall({ contracts }: { contracts: readonly { functionName: string }[] }) {
      return contracts.map((c) => {
        if (c.functionName === "POOL") return { status: "success" as const, result: POOL };
        if (c.functionName === "positionRange") return { status: "success" as const, result: [-24_000, -23_600, 1n, staked] };
        if (c.functionName === "earlyWithdrawPenalty") return penalty === "fail" ? { status: "failure" as const, error: new Error("PenaltyUnreadable()") } : { status: "success" as const, result: penalty };
        return { status: "failure" as const };
      });
    },
    async readContract() {
      throw new Error("unused");
    },
  };
}

test("RT-20261127-1: a failed penalty read is 'unread' for a staked position, none for an unstaked one, and a read zero is none", async () => {
  assert.equal((await readDirectPositions(client(true, "fail") as never, VENUE, ACCOUNT, [7n]))[0].earlyPenalty, "unread");
  assert.equal((await readDirectPositions(client(false, "fail") as never, VENUE, ACCOUNT, [7n]))[0].earlyPenalty, null);
  assert.equal((await readDirectPositions(client(true, [0n, 0n, 0n]) as never, VENUE, ACCOUNT, [7n]))[0].earlyPenalty, null);
  assert.deepEqual((await readDirectPositions(client(true, [10_000n, 100n, 70n]) as never, VENUE, ACCOUNT, [7n]))[0].earlyPenalty, { bps: 10_000, untilBlock: 100, secondsLeft: 14 });
});
