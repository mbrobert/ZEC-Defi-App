import { test } from "node:test";
import assert from "node:assert/strict";
import { ContractFunctionRevertedError, decodeErrorResult, encodeErrorResult, type Address } from "viem";
import { BASE_TOKENS } from "@zyo/shared";
import {
  ENTRY_CHECK_ABI,
  ENTRY_GUARD_REFUSALS,
  entryGuardPlain,
  entryRefusal,
  entryUnreadablePlain,
  readEntryCheck,
  type EntryCheck,
} from "../lib/entryGuard";
import { CHAINLINK_ORACLE_ADAPTER_ABI, GUARDED_VENUE_ABI } from "../lib/abi/oilskin";
import { bannedWordsIn } from "../lib/copy";
import { defaultWizardState, deriveReview } from "../lib/wizard";
import { DEMO_MARKET, demoGate } from "../lib/demo";
import type { ReadClient } from "../lib/reads";

/** viem's encoder typed loosely: the error names here are runtime data. */
const encodeErr = encodeErrorResult as unknown as (p: { abi: unknown; errorName: string; args: unknown }) => `0x${string}`;

/**
 * The entry guard asked before a user signs (MASTER-PLAN D18, D20, D21). The contract refuses a cbZEC deposit
 * or borrow while its price check refuses; these prove the web asks the same question first, names the reason
 * from either contract's errors, fails closed when it cannot ask, and stops the open before any prompt.
 */

const REGISTRY = "0x000000000000000000000000000000000000ae61" as Address;
const VENUE = "0x000000000000000000000000000000000000beef" as Address;
const GUARD = "0x000000000000000000000000000000000000c0de" as Address;
const CBZEC = BASE_TOKENS.cbZEC.address;

/** A revert as viem raises it from a readContract whose ABI declares the error. */
function revert(errorName: string, args: readonly unknown[]): ContractFunctionRevertedError {
  const data = encodeErr({ abi: ENTRY_CHECK_ABI as never, errorName, args: args as never });
  return new ContractFunctionRevertedError({ abi: ENTRY_CHECK_ABI as never, data, functionName: "checkEntry" });
}

type Answer = unknown | (() => never);
/** Runtime code carrying `entryGuardOf`'s selector in a PUSH4, as solc writes a function table. */
const GUARDED_CODE = "0x6080604052" + "63" + "52e19534" + "14" as `0x${string}`;
const PLAIN_CODE = "0x608060405234801561001057600080fd5b50" as `0x${string}`;
function client(answers: Partial<Record<"venueOf" | "entryGuardOf" | "checkEntry", Answer>>, calls: string[] = [], code?: `0x${string}`): ReadClient {
  return {
    multicall: async () => {
      throw new Error("checkEntry must not go through a multicall: its revert data would be lost");
    },
    readContract: async (a) => {
      calls.push(a.functionName);
      const v = answers[a.functionName as keyof typeof answers];
      if (v === undefined) throw new Error(`unexpected read ${a.functionName}`);
      if (typeof v === "function") return (v as () => never)();
      return v;
    },
    getCode: async () => code ?? (answers.entryGuardOf === undefined ? PLAIN_CODE : GUARDED_CODE),
  };
}

const ARGS: Record<string, readonly unknown[]> = {
  StalePrice: [1n, 2n, 3n],
  PegBreak: [1n, 2n, 3n],
  SequencerDown: [1n],
  SequencerFeedUninitialized: [],
  SequencerGracePeriodNotOver: [1n, 2n, 3n],
  NonPositivePrice: [-1n],
  RoundNotComplete: [2n, 1n],
  FutureTimestamp: [2n, 1n],
  MarketOracleDiverges: [CBZEC, 1n, 2n, 3n],
  GuardPriceZero: [CBZEC],
};

