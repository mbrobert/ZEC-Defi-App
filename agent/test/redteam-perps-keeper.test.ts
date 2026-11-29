/**
 * AUDIT-2026-11-22, fourth batch — the keeper's perps path, which no earlier pass covered. Each case fails on
 * the code before the fix:
 *   PK-1  the emergency rung was ABANDONED after `maxDispatchAttempts` transient results, and a wait that only
 *         time clears (a send of the record's own still settling) counted as an attempt;
 *   PK-2  a SENT protect whose transaction was dropped or replaced stayed SENT for good;
 *   PK-3  a rung whose dispatch found it not crossed at chain time (RungNotCrossed) stayed fired for the episode;
 *   PK-4  two accounts dispatched at once could both be handed the same pending nonce;
 *   PK-5  the perps keeper started with no person-facing channel and dropped the webhook token;
 *   PK-6  a frozen chain head passed the freshness rule (chain time minus host time came out negative);
 *   PK-7  `PERPS_PRICE_SOURCE=precompile-only` was accepted on HyperEVM mainnet;
 *   PK-8  a second protect was planned while another for the same account was in flight;
 *   PK-9  the refire bound was never reset when an episode ended;
 *   PK-11 a grant with `maxSlippageBps` 0 prices the reduce at or under the mark, and nobody was told.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWalletClient, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import { type HfRungId } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { ConfigError } from "../src/config.js";
import { Logger, memorySink } from "../src/log.js";
import type { Delivery, KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { loadPerpsConfig } from "../src/perps/config.js";
import { MemoryPerpSendJournal } from "../src/perps/sendJournal.js";
import { KeeperPerpsDispatcher, OBSERVE_ONLY_SENT_NOTE, PerpsObserveOnlyDispatcher, type PerpsGrantSnapshot, type PerpsDispatchIntent, type PerpsDispatchRecord, type PerpsDispatchResult, type PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { evaluatePerps, type PerpsValuationParams } from "../src/perps/valuation.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, VENUE, rung0, sceneSnapshot } from "./perpsFixtures.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-perps-redteam-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const freshPath = () => join(dir, `r${++n}.json`);
const hashOf = (s: string): Hex => keccak256(toHex(s));
const A = PERP_ACCOUNT_A.toLowerCase() as Address;

class RecordingNotifier implements Notifier {
  events: KeeperEvent[] = [];
  failures = 0;
  personReached = true;
  readonly channels: readonly string[] = ["recording"];
  get hasPersonChannel(): boolean {
    return this.personReached;
  }
  async deliver(e: KeeperEvent): Promise<Delivery> {
    this.events.push(e);
    return { personReached: this.personReached };
  }
}

// ---- the monitor, against a scripted dispatcher ---------------------------------------------------------

class ScriptedDispatcher implements PerpsDispatcher {
  mode?: "keeper" | "observe-only";
  grant: PerpsGrantSnapshot | null = null;
  grantReads = 0;
  calls: PerpsDispatchIntent[] = [];
  confirms: PerpsDispatchRecord[] = [];
  script: ((i: PerpsDispatchIntent) => PerpsDispatchResult | Promise<PerpsDispatchResult>)[] = [];
  confirmScript: ((r: PerpsDispatchRecord) => PerpsDispatchResult)[] = [];
  default: (i: PerpsDispatchIntent) => PerpsDispatchResult = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: hashOf(i.record.key) });
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    if (this.grant && intent.record.action !== "notify") intent.onGrantRead?.(this.grant);
    const fn = this.script.shift();
    return fn ? fn(intent) : this.default(intent);
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    this.confirms.push(record);
    const fn = this.confirmScript.shift();
    return fn ? fn(record) : { status: "CONFIRMED", txHash: record.txHash! };
  }
  async grantFor(): Promise<PerpsGrantSnapshot> {
    this.grantReads += 1;
    if (!this.grant) throw new Error("no grant scripted");
    return this.grant;
  }
  rungCalls(rung: HfRungId): number {
    return this.calls.filter((c) => c.record.rung === rung).length;
  }
}

async function monitorRig(over: Partial<PerpsMonitorConfig> = {}, opts: { now?: () => Date; params?: Partial<PerpsValuationParams> } = {}) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = new KeeperStore<Address, Hex>(freshPath());
  await store.open();
  const log = new Logger(memorySink().sink, "debug", { svc: "test" });
  const notifier = new RecordingNotifier();
  const fake = new ScriptedDispatcher();
  const escalations: { account: string; reasons: string[]; streak: number }[] = [];
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
  const config: PerpsMonitorConfig = { concurrency: 2, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber, ...over };
  const params: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false, ...opts.params };
  const monitor = new PerpsMonitor({ reader, discovery, store, floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps), dispatcher: fake, log, config, valuationParams: params, notifier, now: opts.now, onEscalate: (e) => escalations.push(e) });
  const { ProgressWatchdog } = await import("../src/watchdog.js");
  const watchdog = new ProgressWatchdog({ stallMs: 10_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    return monitor.tick(watchdog.beginTick());
  };
  const records = (rung?: HfRungId) => store.listDispatches({ account: A }).filter((d) => rung === undefined || d.rung === rung);
  return { evm, store, fake, notifier, escalations, tick, records, close: () => store.close() };
}

const BUDGET_GONE: PerpsDispatchResult = { status: "REFUSED", permanent: false, reason: "reduce budget for this period is exhausted and the reserve cannot act" };

describe("PK-1 · the last resort is never abandoned, and a wait is not an attempt", () => {
  it("five transient refusals on the emergency rung: it keeps retrying, a person is told on the first, and when the budget refills the close goes out", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 40);
      for (let k = 0; k < 6; k++) r.fake.script.push(() => BUDGET_GONE);
      for (let k = 0; k < 6; k++) await r.tick();
      const em = r.records("emergency");
      assert.ok(em.length >= 1);
      assert.ok(em.every((d) => d.status !== "ABANDONED"), `never abandoned: ${em.map((d) => `${d.status}/${d.attempts}`).join(", ")}`);
      assert.equal(r.fake.rungCalls("emergency"), 6, "retried every tick");
      assert.ok(r.escalations.some((e) => /emergency dispatch .* failed — still retrying/.test(e.reasons.join(";"))), "told on the first failure");
      assert.ok(r.escalations.some((e) => /failed 3 times — still retrying/.test(e.reasons.join(";"))), "and again at the cap");
      // the period rolls: the next retry is confirmed (and, the scripted world being unchanged, re-armed)
      await r.tick();
      assert.ok(r.fake.rungCalls("emergency") >= 7, "the refilled budget is used");
      assert.ok(r.records("emergency").some((d) => d.status === "CONFIRMED"));
    } finally {
      await r.close();
    }
  });

  it("a milder rung still gives up at the cap — the exemption is the last resort's alone", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 20);
      for (let k = 0; k < 4; k++) r.fake.script.push(() => BUDGET_GONE);
      for (let k = 0; k < 4; k++) await r.tick();
      assert.equal(r.records("derisk")[0]!.status, "ABANDONED");
      assert.equal(r.fake.rungCalls("derisk"), 3);
    } finally {
      await r.close();
    }
  });

  it("a wait (its own send still settling) keeps the attempt count where it was and is retried, not abandoned", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 20);
      const wait = (): PerpsDispatchResult => ({ status: "FAILED", waiting: true, error: "a transaction under the persisted nonce 0 is still unmined — waiting for it rather than sending a second" });
      for (let k = 0; k < 6; k++) r.fake.script.push(wait);
      for (let k = 0; k < 6; k++) await r.tick();
      const d = r.records("derisk")[0]!;
      assert.equal(d.status, "FAILED");
      assert.equal(d.attempts, 0, "a wait is not an attempt");
      assert.equal(r.fake.rungCalls("derisk"), 6);
    } finally {
      await r.close();
    }
  });
});

describe("PK-3 · a rung found not crossed at chain time re-arms when it is crossed again", () => {
  it("emergency SUPERSEDED by RungNotCrossed: the next tick below the trigger fires it again", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      r.evm.scene(PERP_ACCOUNT_A, 40);
      r.fake.script.push(() => ({ status: "SUPERSEDED", reason: "simulation refused: RungNotCrossed(3, 10900, 10800)" }));
      const t1 = await r.tick();
      assert.equal(t1.outcomes[0]!.fired, "emergency");
      const t2 = await r.tick();
      assert.equal(t2.outcomes[0]!.fired, "emergency", "re-armed and re-fired, not latched");
      assert.equal(r.fake.rungCalls("emergency"), 2);
      assert.equal(r.store.getAccount(A)!.rungRefires?.emergency ?? 0, 0, "a supersession took no action, so it is not a refire");
    } finally {
      await r.close();
    }
  });

  it("a record superseded by a NEWER record is not a reason to re-arm", () => {
    const base = { key: "k", account: A, episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.1, status: "SUPERSEDED" as const, attempts: 0, createdAt: "", updatedAt: "" };
    assert.equal(PerpsMonitor.supersededByWorld({ ...base, error: "superseded by 0xabc:1:2:emergency-unwind" }), false);
    assert.equal(PerpsMonitor.supersededByWorld({ ...base, error: "episode ended before this record was resumed" }), false);
    assert.equal(PerpsMonitor.supersededByWorld({ ...base, error: "simulation refused: RungNotCrossed(2, 1, 1)" }), true);
  });
});

describe("PK-8 · one protect per account in flight", () => {
  it("a deeper rung waits while the account's earlier protect is SENT, then goes once that one is judged", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      r.evm.scene(PERP_ACCOUNT_A, 10);
      r.fake.script.push((i) => ({ status: "SENT", txHash: hashOf(i.record.key) }));
      r.fake.confirmScript.push((rec) => ({ status: "SENT", txHash: rec.txHash!, note: "no receipt yet" }));
      await r.tick(); // repay SENT
      r.evm.scene(PERP_ACCOUNT_A, 20);
      await r.tick(); // repay still SENT; derisk fires and must wait
      assert.equal(r.fake.rungCalls("derisk"), 0, "nothing planned beside an unjudged send");
      const em = r.records("derisk")[0]!;
      assert.equal(em.status, "FAILED");
      assert.equal(em.attempts, 0);
      assert.match(em.error ?? "", /another protect for this account is in flight/);
      await r.tick(); // repay confirmed; the waiting derisk is dispatched
      const first = r.fake.calls.find((c) => c.record.rung === "derisk");
      assert.ok(first, "dispatched once the earlier send was judged");
      assert.equal(first.record.key, em.key, "the record that waited is the one sent");
    } finally {
      await r.close();
    }
  });

  it("RT-20261128-1, rule 4: the last resort is not held behind an unjudged send — it is handed to the dispatcher to replace that send at its nonce", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      r.evm.scene(PERP_ACCOUNT_A, 20);
      r.fake.script.push((i) => ({ status: "SENT", txHash: hashOf(i.record.key) }));
      r.fake.confirmScript.push((rec) => ({ status: "SENT", txHash: rec.txHash!, note: "no receipt yet" }));
      await r.tick(); // derisk SENT
      r.evm.scene(PERP_ACCOUNT_A, 40);
      await r.tick(); // derisk still SENT; the emergency fires
      const em = r.fake.calls.find((c) => c.record.rung === "emergency");
      assert.ok(em, "the last resort reached the dispatcher");
      assert.equal(em.replaceInFlight, true, "told to replace the unjudged send, not to plan beside it");
      assert.ok(r.fake.calls.filter((c) => c.record.rung !== "emergency").every((c) => !c.replaceInFlight), "only the last resort replaces");
    } finally {
      await r.close();
    }
  });
});

describe("PK-9 · the refire bound is per episode", () => {
  it("a rung capped in one episode re-arms in the next", async () => {
    const r = await monitorRig();
    try {
      const acct = r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 20);
      const unfilled = (i: PerpsDispatchIntent): PerpsDispatchResult => ({ status: "CONFIRMED", txHash: hashOf(i.record.key), note: "the reduce-only IOC of 110 did not fill" });
      r.fake.script.push(unfilled, unfilled, unfilled);
      for (let k = 0; k < 4; k++) await r.tick();
      assert.equal(r.store.getAccount(A)!.rungRefires?.derisk, 3, "capped (2 refires) and told (+1)");
      assert.equal(r.fake.rungCalls("derisk"), 3);
      acct.szi = 0n; // the short is closed: every rung re-arms and the episode ends
      await r.tick();
      assert.equal(r.store.getAccount(A)!.episode, null, "the episode ended");
      assert.deepEqual(r.store.getAccount(A)!.rungRefires, {}, "and the bound with it");
    } finally {
      await r.close();
    }
  });
});

// ---- the dispatcher, through real viem over the HyperEVM fake --------------------------------------------

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;

function dispatcherRig() {
  const evm = new FakeHyperEvm();
  const journal = new MemoryPerpSendJournal();
  const mempool = { held: 0 };
  const hooks: { onLatestRead?: () => void } = {};
  /**
   * A barrier on `latest` nonce reads (the allocation's, since the journal design): a reader waits (up to 100 ms) for a second one to arrive before either is
   * answered. Two dispatches that are not serialised both arrive and both read the same count; serialised ones
   * never overlap, the first times out alone, and the second reads after the first send.
   */
  let arrived = 0;
  let release: (() => void) | null = null;
  const barrier = () =>
    new Promise<void>((res) => {
      arrived += 1;
      if (arrived >= 2 && release) {
        release();
        release = null;
        arrived = 0;
        res();
        return;
      }
      const t = setTimeout(() => {
        release = null;
        arrived = 0;
        res();
      }, 100);
      release = () => {
        clearTimeout(t);
        res();
      };
    });
  const orig = evm.chain.request.bind(evm.chain);
  const latest = () => evm.chain.txCount.get(KEEPER) ?? 0;
  evm.chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER) {
      const tag = String(p[1] ?? "latest");
      if (tag === "pending") return `0x${(latest() + mempool.held).toString(16)}`;
      // the allocation reads the LATEST nonce since RT-20261128-1's journal design: the barrier sits there (an
      // unserialised allocation would let two dispatches read the same count)
      if (tag === "latest") await barrier();
      hooks.onLatestRead?.();
      return `0x${latest().toString(16)}`;
    }
    return orig(args as never);
  };
  const client = evm.chain.publicClient();
  const wallet = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
  const notifier = new RecordingNotifier();
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const d = new KeeperPerpsDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    venue: VENUE,
    reader,
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false },
    deriskFractionBps: 3_333,
    planMarginBps: 50,
    actionDelayBlocks: 5,
    deadlineMs: 5_000,
    log: new Logger(memorySink().sink, "debug", { svc: "test" }),
    notifier,
    journal,
  });
  return { evm, d, mempool, notifier, hooks, journal };
}

