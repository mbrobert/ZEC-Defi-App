import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { readPendingRegistryChanges, type ReadClient } from "../lib/reads";

// Bypass of the RT-20261124-29 fix (7e5771b), verifier triage 2026-12-02. A removal proposed while Aave was a previous
// venue stays pending after Aave becomes CURRENT again (the registry never clears it; contracts/test/redteam/
// RedTeamDormantRemoval.t.sol). It applies the block Aave becomes previous again, at the accept of the next announced
// venue change, so the only window in which a removal banner can warn is while it is dormant. Here the next change
// (Aave -> Morpho) is already announced and the dormant removal's eta has passed: the dashboard must warn now.
const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const AAVE = "0x7777777777777777777777777777777777777777" as const;
const MORPHO = "0x8888888888888888888888888888888888888888" as const;
const ZERO = "0x0000000000000000000000000000000000000000" as const;

function chainClient(answer: (c: { functionName: string; args?: readonly unknown[] }) => unknown): ReadClient {
  return {
    async multicall() {
      throw new Error("no multicall3 here: exercise the per-call fallback");
    },
    async readContract(c) {
      return answer(c as never);
    },
    async getCode() {
      return "0x60";
    },
  };
}

test("RT-20261124-29 bypass: a dormant removal of the CURRENT venue is reported while a change away from it is announced", async () => {
  const client = chainClient((c) => {
    const cbBtc = String(c.args?.[0] ?? "").toLowerCase() === BASE_TOKENS.cbBTC.address.toLowerCase();
    if (c.functionName === "venueOf") return AAVE;
    if (c.functionName === "pendingVenue") return cbBtc ? { venue: MORPHO, priceFeed: ZERO, eta: 1_900_000_000n } : { venue: ZERO, priceFeed: ZERO, eta: 0n };
    if (c.functionName === "pendingPreviousVenueRemoval") return cbBtc ? { venue: AAVE, eta: 1_800_000_000n } : { venue: ZERO, eta: 0n };
    if (c.functionName === "previousVenues") return cbBtc ? [MORPHO] : [];
    throw new Error(`unexpected ${c.functionName}`);
  });
  const r = await readPendingRegistryChanges(client, REGISTRY);
  assert.equal(r.venues.length, 1, "the venue change itself is shown");
  assert.deepEqual(
    r.removals.map((x) => [x.asset, x.venue]),
    [["cbBTC", AAVE]],
    "the removal that will apply in the same block as that change must be shown too",
  );
});
