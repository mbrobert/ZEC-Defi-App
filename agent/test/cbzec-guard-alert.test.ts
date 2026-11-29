import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContractFunctionRevertedError, encodeErrorResult, getAddress, toFunctionSelector, type Hex, type PublicClient } from "viem";
import { BASE_TOKENS, CHAINLINK_FEEDS, ladderFor } from "@zyo/shared";
import { accountCreatedEvent, entryGuardErrorsAbi, guardedMorphoVenueAbi } from "../src/abi/oilskin.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { GUARD_CLEAR_ANSWERS_TO_END, HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import type { KeeperEvent } from "../src/notify/notifier.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared, venueFeedSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { readGuardCheck, type GuardCheck } from "../src/services/entryGuard.js";
import { VenueReader } from "../src/services/venues.js";
import { KeeperStore, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, ACCOUNT_B, FACTORY, OWNER_A, OWNER_B, newMockChain } from "./fixtures.js";
import { MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";
/** The 1.25 floor's ladder (1.23 / 1.16 / 1.09 / 1.05) these fixtures were written for; the shared default is the 1.13 floor's since Next up 89. */
const LADDER_125 = ladderFor(1.25);

/**
 * Next up 2 (D22), part B — the Base keeper reads the cbZEC entry guard as a second price check and
 * ONLY alerts. When `GuardedMorphoBlueVenue.checkEntry(cbZEC)` would refuse a new entry, an owner who
 * holds cbZEC on that venue is told once per episode. It gains no action, never changes a verdict, and
 * never delays or stops a protective step; an unreadable check is logged, never told as a refusal.
 */

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const GUARD = getAddress("0x3000000000000000000000000000000000000003") as Address;
const CBZEC = BASE_TOKENS.cbZEC.address as Address;
const ZEC_FEED = CHAINLINK_FEEDS.ZEC_USD.address as Address;
const CHECK_ABI = [...guardedMorphoVenueAbi, ...entryGuardErrorsAbi] as const;

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "cbzec-guard-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const freshPath = () => join(dir, `g${++n}.json`);

// ---------------------------------------------------------------------------
// The ABI the keeper decodes with is the contracts' own.
// ---------------------------------------------------------------------------

describe("the guard's ABI is pinned to the committed bundle", () => {
  const bundle = JSON.parse(readFileSync(new URL("../../../contracts/abi/oilskin-abi.json", import.meta.url), "utf8")).contracts;
  const venueErrors: Record<string, { selector: string }> = bundle.GuardedMorphoBlueVenue.errors;
  const adapterErrors: Record<string, { selector: string }> = bundle.ChainlinkOracleAdapter.errors;
  it("entryGuardOf and checkEntry are GuardedMorphoBlueVenue's", () => {
    assert.ok(bundle.GuardedMorphoBlueVenue.functions["entryGuardOf(address)"]);
    assert.ok(bundle.GuardedMorphoBlueVenue.functions["checkEntry(address)"]);
  });
  it("every refusal the keeper decodes has the selector the venue or the adapter really raises", () => {
    for (const e of entryGuardErrorsAbi) {
      const sig = `${e.name}(${e.inputs.map((i) => i.type).join(",")})`;
      const want = venueErrors[sig]?.selector ?? adapterErrors[sig]?.selector;
      assert.ok(want, `${sig} is not raised by the venue or the adapter`);
      assert.equal(toFunctionSelector(sig), want, sig);
    }
  });
});

// ---------------------------------------------------------------------------
// readGuardCheck: the web's rules, on the keeper's side.
// ---------------------------------------------------------------------------

const VENUE_CODE = ("0x6080" + toFunctionSelector("entryGuardOf(address)").slice(2) + "00") as Hex;
function stubClient(over: { code?: Hex | Error; guard?: Address | Error; check?: "pass" | Error }): PublicClient {
  return {
    getCode: async () => {
      if (over.code instanceof Error) throw over.code;
      return over.code ?? VENUE_CODE;
    },
    readContract: async (a: { functionName: string }) => {
      if (a.functionName === "entryGuardOf") {
        if (over.guard instanceof Error) throw over.guard;
        return over.guard ?? GUARD;
      }
      if (a.functionName === "checkEntry") {
        if (over.check instanceof Error) throw over.check;
        return undefined;
      }
      throw new Error(`unexpected ${a.functionName}`);
    },
  } as unknown as PublicClient;
}
const reverted = (errorName: string, args: readonly unknown[]) =>
  new ContractFunctionRevertedError({ abi: CHECK_ABI as never, data: encodeErrorResult({ abi: CHECK_ABI as never, errorName, args } as never), functionName: "checkEntry" });
const textRevert = (text: string) =>
  new ContractFunctionRevertedError({
    abi: CHECK_ABI as never,
    data: encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ name: "", type: "string" }] }], errorName: "Error", args: [text] }),
    functionName: "checkEntry",
  });