const ACTION: Record<HfRungId, string> = { warn: "notify", repay: "repay", derisk: "derisk", emergency: "emergency-unwind" };
const rec = (account: Address, rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord => ({
  key: `${account}:1:1:${ACTION[rung]}`,
  account,
  episode: 1,
  seq: 1,
  action: ACTION[rung],
  rung,
  hf: 1.5,
  status: "PENDING",
  attempts: 0,
  createdAt: "2026-11-22T00:00:00.000Z",
  updatedAt: "2026-11-22T00:00:00.000Z",
  disarmHf: rung0(rung).disarmHfBps / 10_000,
  ...over,
});

describe("PK-2 · a dropped or replaced send is noticed", () => {
  // RT-20261128-1, fifth design: what is under the nonce is told by the keeper's journal of signed sends and their
  // receipts. A send with no receipt is never called dropped on a nonce read (a lying latest would double a protect):
  // its journaled bytes are re-broadcast; a version that mined in its place is named by that version's receipt.
  const journaled = (key: string, hash: Hex, block: bigint) => ({ nonce: 0, hash, raw: "0x02" as Hex, maxFee: "2000000", tip: "1000", kind: "protect" as const, key, account: PERP_ACCOUNT_A, atBlock: block.toString() });
  it("no receipt and the nonce open: SENT (re-broadcast); the node calling the nonce spent with no receipt: still SENT, never a drop; another version's receipt: SUPERSEDED", async () => {
    const { evm, d, journal } = dispatcherRig();
    const lost = rec(PERP_ACCOUNT_A, "repay", { status: "SENT", txHash: hashOf("never mined"), sentNonce: 0 });
    await journal.add(journaled(lost.key, lost.txHash!, evm.chain.blockNumber));
    const open = await d.confirm(lost);
    assert.equal(open.status, "SENT", "unmined: it may yet mine");
    evm.chain.txCount.set(KEEPER, 1); // the node says nonce 0 is spent, but no journaled version has a receipt
    const spent = await d.confirm(lost);
    assert.equal(spent.status, "SENT", "not read as a drop: a lying latest must not re-plan a second protect");
    const other = hashOf("the last resort, under the same nonce");
    await journal.add({ ...journaled("the-emergency-record", other, evm.chain.blockNumber), kind: "protect" });
    evm.chain.receipts.set(other.toLowerCase(), { status: "0x1", blockNumber: evm.chain.blockNumber } as never);
    const replaced = await d.confirm(lost);
    assert.equal(replaced.status, "SUPERSEDED");
    assert.match((replaced as { reason: string }).reason, /nonce 0 was taken by the-emergency-record's protect for this account/);
  });

  it("RV-send-3: a receipt that appears between the first read and the nonce read is not called a drop", async () => {
    const { evm, d, hooks, journal } = dispatcherRig();
    const h = hashOf("mined late");
    const r0 = rec(PERP_ACCOUNT_A, "repay", { status: "SENT", txHash: h, sentNonce: 0 });
    await journal.add(journaled(r0.key, h, evm.chain.blockNumber));
    hooks.onLatestRead = () => {
      evm.chain.txCount.set(KEEPER, 1);
      evm.chain.receipts.set(h.toLowerCase(), { status: "0x1", blockNumber: evm.chain.blockNumber } as never);
    };
    const r = await d.confirm(r0);
    assert.notEqual(r.status, "FAILED", JSON.stringify(r));
  });
});

describe("PK-1 (dispatcher) · the replay guard's waits are marked as waits", () => {
  it("an unmined send under the persisted nonce returns waiting: true", async () => {
    const { evm, d, journal } = dispatcherRig();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const r0 = rec(PERP_ACCOUNT_A, "repay", { sentNonce: 0 });
    await journal.add({ nonce: 0, hash: hashOf("unmined"), raw: "0x02", maxFee: "2000000", tip: "1000", kind: "protect", key: r0.key, account: PERP_ACCOUNT_A, atBlock: evm.chain.blockNumber.toString() });
    const r = await d.dispatch({ record: r0 });
    assert.equal(r.status, "FAILED");
    assert.equal((r as { waiting?: boolean }).waiting, true);
  });
});

describe("PK-4 · concurrent dispatches never share a nonce", () => {
  it("two accounts at once: two distinct nonces, both sent", async () => {
    const { evm, d } = dispatcherRig();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    evm.scene(PERP_ACCOUNT_B, 10);
    const nonces: number[] = [];
    const [ra, rb] = await Promise.all([
      d.dispatch({ record: rec(PERP_ACCOUNT_A, "repay"), persistBeforeSend: async (i) => void nonces.push(i.nonce!) }),
      d.dispatch({ record: rec(PERP_ACCOUNT_B, "repay"), persistBeforeSend: async (i) => void nonces.push(i.nonce!) }),
    ]);
    assert.equal(ra.status, "SENT");
    assert.equal(rb.status, "SENT");
    assert.deepEqual([...nonces].sort(), [0, 1]);
    assert.deepEqual(evm.sent.map((s) => s.nonce).sort(), [0, 1]);
  });
});

describe("PK-11 · a zero slippage band is said", () => {
  it("a reduce planned under a grant with maxSlippageBps 0 tells the owner the reduce will rarely fill", async () => {
    const { evm, d, notifier } = dispatcherRig();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER, { spotE6: 0n });
    evm.accounts.get(A)!.grant!.maxSlippageBps = 0;
    evm.scene(PERP_ACCOUNT_A, 20);
    const r = await d.dispatch({ record: rec(PERP_ACCOUNT_A, "derisk") });
    assert.equal(r.status, "SENT", "the protect still goes out");
    await new Promise((res) => setImmediate(res));
    assert.ok(notifier.events.some((e) => e.kind === "grant-misconfigured" && /maxSlippageBps is 0/.test((e.reasons ?? []).join(";"))));
    await d.dispatch({ record: rec(PERP_ACCOUNT_A, "derisk", { key: `${PERP_ACCOUNT_A}:1:2:derisk`, seq: 2 }) });
    await new Promise((res) => setImmediate(res));
    assert.equal(notifier.events.filter((e) => e.kind === "grant-misconfigured").length, 1, "told once per grant, not every dispatch (RV-send-5)");
  });
});

// ---- valuation and config --------------------------------------------------------------------------------

describe("PK-6 · a frozen head is not fresh", () => {
  const P: PerpsValuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: true, maxHeadAgeS: 60 };
  it("the head 300 s behind this host while the independent mark was fetched just now: UNKNOWN, by name", () => {
    const chainNow = 1_789_000_100;
    const hostNow = chainNow + 300;
    const v = evaluatePerps(sceneSnapshot({ nowS: BigInt(chainNow), independentAtS: hostNow }), P, hostNow);
    assert.equal(v.kind, "UNKNOWN");
    assert.match((v as { reasons: string[] }).reasons.join(";"), /P3 the chain head .* is 300s old/);
  });
  it("a head inside the bound, with a fresh mark: OK", () => {
    const chainNow = 1_789_000_100;
    const v = evaluatePerps(sceneSnapshot({ nowS: BigInt(chainNow), independentAtS: chainNow + 10 }), P, chainNow + 10);
    assert.equal(v.kind, "OK");
  });
  it("the independent mark's age is host time against host time", () => {
    const chainNow = 1_789_000_100;
    const hostNow = chainNow + 30;
    const v = evaluatePerps(sceneSnapshot({ nowS: BigInt(chainNow), independentAtS: hostNow - 121 }), P, hostNow);
    assert.match((v as { reasons: string[] }).reasons.join(";"), /independent mark .* is 121s old/);
  });
});

