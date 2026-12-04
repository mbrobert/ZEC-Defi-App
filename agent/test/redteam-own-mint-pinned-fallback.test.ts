/**
 * Red team (triage verifier, RT-20261129-11 after cea1a19): the pinned planning head, with a mock that HONOURS the
 * eth_call block parameter (the shipped mock ignores it, so cea1a19's pinning and its lagging-node fallback were
 * untested).
 *
 * (a) An id minted in the block after the planning head is neither listed nor marked a stranger (pinning works).
 * (b) A node that refuses the pinned block: `positionsOf` is read at latest and the own-mint read cannot vouch; the
 *     dispatch then vouches through `LpMintScanner.vouching()` alone. Inside a tick (after `noteHead`, before the tick's
 *     own record read) that is false and the id is "possibly own" (safe). But `HealthMonitor.tick` runs `resumePending`
 *     BEFORE it reads and notes its head, and the previous tick ended by reading the record up to its own head: during
 *     the resume phase (and in any tick whose head read failed, which never calls `noteHead`) the coverage equals
 *     `lastHead`, `vouching()` is true, and the account's real id read at latest is a vouched stranger.
 * (c) The dispatch's own head read fails once (`planHead` null): the own-mint read is skipped; in the resume phase every
 *     own id minted since the previous tick's head (~15 Base blocks at the default 30 s poll) is a vouched stranger.
 *
 * What the mark costs: in a single-chain close a "possibly own" id and a stranger's both rank after the account's own
 * (no difference in this scene, which is why it asserts the mark); in a cross-chain burn a vouched stranger's unprobed
 * id counts as nothing (policy.ts `mayBeCrossing`), so its pool cannot be the crossing. Not attacker-timed: it needs
 * the keeper's own RPC to fail (or refuse a pinned block) during a dispatch made before the tick notes its head.
 *
 * Passing = the attack fails (the real id is never `stranger`).
 */
import { describe, it, before, after } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, toFunctionSelector, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { HF_LADDER } from "@zyo/shared";
import { GRANT_SELECTORS, accountCreatedEvent } from "../src/abi/oilskin.js";
import { evaluateSnapshot } from "../src/engine/valuation.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchIntent, DispatchResult, Dispatcher } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { HealthMonitor, type MonitorConfig } from "../src/monitors/healthMonitor.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { LpMintScanner } from "../src/services/lpMints.js";
import { KeeperStore, type DispatchRecord } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { ACCOUNT_A, FACTORY, OWNER_A, USDC, cbBtcPosition, debtForHf, newMockChain } from "./fixtures.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL_DIRECT = ("0x" + "0".repeat(24) + "d1".repeat(20)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const REAL = 7n;
const CFG = {
  deadlineMs: 500,
  bandToleranceBps: 100,
  bandMaxToleranceBps: 500,
  txDeadlineS: 120,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  swapMaxSlippageBps: 100,
  maxValueProbes: 24,
  grantExpiryWarnS: 7 * 86_400,
};
const MONITOR: MonitorConfig = {
  concurrency: 2,
  priceMaxAgeS: 3 * 3600,
  oracleDeviationBps: 300,
  hfToleranceBps: 100,
  discoveryFromBlock: 0n,
  unknownEscalationStreak: 2,
  maxDispatchAttempts: 3,
  maxResumePerTick: 25,
  dispatchDeadlineMs: 60_000,
  maxRecordStalls: 3,
  maxRungRefires: 2,
  clockDriftMaxS: 120,
};
const POSITIONS_OF = toFunctionSelector("positionsOf(address)").toLowerCase();

let dir = "";
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "rt11-pin-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

class IdleDispatcher implements Dispatcher {
  async dispatch(_i: DispatchIntent): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: ("0x" + "11".repeat(32)) as `0x${string}` };
  }
  async confirm(r: DispatchRecord): Promise<DispatchResult> {
    return { status: "CONFIRMED", txHash: r.txHash! };
  }
}

type Mode = {
  /** the node refuses eth_call at any numeric block (it lags the planning head) */
  refusePinned?: boolean;
  /** the dispatch runs in the NEXT tick's resume phase (before it notes its head); else inside it, after noteHead */
  resumePhase?: boolean;
  /** the dispatch's first eth_blockNumber fails (one transient error) */
  planHeadFails?: boolean;
  /** run the whole emergency dispatch after the state read */
  dispatch?: boolean;
  /** the open lands in the block right after the dispatch's head read (else: between the last tick and the dispatch) */
  openAfterPlanHead?: boolean;
};