test("the merged ABI decodes every refusal, including the ones declared on the adapter rather than the venue", () => {
  const venueErrors = new Set(GUARDED_VENUE_ABI.filter((x) => (x as { type: string }).type === "error").map((x) => (x as { name: string }).name));
  const adapterErrors = new Set(CHAINLINK_ORACLE_ADAPTER_ABI.filter((x) => (x as { type: string }).type === "error").map((x) => (x as { name: string }).name));
  for (const name of ENTRY_GUARD_REFUSALS) {
    assert.ok(venueErrors.has(name) || adapterErrors.has(name), `${name} is declared on neither contract`);
    const data = encodeErr({ abi: ENTRY_CHECK_ABI as never, errorName: name, args: ARGS[name] as never });
    assert.equal(decodeErrorResult({ abi: ENTRY_CHECK_ABI as never, data }).errorName, name);
  }
  // The trap this ABI exists for: the guard's reasons are NOT on the venue's own ABI.
  assert.ok(!venueErrors.has("StalePrice") && adapterErrors.has("StalePrice"));
});

test("every refusal sentence is plain, names the asset, says nothing was signed and that repaying is not blocked", () => {
  const sentences = [
    ...ENTRY_GUARD_REFUSALS.map((n) => entryGuardPlain(n, "cbZEC")),
    entryGuardPlain("OLD", "cbZEC"),
    entryGuardPlain("SomethingNew", "cbZEC"),
    entryUnreadablePlain("cbZEC", "reach its price check for cbZEC"),
  ];
  for (const s of sentences) {
    assert.deepEqual(bannedWordsIn(s), [], s);
    assert.doesNotMatch(s, /guarantee|risk-free|no risk|\bsafe\b|audited|\bTWAP\b|sequencer|oracle\b/i, s);
    assert.match(s, /cbZEC/, s);
    assert.match(s, /Nothing was signed\./, s);
  }
  for (const n of ENTRY_GUARD_REFUSALS) assert.match(entryGuardPlain(n, "cbZEC"), /does not block repaying or withdrawing\./);
  assert.match(entryGuardPlain("SomethingNew", "cbZEC"), /\(SomethingNew\)/, "an unknown reason is shown by name, not hidden");
});

test("an unguarded venue: its code has no entryGuardOf, so nothing is asked of it", async () => {
  const calls: string[] = [];
  const r = await readEntryCheck(client({ venueOf: VENUE }, calls), REGISTRY, CBZEC, "cbZEC");
  assert.deepEqual(r, { kind: "unguarded", venue: VENUE });
  assert.ok(!calls.includes("entryGuardOf") && !calls.includes("checkEntry"));
  assert.equal(entryRefusal(r), null);
});

test("a guarded venue whose entryGuardOf read fails is NEVER taken for unguarded, even when the node calls it a revert", async () => {
  // viem turns a JSON-RPC -32603 into a ContractFunctionRevertedError; the old error-based rule read that as
  // "this venue has no guard" and let the open run on to the approval and the signature (review finding 1).
  const nodeError = Object.assign(new Error("execution reverted: internal error"), { code: -32603 });
  for (const fail of [() => { throw nodeError; }, () => { throw new Error("execution reverted"); }]) {
    const r = await readEntryCheck(client({ venueOf: VENUE, entryGuardOf: fail }), REGISTRY, CBZEC, "cbZEC");
    assert.equal(r.kind, "unreadable");
    assert.ok(entryRefusal(r));
  }
  // And a venue address with no code at all is not a venue.
  const empty = await readEntryCheck(client({ venueOf: VENUE }, [], "0x"), REGISTRY, CBZEC, "cbZEC");
  assert.equal(empty.kind, "unreadable");
});

test("a venue that answers a zero guard is unguarded", async () => {
  const r = await readEntryCheck(client({ venueOf: VENUE, entryGuardOf: "0x0000000000000000000000000000000000000000" }), REGISTRY, CBZEC, "cbZEC");
  assert.equal(r.kind, "unguarded");
});