describe("PK-5 / PK-7 · config", () => {
  const ENV = {
    HYPEREVM_RPC_URL: "https://rpc.hyperliquid.xyz/evm",
    PERPS_VENUE_ADDRESS: "0x5E00000000000000000000000000000000000001",
    PERPS_FACTORY_ADDRESS: "0x5e000000000000000000000000000000000000fa",
    PERPS_STORE_PATH: "/var/tmp/oilskin-perps-store.json",
    PERPS_DISCOVERY_FROM_BLOCK: "46887589",
  };
  const bad = (over: Record<string, string>, re: RegExp) => assert.throws(() => loadPerpsConfig({ ...ENV, ...over }), (e: unknown) => e instanceof ConfigError && re.test(e.message));
  it("precompile-only is refused on chain 999 and allowed on 998", () => {
    bad({ PERPS_PRICE_SOURCE: "precompile-only" }, /PERPS_PRICE_SOURCE/);
    assert.equal(loadPerpsConfig({ ...ENV, HYPEREVM_CHAIN_ID: "998", PERPS_PRICE_SOURCE: "precompile-only" }).priceSource, "precompile-only");
  });
  it("the webhook URL is validated, its token kept, and log-only is opt-in by name", () => {
    bad({ NOTIFY_WEBHOOK_URL: "not a url" }, /NOTIFY_WEBHOOK_URL/);
    bad({ NOTIFY_ALLOW_LOG_ONLY: "yes" }, /NOTIFY_ALLOW_LOG_ONLY/);
    const c = loadPerpsConfig({ ...ENV, NOTIFY_WEBHOOK_URL: "https://hooks.example/x", NOTIFY_WEBHOOK_TOKEN: "t" });
    assert.equal(c.notifyWebhookToken, "t");
    assert.equal(c.notifyAllowLogOnly, false);
    assert.equal(loadPerpsConfig({ ...ENV, NOTIFY_ALLOW_LOG_ONLY: "1" }).notifyAllowLogOnly, true);
    assert.equal(loadPerpsConfig({ ...ENV }).maxHeadAgeS, 120);
  });
});

