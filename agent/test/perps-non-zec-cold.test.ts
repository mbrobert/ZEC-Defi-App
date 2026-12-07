/**
 * RT-20261203-3 regression: a non-ZEC perp on an account with no ZEC position must not keep it HOT, escalated and
 * written every tick.
 *
 * Before the fix `evaluatePerps` returned P5 UNKNOWN for "no ZEC position but the account carries other notional".
 * UNKNOWN is HOT (`monitors/hotCold.ts` scheduleAccounts: only NO_DEBT goes cold), and an UNKNOWN past the streak
 * escalates (critical) on EVERY tick, each escalation a whole-store write through the owner-history channel
 * (`notify/ownerNotifier.ts` `recordOwnerNotification`). Anyone can mint accounts through the HyperEVM factory and
 * open a ~$10 non-ZEC perp from each (`OilskinAccount.exec` → CoreWriter), bringing back the per-tick cost 7473cb3
 * removed.
 *
 * The fix classifies such an account NO_ZEC_POSITION (no ZEC position for Oilskin to protect); the monitor stores it
 * as NO_DEBT, the cold class. A real ZEC short stays OK and hot, exactly as today; a ZEC short with another position
 * is still UNKNOWN (P5), read failures are still UNKNOWN (P0), and an account that later acquires a ZEC position is
 * valued (and, if it is near a rung, escalated) again.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, encodeEventTopics, getAbiItem, getAddress, keccak256, toHex, type Hex } from "viem";
import { accountCreatedEvent, hyperliquidPerpVenueAbi } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import { MultiNotifier, type Channel } from "../src/notify/notifier.js";
import { ownerHistoryChannel } from "../src/notify/ownerNotifier.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, SZ, VENUE } from "./perpsFixtures.js";

let dir: string;
before(async () => {
  dir = join(fileURLToPath(new URL(".", import.meta.url)), ".perps-non-zec-cold");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const KEEPER = "0x1111111111111111111111111111111111111111" as Address;

class FakeDispatcher implements PerpsDispatcher {
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: keccak256(toHex(intent.record.key)) };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

const sybil = (i: number) => getAddress("0x5a" + i.toString(16).padStart(38, "0")) as Address;
const sybilOwner = (i: number) => getAddress("0xbad" + i.toString(16).padStart(37, "0")) as Address;

/** K sybil accounts with no ZEC position; `otherNtl` > 0 gives each a non-ZEC perp's notional (the attacker's move). */
async function scene(K: number, otherNtl: bigint) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = new KeeperStore<Address, Hex>(join(dir, `s${++n}.json`));
  await store.open();
  let writes = 0;
  const mutate = store.mutate.bind(store);
  store.mutate = ((fn: never) => ((writes += 1), mutate(fn))) as typeof store.mutate;
  let personAlerts = 0;
  const person: Channel = { name: "webhook", reachesAPerson: true, send: async (e) => void (e.severity === "critical" && (personAlerts += 1)) };
  const log = new Logger(memorySink().sink, "error");
  // the production notifier's shape (keeper.ts): the owner-history channel writes the store, the webhook reaches a person
  const notifier = new MultiNotifier(log, [ownerHistoryChannel(store), person], 5_000);
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
  const monitor = new PerpsMonitor({
    reader,
    discovery,
    store,
    floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
    dispatcher: new FakeDispatcher(),
    log,
    config: { concurrency: 4, unknownEscalationStreak: 3, maxDispatchAttempts: 3, maxResumePerTick: 10, dispatchDeadlineMs: 5_000, maxRungRefires: 3, discoveryFromBlock: evm.chain.blockNumber, settleBlocks: 10 },
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    notifier,
  });
  // the real user: a healthy ZEC short, granted to the keeper
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  for (let i = 1; i <= K; i++) evm.addAccount(sybil(i), sybilOwner(i), null, { szi: 0n, entry: null, ...(otherNtl > 0n ? { ntlPosOverride: otherNtl } : {}) });
  const watchdog = new ProgressWatchdog({ stallMs: 60_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    return monitor.tick(watchdog.beginTick());
  };
  return { evm, store, tick, writes: () => writes, alerts: () => personAlerts, close: () => store.close() };
}