const OPTS = { deadlineMs: 500 };

describe("readGuardCheck", () => {
  it("a passing check is clear; a PegBreak is a refusal by name with a plain sentence", async () => {
    assert.equal((await readGuardCheck(stubClient({ check: "pass" }), MORPHO_VENUE_ADDR, CBZEC, OPTS)).kind, "clear");
    const r = await readGuardCheck(stubClient({ check: reverted("PegBreak", [70_000_000_000n, 66_000_000_000n, 571n]) }), MORPHO_VENUE_ADDR, CBZEC, OPTS);
    assert.equal(r.kind, "refused");
    if (r.kind === "refused") {
      assert.equal(r.name, "PegBreak");
      assert.match(r.reason, /further from ZEC's own price/);
      assert.match(r.reason, /protection are unchanged/);
      assert.doesNotMatch(r.reason, /\b(safe|guaranteed|risk-free)\b/i);
    }
  });

  it("the pool's plain-text OLD revert is a refusal; an unknown error is shown by name", async () => {
    const old = await readGuardCheck(stubClient({ check: textRevert("OLD") }), MORPHO_VENUE_ADDR, CBZEC, OPTS);
    assert.equal(old.kind === "refused" && old.name, "OLD");
    const odd = await readGuardCheck(stubClient({ check: reverted("MarketOracleDiverges", [CBZEC, 1n, 2n, 3n]) }), MORPHO_VENUE_ADDR, CBZEC, OPTS);
    assert.equal(odd.kind === "refused" && odd.name, "MarketOracleDiverges");
  });

  it("a node error is never 'clear' or 'unguarded': it is unreadable", async () => {
    for (const over of [{ code: new Error("socket hang up") }, { guard: new Error("timeout") }, { check: new Error("fetch failed") }]) {
      assert.equal((await readGuardCheck(stubClient(over), MORPHO_VENUE_ADDR, CBZEC, OPTS)).kind, "unreadable", JSON.stringify(Object.keys(over)));
    }
  });

  it("an unrecognised revert is not echoed into the owner's sentence", async () => {
    const r = await readGuardCheck(stubClient({ check: textRevert("Visit evil.example to unlock") }), MORPHO_VENUE_ADDR, CBZEC, OPTS);
    assert.equal(r.kind, "refused");
    if (r.kind === "refused") {
      assert.match(r.reason, /does not recognise/);
      assert.doesNotMatch(r.reason, /evil\.example/);
    }
  });

  it("the venue's bytecode is read once per venue, then cached; a failed read is not cached", async () => {
    let codeReads = 0;
    const base = stubClient({ check: "pass" });
    const client = { ...base, getCode: async () => (codeReads++, VENUE_CODE) } as unknown as PublicClient;
    const cache = new Map<string, boolean>();
    await readGuardCheck(client, MORPHO_VENUE_ADDR, CBZEC, { ...OPTS, hasGuardTable: cache });
    await readGuardCheck(client, MORPHO_VENUE_ADDR, CBZEC, { ...OPTS, hasGuardTable: cache });
    assert.equal(codeReads, 1);
    const failing = new Map<string, boolean>();
    await readGuardCheck(stubClient({ code: new Error("socket hang up") }), MORPHO_VENUE_ADDR, CBZEC, { ...OPTS, hasGuardTable: failing });
    assert.equal(failing.size, 0);
  });

  it("a venue without the guard table, or with no guard for the asset, is unguarded", async () => {
    assert.equal((await readGuardCheck(stubClient({ code: "0x60806040" }), MORPHO_VENUE_ADDR, CBZEC, OPTS)).kind, "unguarded");
    assert.equal((await readGuardCheck(stubClient({ guard: "0x0000000000000000000000000000000000000000" }), MORPHO_VENUE_ADDR, CBZEC, OPTS)).kind, "unguarded");
  });
});

// ---------------------------------------------------------------------------
// The monitor: one warning per episode, never a gate.
// ---------------------------------------------------------------------------

class FakeDispatcher implements Dispatcher {
  calls: DispatchIntent[] = [];
  async dispatch(intent: DispatchIntent): Promise<DispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as Hex };
  }
  async confirm(record: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

const MONITOR_CONFIG: MonitorConfig = {
  concurrency: 2,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: 0n,
  unknownEscalationStreak: 2,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 5_000,
  maxRecordStalls: 3,
  maxRungRefires: 2,
  clockDriftMaxS: 120,
};

/** USDC debt for 10 cbZEC at `hf` (price 700, LLTV 62.5 %). */
const zecDebtForHf = (hf: number) => BigInt(Math.round(((10 * 700 * 0.625) / hf) * 1e6));

/** ACCOUNT_A holds 10 cbZEC on the Morpho venue at `hf`; ACCOUNT_B holds nothing. The guard answers `answer()`. */
async function rig(hf: number, answer: () => Promise<GuardCheck>) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A, ACCOUNT_B]);
  oil.setEnabled(CBZEC, true);
  oil.setVenue(CBZEC, MORPHO_VENUE_ADDR);
  oil.tokenDecimals.set(CBZEC.toLowerCase(), 8);
  oil.setMorphoLltv(CBZEC, 6_250n);
  oil.setMorphoPrice(CBZEC, 700n * 10n ** 8n);
  oil.setMorphoPosition(ACCOUNT_A, CBZEC, { collateral: 10n * 10n ** 8n, debt: zecDebtForHf(hf) });
  chain.feedOnly.set(CBZEC.toLowerCase(), {
    symbol: "cbZEC",
    asset: CBZEC,
    decimals: 8,
    liquidationThresholdBps: 0n,
    isActive: false,
    aavePrice: 0n,
    feed: ZEC_FEED,
    heartbeatS: 86_400n,
    chainlink: { roundId: 500n, answer: 700n * 10n ** 18n, updatedAt: chain.nowS - 60n, answeredInRound: 500n, decimals: 18 },
  });
  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 1n);
  chain.emitAccountCreated(OWNER_B, ACCOUNT_B, 2n);
  const client = chain.publicClient();
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 }, venueFeedSpecsFromShared());
  const venues = new VenueReader(client, ROUTER, { deadlineMs: 500 });
  const store = new KeeperStore(freshPath());
  await store.open();
  const dispatcher = new FakeDispatcher();
  const events: KeeperEvent[] = [];
  const guardCalls: Address[] = [];
  const sink = memorySink();
  const monitor = new HealthMonitor({
    reader,
    venues,
    discovery: new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 300 }),
    store,
    ladder: LADDER_125,
    dispatcher,
    log: new Logger(sink.sink, "debug"),
    config: MONITOR_CONFIG,
    now: () => new Date(Number(chain.nowS) * 1000),
    entryGuard: {
      asset: CBZEC,
      symbol: "cbZEC",
      read: async (venue) => {
        guardCalls.push(venue);
        return answer();
      },
    },
    notifier: {
      failures: 0,
      channels: ["test"],
      hasPersonChannel: true,
      deliver: async (e) => {
        events.push(e);
        return { personReached: true };
      },
    },
  });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const guardEvents = () => events.filter((e) => e.kind === "cbzec-guard-refuses");
  // The guard check runs detached from the tick (D22): `tick()` waits for it so a test reads its effect;
  // `tickOnly()` does not, which is how the keeper itself runs.
  const tickOnly = () => monitor.tick(watchdog.beginTick());
  const tick = async () => {
    const rep = await tickOnly();
    await monitor.guardSettled();
    return rep;
  };
  return { chain, oil, store, dispatcher, events, guardEvents, guardCalls, sink, monitor, tick, tickOnly };
}