// ---- the second review's findings (RV-*) -----------------------------------------------------------------

describe("RV-state-1 · a milder fire never supersedes a live, more severe record", () => {
  it("derisk found not crossed, then the emergency retrying: the emergency record is never SUPERSEDED and keeps being sent", async () => {
    const r = await monitorRig({ maxDispatchAttempts: 10 });
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 20);
      r.fake.script.push(() => ({ status: "SUPERSEDED", reason: "simulation refused: RungNotCrossed(2, 1, 1)" }));
      await r.tick();
      r.evm.scene(PERP_ACCOUNT_A, 40);
      for (let k = 0; k < 4; k++) r.fake.script.push(() => ({ status: "REFUSED", permanent: false, reason: "simulation refused: ReserveShort(0, 1)" }));
      for (let k = 0; k < 4; k++) await r.tick();
      const em = r.records("emergency");
      assert.ok(em.length >= 1);
      assert.ok(em.every((d) => d.status !== "SUPERSEDED"), em.map((d) => `${d.status}: ${d.error}`).join(" | "));
      assert.equal(r.fake.rungCalls("emergency"), 4, "dispatched on every tick");
      assert.equal(r.fake.rungCalls("derisk"), 1, "the milder rung did not re-fire beside the live emergency");
    } finally {
      await r.close();
    }
  });
});