/** Ticks 1-5 (discovery, the streak building), then the cost of one quiet tick. */
async function quietCost(K: number, otherNtl: bigint) {
  const s = await scene(K, otherNtl);
  try {
    for (let i = 0; i < 5; i++) await s.tick();
    const w0 = s.writes();
    const a0 = s.alerts();
    const c0 = s.evm.chain.calls.length;
    const t = await s.tick();
    return {
      evaluated: t.evaluated,
      writes: s.writes() - w0,
      alerts: s.alerts() - a0,
      reads: s.evm.chain.calls.length - c0,
      last: s.store.getAccount(sybil(1).toLowerCase() as Address)?.lastValuation,
      outcomes: t.outcomes,
      real: s.store.getAccount(PERP_ACCOUNT_A.toLowerCase() as Address)?.lastValuation,
    };
  } finally {
    await s.close();
  }
}

/** The venue's `ShortOpened(account, …)` at the current block, as `open` emits it before the IOC lands on HyperCore. */
function shortOpened(evm: FakeHyperEvm, account: Address): void {
  const ev = getAbiItem({ abi: hyperliquidPerpVenueAbi, name: "ShortOpened" });
  const topics = encodeEventTopics({ abi: [ev], eventName: "ShortOpened", args: { account } as never }) as Hex[];
  const data = encodeAbiParameters([{ type: "uint64" }, { type: "uint64" }, { type: "uint32" }, { type: "uint32" }, { type: "uint64" }], [SZ, 1n, 4_350, 17_699, 1n]);
  evm.chain.logs.push({ address: VENUE, topics, data, blockNumber: evm.chain.blockNumber, logIndex: evm.chain.logs.length });
}

const K = 200;

describe("RT-20261203-3: a non-ZEC perp on an account with no ZEC position is a cold class", () => {
  it("CONTROL: 200 minted accounts with no position at all cost a quiet tick ≤ 1 + coldPerTick valuations and no alerts", async () => {
    const c = await quietCost(K, 0n);
    assert.equal(c.last, "NO_DEBT");
    assert.ok(c.evaluated <= 1 + 16, `evaluated ${c.evaluated}`);
    assert.equal(c.alerts, 0);
    assert.ok(c.writes <= 3, `writes ${c.writes}`);
  });

  it("ATTACK: the same 200 accounts each holding a $10 non-ZEC perp cost a quiet tick like the control — no flood", async () => {
    const ctl = await quietCost(K, 0n);
    const atk = await quietCost(K, 10_000_000n);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ control: { evaluated: ctl.evaluated, writes: ctl.writes, alerts: ctl.alerts }, attack: { evaluated: atk.evaluated, writes: atk.writes, alerts: atk.alerts } }));
    assert.ok(atk.evaluated <= ctl.evaluated + 1, `a quiet tick valued ${atk.evaluated} accounts (control ${ctl.evaluated}): every sybil is HOT`);
    assert.ok(atk.alerts <= 1, `a quiet tick sent ${atk.alerts} critical alerts to a person (control ${ctl.alerts})`);
    assert.ok(atk.writes <= ctl.writes + 2, `a quiet tick made ${atk.writes} whole-store writes (control ${ctl.writes})`);
    assert.equal(atk.last, "NO_DEBT", "the non-ZEC-only account is the cold class, once observed");
  });

  it("the control account holding a real ZEC short is unaffected: valued every quiet tick, OK and hot", async () => {
    const atk = await quietCost(K, 10_000_000n);
    assert.equal(atk.real, "OK", "the real short stays OK (hot)");
    assert.ok(
      atk.outcomes.some((o) => o.account.toLowerCase() === PERP_ACCOUNT_A.toLowerCase() && o.valuation === "OK"),
      "the real ZEC short was valued on the quiet tick"
    );
  });

  it("an account that later acquires a ZEC position is valued again (the cold class is not a trap)", async () => {
    const s = await scene(K, 10_000_000n);
    try {
      for (let i = 0; i < 6; i++) await s.tick();
      // The sybil closes the non-ZEC perp and opens a real ZEC short through the venue: the event names it, and the
      // position lands (the summary now reports the short's own notional, no override).
      shortOpened(s.evm, sybil(1));
      const a = s.evm.accounts.get(sybil(1).toLowerCase())!;
      a.szi = -SZ;
      delete a.ntlPosOverride;
      const t = await s.tick();
      assert.ok(
        t.outcomes.some((o) => o.account.toLowerCase() === sybil(1).toLowerCase() && o.valuation === "OK"),
        "the account is valued as soon as it holds a ZEC position"
      );
      assert.equal(s.store.getAccount(sybil(1).toLowerCase() as Address)?.lastValuation, "OK", "and it is hot again by its own record");
    } finally {
      await s.close();
    }
  });
});