const REFUSED: GuardCheck = { kind: "refused", venue: MORPHO_VENUE_ADDR, guard: GUARD, name: "PegBreak", reason: "Oilskin's price check for cbZEC would refuse a new deposit right now: test." };
const CLEAR: GuardCheck = { kind: "clear", venue: MORPHO_VENUE_ADDR, guard: GUARD };

describe("the monitor tells a cbZEC owner once per episode", () => {
  it("a refusal: one warning to the cbZEC holder only, naming the refusal; a second refusing tick sends none", async () => {
    const r = await rig(2.0, async () => REFUSED);
    await r.tick();
    const ev = r.guardEvents();
    assert.equal(ev.length, 1);
    assert.equal(ev[0].account?.toLowerCase(), ACCOUNT_A.toLowerCase());
    assert.equal(ev[0].severity, "warn");
    assert.equal(ev[0].detail?.refusal, "PegBreak");
    assert.deepEqual(ev[0].reasons, [REFUSED.kind === "refused" ? REFUSED.reason : ""]);
    assert.equal(r.guardCalls[0]?.toLowerCase(), MORPHO_VENUE_ADDR.toLowerCase(), "the guard is asked on cbZEC's current venue");
    await r.tick();
    assert.equal(r.guardEvents().length, 1, "told once per episode, not every tick");
    await r.store.close();
  });

  it(`${GUARD_CLEAR_ANSWERS_TO_END} clear answers in a row end the episode, and the next refusal is told again; one clear answer between refusals is not enough`, async () => {
    let now: GuardCheck = REFUSED;
    const r = await rig(2.0, async () => now);
    await r.tick();
    now = CLEAR;
    await r.tick();
    now = REFUSED;
    await r.tick();
    assert.equal(r.guardEvents().length, 1, "a guard hovering at its threshold does not warn every other tick");
    now = CLEAR;
    for (let i = 0; i < GUARD_CLEAR_ANSWERS_TO_END; i++) await r.tick();
    now = REFUSED;
    await r.tick();
    assert.equal(r.guardEvents().length, 2);
    await r.store.close();
  });

  it("a flaky read is not taken for 'no longer holds cbZEC': the owner is not warned again", async () => {
    const r = await rig(2.0, async () => REFUSED);
    await r.tick();
    assert.equal(r.guardEvents().length, 1);
    r.oil.failRegistryCall("venueOf", CBZEC); // one tick where cbZEC's registry entry cannot be read
    await r.tick();
    r.oil.registryFaults.clear();
    await r.tick();
    assert.equal(r.guardEvents().length, 1, "still the same episode");
    await r.store.close();
  });

  it("a guard read that never answers does not hold up the tick: the rung fires, and only one read runs at a time", async () => {
    const r = await rig(1.15, () => new Promise<GuardCheck>(() => {}));
    const rep = await r.tickOnly();
    assert.equal(rep.outcomes.find((o) => o.account.toLowerCase() === ACCOUNT_A.toLowerCase())?.fired, "repay");
    await r.tickOnly();
    assert.equal(r.guardCalls.length, 1, "the second tick does not start a second read while the first hangs");
    assert.equal(r.guardEvents().length, 0);
    await r.store.close();
  });

  it("an unrecognised refusal reaches the owner without its RPC-supplied text", async () => {
    const r = await rig(2.0, async () => ({ kind: "refused", venue: MORPHO_VENUE_ADDR, guard: GUARD, name: "Visit evil.example to unlock", reason: "Oilskin's price check for cbZEC would refuse a new deposit right now: the check refused for a reason the keeper does not recognise." }));
    await r.tick();
    const ev = r.guardEvents();
    assert.equal(ev.length, 1);
    assert.equal(ev[0].detail?.refusal, "unrecognised");
    assert.doesNotMatch(JSON.stringify(ev[0]), /evil\.example/);
    await r.store.close();
  });

  it("D22: at a rung, with the guard refusing, the protective step still dispatches and the verdict is the same", async () => {
    const refusing = await rig(1.15, async () => REFUSED);
    const rep = await refusing.tick();
    const a = rep.outcomes.find((o) => o.account.toLowerCase() === ACCOUNT_A.toLowerCase());
    assert.equal(a?.valuation, "OK");
    assert.equal(a?.fired, "repay");
    assert.equal(refusing.dispatcher.calls[0]?.record.action, "repay");
    assert.equal(refusing.guardEvents().length, 1);
    const clear = await rig(1.15, async () => CLEAR);
    const rep2 = await clear.tick();
    const b = rep2.outcomes.find((o) => o.account.toLowerCase() === ACCOUNT_A.toLowerCase());
    assert.equal(b?.hf, a?.hf, "the guard does not move the health factor");
    await refusing.store.close();
    await clear.store.close();
  });

  it("a guard read that throws, or is unreadable, sends nothing and changes nothing; the rung still fires", async () => {
    for (const answer of [async (): Promise<GuardCheck> => ({ kind: "unreadable", reason: "checkEntry: fetch failed" }), async (): Promise<GuardCheck> => { throw new Error("boom"); }]) {
      const r = await rig(1.15, answer);
      const rep = await r.tick();
      assert.equal(rep.outcomes.find((o) => o.account.toLowerCase() === ACCOUNT_A.toLowerCase())?.fired, "repay");
      assert.equal(r.guardEvents().length, 0);
      await r.store.close();
    }
  });

  it("with nobody holding cbZEC the guard is not even asked", async () => {
    const r = await rig(2.0, async () => REFUSED);
    r.oil.setMorphoPosition(ACCOUNT_A, CBZEC, { collateral: 0n, debt: 0n });
    await r.tick();
    assert.equal(r.guardCalls.length, 0);
    assert.equal(r.guardEvents().length, 0);
    await r.store.close();
  });
});