describe("RV-state-3 · a send that sat unmined and was then found dropped is re-dispatched, not abandoned", () => {
  it("SENT, four ticks with no receipt, then the drop: the record goes back to dispatch", async () => {
    const r = await monitorRig({ maxDispatchAttempts: 3 });
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 20);
      r.fake.script.push((i) => ({ status: "SENT", txHash: hashOf(i.record.key) }));
      for (let k = 0; k < 4; k++) r.fake.confirmScript.push((rc) => ({ status: "SENT", txHash: rc.txHash!, note: "no receipt yet" }));
      r.fake.confirmScript.push(() => ({ status: "FAILED", waiting: true, error: "transaction 0x… has no receipt and the node holds nothing under nonce 0 — dropped" }));
      for (let k = 0; k < 6; k++) await r.tick();
      const d = r.records("derisk")[0]!;
      assert.equal(d.status, "FAILED", `${d.status}/${d.attempts}: ${d.error}`);
      assert.equal(d.attempts, 1, "only the send itself was an attempt; four re-confirms and the drop were not");
      await r.tick();
      assert.notEqual(r.records("derisk")[0]!.status, "ABANDONED");
      assert.ok(r.fake.rungCalls("derisk") >= 2, "the dropped send was re-dispatched (and, the scripted world unchanged, re-armed)");
    } finally {
      await r.close();
    }
  });
});