async function scene(mode: Mode) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL_DIRECT, SQRT_P);
  let openBlock: bigint | null = null;
  const dust: bigint[] = [];
  for (let i = 0; i < 24; i++) dust.push(1000n + BigInt(i));
  const open = () => {
    for (const id of [...dust, REAL]) oil.directStrangers.add(id);
    oil.setDirectPositions(ACCOUNT_A, [...dust, REAL].map((id) => ({ id, poolId: POOL_DIRECT })));
    oil.emitLpMinted(ACCOUNT_A, REAL, false);
    openBlock = chain.blockNumber;
  };
  let inDispatch = false;
  let pinnedReads = 0;
  let pinnedRefused = 0;
  let headFailsLeft = mode.planHeadFails ? 1 : 0;
  const inner = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    if (args.method === "eth_blockNumber" && inDispatch) {
      if (headFailsLeft > 0) {
        headFailsLeft -= 1;
        throw Object.assign(new Error("mock: eth_blockNumber unreadable"), { code: -32603 });
      }
      const r = await inner(args);
      if (mode.openAfterPlanHead && openBlock === null) {
        chain.blockNumber += 1n;
        open();
      }
      return r;
    }
    if (args.method === "eth_call") {
      const p = args.params as [{ to: string; data: string }, unknown?];
      const tag = p[1];
      if (typeof tag === "string" && tag.startsWith("0x")) {
        if (mode.refusePinned) {
          pinnedRefused += 1;
          throw Object.assign(new Error("header not found"), { code: -32000 });
        }
        // HONOUR the block: positionsOf on the direct venue at a block before the open lists the dust only.
        const blk = BigInt(tag);
        if (p[0].to.toLowerCase() === LP_VENUE_DIRECT_ADDR.toLowerCase() && p[0].data.toLowerCase().startsWith(POSITIONS_OF)) {
          pinnedReads += 1;
          if (openBlock !== null && blk < openBlock) {
            oil.setDirectPositions(ACCOUNT_A, dust.map((id) => ({ id, poolId: POOL_DIRECT })));
            try {
              return await inner({ method: args.method, params: [p[0], "latest"] });
            } finally {
              oil.setDirectPositions(ACCOUNT_A, [...dust, REAL].map((id) => ({ id, poolId: POOL_DIRECT })));
            }
          }
        }
        return inner({ method: args.method, params: [p[0], "latest"] });
      }
    }
    return inner(args);
  };
  const client = chain.publicClient();
  const store = new KeeperStore(join(dir, `s${++n}.json`));
  await store.open();
  const sink = memorySink();
  const log = new Logger(sink.sink, "warn");
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const discovery = new AccountDiscovery(client, { factory: FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 2_000, deadlineMs: 500 });
  const scanner = new LpMintScanner(client, LP_VENUE_DIRECT_ADDR, { chunkBlocks: 2_000, deadlineMs: 500, accounts: () => store.listAccounts().map((a) => a.account) });
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const monitor = new HealthMonitor({
    reader,
    discovery,
    lpMints: scanner,
    store,
    ladder: HF_LADDER,
    entryHf: null,
    dispatcher: new IdleDispatcher(),
    log,
    config: MONITOR,
    now: () => new Date(Number(chain.nowS) * 1000),
    onEscalate: () => undefined,
    onFatal: () => undefined,
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const tick = () => monitor.tick(watchdog.beginTick());

  chain.emitAccountCreated(OWNER_A, ACCOUNT_A, 600n);
  chain.blockNumber = 650n;
  for (let t = 0; t < 4; t++) {
    chain.blockNumber += 15n; // ~30 s ticks on Base
    await tick();
  }
  assert.ok(store.listAccounts().some((a) => a.account.toLowerCase() === ACCOUNT_A.toLowerCase()), "setup: registered");
  assert.equal(store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR), chain.blockNumber, "setup: the record covers the last tick's head");

  // The next tick, 15 blocks on (30 s). The open lands a few blocks before its dispatch.
  chain.blockNumber += 12n;
  if (!mode.openAfterPlanHead) open();
  chain.blockNumber += 3n;
  // Inside the tick the head is noted first (healthMonitor.tick → noteHead); in its resume phase it is not yet.
  if (!mode.resumePhase) scanner.noteHead(chain.blockNumber);

  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const dispatcher = new KeeperDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    router: ROUTER,
    lpVenue: LP_VENUE,
    lpVenueDirect: LP_VENUE_DIRECT_ADDR,
    ownMints: {
      ids: (a) => store.lpMintsOf(a, LP_VENUE_DIRECT_ADDR),
      through: () => store.lpMintsCursorFor(LP_VENUE_DIRECT_ADDR),
      incompleteFrom: (a) => store.lpMintsIncompleteFrom(a, LP_VENUE_DIRECT_ADDR),
      vouching: () => scanner.vouching(),
      wholeToCoverage: () => scanner.wholeToCoverage(),
    },
    usdc: USDC,
    reader,
    venues: null,
    ladder: HF_LADDER,
    log,
    config: CFG,
    now: () => new Date(Number(chain.nowS) * 1000),
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  const vouching = scanner.vouching();
  inDispatch = true;
  const st = (await (dispatcher as unknown as { readLpState(a: Address): Promise<{ positions: { id: bigint; own?: boolean; stranger?: boolean }[] }> }).readLpState(ACCOUNT_A));
  inDispatch = false;
  const real = st.positions.find((p) => p.id === REAL);
  let closedReal: boolean | null = null;
  let status: string | null = null;
  if (mode.dispatch) {
    oil.defaultCloseYield = { usdc: 3n, other: 0n };
    oil.setCloseYield(REAL, 50_000_000_000n, 0n);
    cbBtcPosition(chain, ACCOUNT_A, debtForHf(1.0));
    oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
    headFailsLeft = mode.planHeadFails ? 1 : 0;
    const ctx = await reader.readReserveContexts();
    const snap = await reader.readAccount(ACCOUNT_A, ctx, chain.blockNumber);
    const v = evaluateSnapshot(snap, { nowS: chain.nowS, ...CFG });
    if (v.kind !== "OK") throw new Error(`expected OK, got ${v.kind}`);
    const now = "2026-09-05T01:00:00.000Z";
    const rec: DispatchRecord = { key: `${ACCOUNT_A.toLowerCase()}:1:1:emergency-unwind`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "emergency-unwind", rung: "emergency", hf: 1.0, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
    inDispatch = true;
    const res = await dispatcher.dispatch({ record: rec, valuation: v });
    inDispatch = false;
    status = res.status;
    closedReal = !oil.positions.get(ACCOUNT_A.toLowerCase())!.some((p) => p.id === REAL);
  }
  return { real, vouching, pinnedReads, pinnedRefused, openBlock, sink, positions: st.positions, closedReal, status };
}

const j = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

describe("RT-20261129-11 after cea1a19: the pinned planning head and its fallback (Passing = the real id is never a vouched stranger)", () => {
  it("(a) pinning: an open in the block after the planning head is not listed (pinned read honoured), so never a stranger", async () => {
    const r = await scene({ openAfterPlanHead: true });
    assert.ok(r.pinnedReads >= 1, "the pinned positionsOf was issued");
    assert.equal(r.real, undefined, `listed: ${j(r.real)}`);
  });

  it("(a, resume phase) pinning holds in the resume phase too", async () => {
    const r = await scene({ openAfterPlanHead: true, resumePhase: true });
    assert.equal(r.vouching, true, "setup: in the resume phase the reader vouches");
    assert.equal(r.real, undefined, `listed: ${j(r.real)}`);
  });

  it("(a') control: an open before the planning head is own (resume phase)", async () => {
    const r = await scene({ resumePhase: true });
    assert.equal(r.real?.own, true);
  });

  it("(b, in tick) the node refuses the pinned block: the late open is listed at latest and only 'possibly own'", async () => {
    const r = await scene({ refusePinned: true, openAfterPlanHead: true });
    assert.ok(r.pinnedRefused >= 1);
    assert.equal(r.vouching, false, "setup: inside the tick the reader does not vouch");
    assert.ok(r.real, "listed at latest");
    assert.notEqual(r.real!.stranger, true, j(r.real));
  });

  it("(b, resume phase) the node refuses the pinned block: the late open is never a vouched stranger", async () => {
    const r = await scene({ refusePinned: true, openAfterPlanHead: true, resumePhase: true });
    assert.ok(r.pinnedRefused >= 1);
    assert.ok(r.real, "listed at latest");
    assert.notEqual(r.real!.stranger, true, `vouching()=${r.vouching}; the real id was marked a vouched stranger: ${j(r.real)}`);
  });

  it("(c, in tick) control: the dispatch's head read fails once — 'possibly own'", async () => {
    const r = await scene({ planHeadFails: true });
    assert.equal(r.vouching, false);
    assert.ok(r.real);
    assert.notEqual(r.real!.stranger, true, j(r.real));
  });

  it("(c, resume phase) the dispatch's head read fails once: an open 3 blocks before the dispatch is never a vouched stranger", async () => {
    const r = await scene({ planHeadFails: true, resumePhase: true });
    assert.ok(r.real, "listed at latest");
    assert.notEqual(r.real!.stranger, true, `vouching()=${r.vouching}; the real id was marked a vouched stranger: ${j(r.real)}`);
  });
});