test("a guarded venue that would let an entry through is clear", async () => {
  const r = await readEntryCheck(client({ venueOf: VENUE, entryGuardOf: GUARD, checkEntry: [] }), REGISTRY, CBZEC, "cbZEC");
  assert.deepEqual(r, { kind: "clear", venue: VENUE, guard: GUARD });
  assert.equal(entryRefusal(r), null);
});

for (const name of ENTRY_GUARD_REFUSALS) {
  test(`a guarded venue refusing with ${name} is refused, by name, with its sentence`, async () => {
    const r = await readEntryCheck(
      client({ venueOf: VENUE, entryGuardOf: GUARD, checkEntry: () => { throw revert(name, ARGS[name]); } }),
      REGISTRY, CBZEC, "cbZEC",
    );
    assert.equal(r.kind, "refused");
    assert.equal((r as Extract<EntryCheck, { kind: "refused" }>).name, name);
    assert.equal(entryRefusal(r), entryGuardPlain(name, "cbZEC"));
  });
}

test("the pool's own string revert (too little price history) gets its own sentence", async () => {
  const err = new ContractFunctionRevertedError({ abi: ENTRY_CHECK_ABI as never, data: encodeErr({ abi: [{ type: "error", name: "Error", inputs: [{ type: "string", name: "message" }] }] as never, errorName: "Error", args: ["OLD"] as never }), functionName: "checkEntry" });
  const r = await readEntryCheck(client({ venueOf: VENUE, entryGuardOf: GUARD, checkEntry: () => { throw err; } }), REGISTRY, CBZEC, "cbZEC");
  assert.equal(r.kind, "refused");
  assert.match(entryRefusal(r)!, /does not yet hold enough recent price history/);
});

test("a failure the page cannot decode on checkEntry stops the entry as unreadable, never a pass", async () => {
  const r = await readEntryCheck(client({ venueOf: VENUE, entryGuardOf: GUARD, checkEntry: () => { throw new Error("execution reverted"); } }), REGISTRY, CBZEC, "cbZEC");
  assert.equal(r.kind, "unreadable");
  assert.ok(entryRefusal(r));
});

test("an unknown reason is shown by name, cut to a readable length", () => {
  const long = "revert 0x" + "ab".repeat(200);
  const s = entryGuardPlain(long, "cbZEC");
  assert.ok(s.length < 400, String(s.length));
  assert.match(s, /…\)/);
});

test("fails closed: a registry that cannot be read, an asset it does not know, a venue or a check that cannot be reached", async () => {
  const down = () => { throw new Error("HTTP request failed: fetch failed"); };
  assert.equal((await readEntryCheck(client({ venueOf: down }), REGISTRY, CBZEC, "cbZEC")).kind, "unreadable");
  assert.equal((await readEntryCheck(client({ venueOf: "0x0000000000000000000000000000000000000000" }), REGISTRY, CBZEC, "cbZEC")).kind, "unreadable");
  assert.equal((await readEntryCheck(client({ venueOf: VENUE, entryGuardOf: down }), REGISTRY, CBZEC, "cbZEC")).kind, "unreadable");
  const r = await readEntryCheck(client({ venueOf: VENUE, entryGuardOf: GUARD, checkEntry: down }), REGISTRY, CBZEC, "cbZEC");
  assert.equal(r.kind, "unreadable");
  assert.ok(entryRefusal(r), "an unreadable check stops the entry");
});

test("the review step lists the guard's refusal first, so the button cannot be reached", () => {
  const st = { ...defaultWizardState("cbBTC"), strategy: { kind: "hold" as const } };
  const clear = deriveReview(st, DEMO_MARKET, demoGate())!;
  const refused = deriveReview(st, DEMO_MARKET, demoGate(), null, undefined, entryGuardPlain("StalePrice", "cbBTC"))!;
  assert.ok(!clear.problems.some((p) => /ZEC price/.test(p)));
  assert.equal(refused.problems[0], entryGuardPlain("StalePrice", "cbBTC"));
});