describe("RV-send-4 · a long wait is told, measured from when it began, and told again", () => {
  it("a record that waits past each interval escalates once per interval", async () => {
    let t = Date.parse("2026-11-22T00:00:00Z");
    const r = await monitorRig({ waitingEscalateS: 600 }, { now: () => new Date(t) });
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 20);
      r.fake.default = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "FAILED", waiting: true, error: "another protect for this account is in flight" });
      const waits = () => r.escalations.filter((e) => /has waited \d+ s/.test(e.reasons.join(";"))).length;
      await r.tick();
      t += 300_000;
      await r.tick();
      assert.equal(waits(), 0);
      t += 301_000;
      await r.tick();
      assert.equal(waits(), 1, "past 600 s: told");
      t += 60_000;
      await r.tick();
      assert.equal(waits(), 1, "not every tick");
      t += 600_000;
      await r.tick();
      assert.equal(waits(), 2, "past 1200 s: told again");
    } finally {
      await r.close();
    }
  });
});

describe("RV-send-1 · a send queued past its caller's deadline is not broadcast", () => {
  it("sendByMs in the past: FAILED, nothing sent", async () => {
    const { evm, d } = dispatcherRig();
    evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    const r = await d.dispatch({ record: rec(PERP_ACCOUNT_A, "repay"), sendByMs: Date.now() - 1 });
    assert.equal(r.status, "FAILED");
    assert.match((r as { error: string }).error, /deadline passed while this send was queued/);
    assert.equal(evm.sent.length, 0);
  });
});

describe("RV-tests-2 · the head-age rule is wired through the monitor and the dispatcher", () => {
  it("the monitor: a head 300 s behind the host is UNKNOWN for every account, and nothing fires", async () => {
    const evm0 = new FakeHyperEvm();
    const headS = Number(evm0.chain.nowS);
    const r = await monitorRig({}, { now: () => new Date((headS + 300) * 1000), params: { maxHeadAgeS: 60 } });
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      r.evm.scene(PERP_ACCOUNT_A, 40);
      const t = await r.tick();
      assert.equal(t.outcomes[0]!.valuation, "UNKNOWN");
      assert.equal(r.fake.calls.length, 0);
    } finally {
      await r.close();
    }
  });
});

// ---- the backlog's K rows, closed 2026-11-23 --------------------------------------------------------------

describe("K-3 · an owner action's CoreWriter window is waited out", () => {
  it("an owner action at the head: the protect waits (not an attempt); actionDelayBlocks later it goes", async () => {
    const { evm, d } = dispatcherRig();
    const a = evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
    evm.scene(PERP_ACCOUNT_A, 10);
    a.lastOwnerActionBlock = evm.chain.blockNumber;
    const r1 = await d.dispatch({ record: rec(PERP_ACCOUNT_A, "repay") });
    assert.equal(r1.status, "FAILED");
    assert.equal((r1 as { waiting?: boolean }).waiting, true);
    assert.match((r1 as { error: string }).error, /the owner acted on this account at block/);
    assert.equal(evm.sent.length, 0);
    evm.advance(5n);
    const r2 = await d.dispatch({ record: rec(PERP_ACCOUNT_A, "repay") });
    assert.equal(r2.status, "SENT");
  });
});

describe("K-7 · the keeper checks its grants without waiting for a rung", () => {
  const live = (expiry: number): PerpsGrantSnapshot => ({ live: true, expiry, allowedRungs: 0b1110, topUpLeft: 1n, reduceLeft: 1n, reduceAllowed: true, maxSlippageBps: 50 });
  it("a key no one granted is told once; the check runs at most every interval; an expiry inside the window is told once", async () => {
    let t = Date.parse("2026-11-23T00:00:00Z");
    const r = await monitorRig({ grantCheckEveryS: 3_600, grantExpiryWarnS: 72 * 3_600 }, { now: () => new Date(t) });
    try {
      r.fake.mode = "keeper";
      r.fake.grant = { live: false, why: "the PerpGrant names another keeper (0x9999…)", expiry: 0, allowedRungs: 0, topUpLeft: 0n, reduceLeft: 0n, reduceAllowed: false, maxSlippageBps: 0 };
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B); // a healthy short: no rung fires
      const told = () => r.escalations.filter((e) => /cannot protect this short/.test(e.reasons.join(";"))).length;
      const expiring = () => r.escalations.filter((e) => /grant for this short expires in/.test(e.reasons.join(";"))).length;
      await r.tick();
      assert.equal(r.fake.grantReads, 1);
      assert.equal(told(), 1, "told without a rung firing");
      assert.equal(r.store.getAccount(A)!.grant?.active, false);
      t += 600_000;
      await r.tick();
      assert.equal(r.fake.grantReads, 1, "not re-read inside the interval");
      t += 3_600_000;
      await r.tick();
      assert.equal(r.fake.grantReads, 2);
      assert.equal(told(), 1, "still not live: not told again");
      // re-granted, with 30 days left: quiet
      r.fake.grant = live(Math.floor(t / 1000) + 30 * 86_400);
      t += 3_600_000;
      await r.tick();
      assert.equal(expiring(), 0);
      // the same grant, now 48 h from its expiry: told once
      const exp = Math.floor(t / 1000) + 50 * 3_600;
      r.fake.grant = live(exp);
      t += 3_600_000;
      await r.tick();
      assert.equal(expiring(), 1);
      t += 3_600_000;
      await r.tick();
      assert.equal(expiring(), 1, "once per expiry");
    } finally {
      await r.close();
    }
  });

  it("a dispatcher with no grantFor (observe-only) is never asked for one", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      const noGrant = r.fake as unknown as { grantFor?: unknown };
      noGrant.grantFor = undefined;
      await r.tick();
      assert.equal(r.fake.grantReads, 0);
    } finally {
      await r.close();
    }
  });
});

describe("K-8 · a switch between observe-only and keeper mode loses no rung", () => {
  it("the observe-only dispatcher leaves a keeper-mode send for a keeper; a fresh action is still refused by name", async () => {
    const d = new PerpsObserveOnlyDispatcher(new Logger(memorySink().sink, "debug", { svc: "test" }));
    const sent = await d.dispatch({ record: rec(PERP_ACCOUNT_A, "repay", { sentNonce: 3 }) });
    assert.equal(sent.status, "FAILED");
    assert.equal((sent as { waiting?: boolean }).waiting, true);
    const fresh = await d.dispatch({ record: rec(PERP_ACCOUNT_A, "repay") });
    assert.equal(fresh.status, "REFUSED");
    const conf = await d.confirm(rec(PERP_ACCOUNT_A, "repay", { status: "SENT", txHash: hashOf("out"), sentNonce: 3 }));
    assert.equal(conf.status, "SENT", "left SENT, so every in-flight guard still sees it (RK-wait-1)");
    assert.equal((conf as { note?: string }).note, OBSERVE_ONLY_SENT_NOTE);
    assert.equal((d as PerpsDispatcher).grantFor, undefined, "observe-only reads no grant (RK-tests-2)");
  });

  it("a rung an observe-only process refused re-arms once a keeper runs, and the keeper acts on it", async () => {
    const r = await monitorRig();
    try {
      r.fake.mode = "observe-only";
      const noGrant = r.fake as unknown as { grantFor?: unknown };
      noGrant.grantFor = undefined;
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      r.evm.scene(PERP_ACCOUNT_A, 40);
      r.fake.script.push(() => ({ status: "REFUSED", permanent: true, reason: "observe-only mode: no KEEPER_PERPS_PRIVATE_KEY configured" }));
      await r.tick(); // refused permanently
      await r.tick(); // resume: ABANDONED
      assert.equal(r.records("emergency")[0]!.status, "ABANDONED");
      assert.equal(r.fake.rungCalls("emergency"), 1);
      r.fake.mode = "keeper"; // the keeper is back
      await r.tick();
      assert.equal(r.fake.rungCalls("emergency"), 2, "the emergency close is sent");
    } finally {
      await r.close();
    }
  });
});

describe("RK-grant-1 · the expiry warning survives the dispatcher's own grant reads", () => {
  it("rungs firing every tick (each dispatch re-reads the grant): one unchanged grant drifts into the window and is told once", async () => {
    let t = Date.parse("2026-11-23T00:00:00Z");
    const r = await monitorRig({ grantCheckEveryS: 3_600, grantExpiryWarnS: 72 * 3_600, maxRungRefires: 100 }, { now: () => new Date(t) });
    try {
      r.fake.mode = "keeper";
      const E = Math.floor(t / 1000) + 73 * 3_600; // one expiry throughout
      r.fake.grant = { live: true, expiry: E, allowedRungs: 0b1110, topUpLeft: 1n, reduceLeft: 1n, reduceAllowed: true, maxSlippageBps: 50 };
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B, { spotE6: 0n });
      r.evm.scene(PERP_ACCOUNT_A, 20); // derisk fires and, the scripted world unchanged, re-fires every tick
      r.fake.default = (i) => (i.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: hashOf(i.record.key), note: "the reduce-only IOC did not fill" });
      const expiring = () => r.escalations.filter((e) => /grant for this short expires in/.test(e.reasons.join(";"))).length;
      for (let k = 0; k < 4; k++) {
        await r.tick();
        t += 30 * 60_000;
      }
      assert.equal(expiring(), 1, "crossed 72 h left between reads: told once");
      for (let k = 0; k < 4; k++) {
        await r.tick();
        t += 30 * 60_000;
      }
      assert.equal(expiring(), 1, "not again for the same expiry");
      assert.equal(r.store.getAccount(A)!.grantExpiryToldFor, E);
    } finally {
      await r.close();
    }
  });
});

describe("RK-wait-1 · a keeper's send left SENT across an observe-only spell is never sent beside", () => {
  it("SENT, then observe-only ticks with a deeper rung firing, then the keeper back: no second protect until the first is judged", async () => {
    const r = await monitorRig();
    try {
      r.fake.mode = "keeper";
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      r.evm.scene(PERP_ACCOUNT_A, 10);
      r.fake.script.push((i) => ({ status: "SENT", txHash: hashOf(i.record.key) }));
      await r.tick(); // repay SENT
      const r1 = r.records("repay")[0]!;
      r.fake.mode = "observe-only";
      r.fake.confirmScript.push((rc) => ({ status: "SENT", txHash: rc.txHash!, note: OBSERVE_ONLY_SENT_NOTE }));
      r.evm.scene(PERP_ACCOUNT_A, 20);
      await r.tick(); // observe-only: R1 stays SENT; derisk fires and waits behind it
      assert.equal(r.store.getDispatch(r1.key)!.status, "SENT");
      assert.equal(r.fake.rungCalls("derisk"), 0);
      r.fake.mode = "keeper";
      r.fake.confirmScript.push((rc) => ({ status: "SENT", txHash: rc.txHash!, note: "no receipt yet" }));
      await r.tick(); // keeper back, R1 still unmined
      assert.equal(r.store.getDispatch(r1.key)!.status, "SENT", "never superseded");
      assert.equal(r.fake.rungCalls("derisk"), 0, "nothing planned beside an unjudged send");
      await r.tick(); // R1 confirmed (default) → the derisk goes
      assert.ok(r.fake.rungCalls("derisk") >= 1);
    } finally {
      await r.close();
    }
  });

  it("a FAILED record that carries its send's nonce is in flight too: not superseded, nothing sent beside it", async () => {
    const r = await monitorRig();
    try {
      r.evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, PERP_OWNER_B);
      r.evm.scene(PERP_ACCOUNT_A, 10);
      r.fake.script.push(async (i) => {
        await i.persistBeforeSend?.({ nonce: 7, perp: { rung: 1, topUpE6: "1", reduceSz: "0", sziBefore: "-500", spotE6Before: "0" }, plan: {} as never });
        return { status: "FAILED", error: "send failed: timeout" };
      });
      r.fake.script.push(() => ({ status: "FAILED", waiting: true, error: "a transaction under the persisted nonce 7 is still unmined" }));
      await r.tick();
      const r1 = r.records("repay")[0]!;
      assert.equal(r1.sentNonce, 7);
      r.evm.scene(PERP_ACCOUNT_A, 20);
      await r.tick();
      assert.notEqual(r.store.getDispatch(r1.key)!.status, "SUPERSEDED");
      assert.equal(r.fake.rungCalls("derisk"), 0);
    } finally {
      await r.close();
    }
  });
});
