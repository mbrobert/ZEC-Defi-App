/**
 * Next up 110 (the perps half of RT-20261124-18): anyone can create accounts with the HyperEVM factory. The perps
 * keeper registers a discovery window in one store write, writes a tick's bookkeeping once, values accounts with a
 * short (or an UNKNOWN, an episode, never valued) every tick and accounts with no position on a bounded rotation —
 * and keeps an account the venue named in `ShortOpened` hot until a valuation written past the CoreWriter delay,
 * because the IOC order lands on HyperCore seconds after the EVM block that emitted it.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, getAbiItem, getAddress, keccak256, toHex, type Hex } from "viem";
import { accountCreatedEvent, hyperliquidPerpVenueAbi } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import type { PerpsDispatchIntent, PerpsDispatchRecord, PerpsDispatchResult, PerpsDispatcher } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs, type PerpsMonitorConfig } from "../src/perps/monitor.js";
import { PerpsReader, type PerpsIndependentPriceSource } from "../src/perps/reader.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_OWNER_A, SZ, VENUE } from "./perpsFixtures.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-perps-flood-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let n = 0;
const KEEPER = "0x1111111111111111111111111111111111111111" as Address;
const SETTLE = 10;

class FakeDispatcher implements PerpsDispatcher {
  calls: PerpsDispatchIntent[] = [];
  async dispatch(intent: PerpsDispatchIntent): Promise<PerpsDispatchResult> {
    this.calls.push(intent);
    return intent.record.action === "notify" ? { status: "NOTIFIED" } : { status: "CONFIRMED", txHash: keccak256(toHex(intent.record.key)) };
  }
  async confirm(record: PerpsDispatchRecord): Promise<PerpsDispatchResult> {
    return { status: "CONFIRMED", txHash: record.txHash! };
  }
}

const spam = (i: number) => getAddress("0x5a" + i.toString(16).padStart(38, "0")) as Address;
const spamOwner = (i: number) => getAddress("0xbad" + i.toString(16).padStart(37, "0")) as Address;

async function rig(K: number, over: Partial<PerpsMonitorConfig> = {}, independent: PerpsIndependentPriceSource | null = null, requireIndependent = false) {
  const evm = new FakeHyperEvm();
  const client = evm.chain.publicClient();
  const store = new KeeperStore<Address, Hex>(join(dir, `f${++n}.json`));
  await store.open();
  let writes = 0;
  const mutate = store.mutate.bind(store);
  store.mutate = ((fn: never) => ((writes += 1), mutate(fn))) as typeof store.mutate;
  const reader = new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent });
  const discovery = new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1_000, deadlineMs: 5_000 });
  const config: PerpsMonitorConfig = { concurrency: 4, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber, settleBlocks: SETTLE, ...over };
  const dispatcher = new FakeDispatcher();
  const monitor = new PerpsMonitor({
    reader,
    discovery,
    store,
    floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
    dispatcher,
    log: new Logger(memorySink().sink, "error"),
    config,
    valuationParams: { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent },
    notifier: { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) },
  });
  // the real user: an account with no short yet
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER, { szi: 0n, entry: null });
  for (let i = 1; i <= K; i++) evm.addAccount(spam(i), spamOwner(i), null, { szi: 0n, entry: null });
  const watchdog = new ProgressWatchdog({ stallMs: 60_000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  const tick = async () => {
    evm.advance();
    return monitor.tick(watchdog.beginTick());
  };
  const valued = (rep: { outcomes: { account: string; valuation: string }[] }, a: Address) =>
    rep.outcomes.some((o) => o.account.toLowerCase() === a.toLowerCase() && o.valuation !== "READ_FAILED");
  return { evm, store, monitor, tick, valued, writes: () => writes, dispatcher, close: () => store.close() };
}

/** The venue's `ShortOpened(account, …)` at the current block, as `open` emits it before the IOC lands on HyperCore. */
function shortOpened(evm: FakeHyperEvm, account: Address): void {
  const ev = getAbiItem({ abi: hyperliquidPerpVenueAbi, name: "ShortOpened" });
  const topics = encodeEventTopics({ abi: [ev], eventName: "ShortOpened", args: { account } as never }) as Hex[];
  const data = encodeAbiParameters([{ type: "uint64" }, { type: "uint64" }, { type: "uint32" }, { type: "uint32" }, { type: "uint64" }], [SZ, 1n, 4_350, 17_699, 1n]);
  evm.chain.logs.push({ address: VENUE, topics, data, blockNumber: evm.chain.blockNumber, logIndex: evm.chain.logs.length });
}

describe("Next up 110: a flood of minted accounts does not grow the perps keeper's per-tick cost", () => {
  it("discovery is one write per window; a quiet tick's writes and reads are the same at 150 and 300 minted accounts", async () => {
    const cost = async (K: number) => {
      const r = await rig(K);
      try {
        const w0 = r.writes();
        await r.tick();
        const discovery = r.writes() - w0;
        const w1 = r.writes();
        const c1 = r.evm.chain.calls.length;
        await r.tick();
        return { discovery, quietWrites: r.writes() - w1, quietReads: r.evm.chain.calls.length - c1 };
      } finally {
        await r.close();
      }
    };
    const none = await cost(0);
    const small = await cost(150);
    const big = await cost(300);
    assert.ok(big.discovery <= none.discovery + 2, `discovering 300 accounts cost ${big.discovery} writes (none: ${none.discovery})`);
    assert.equal(big.quietWrites, none.quietWrites, "a quiet tick's writes do not grow with minted accounts");
    assert.equal(big.quietReads, small.quietReads, `a quiet tick's reads grow with the flood (150: ${small.quietReads}, 300: ${big.quietReads})`);
  });

  it("a short opened through the venue behind 300 cold accounts is valued in the next tick", async () => {
    const r = await rig(300, { coldPerTick: 1 });
    try {
      await r.tick();
      shortOpened(r.evm, PERP_ACCOUNT_A);
      r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.szi = -SZ;
      const t = await r.tick();
      assert.ok(r.valued(t, PERP_ACCOUNT_A));
      assert.ok(t.evaluated <= 2, `the cold accounts were not all valued (${t.evaluated})`);
    } finally {
      await r.close();
    }
  });

  it("the CoreWriter delay: a short that lands on HyperCore blocks after ShortOpened is still watched when it lands", async () => {
    const r = await rig(300, { coldPerTick: 1 });
    try {
      await r.tick();
      shortOpened(r.evm, PERP_ACCOUNT_A); // the IOC is queued; no position yet
      for (let i = 0; i < SETTLE - 2; i++) {
        const t = await r.tick();
        assert.ok(r.valued(t, PERP_ACCOUNT_A), `tick ${i}: kept hot while the order may still land`);
      }
      r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.szi = -SZ; // it lands
      const t = await r.tick();
      assert.ok(r.valued(t, PERP_ACCOUNT_A), "valued the tick it landed");
      assert.equal(r.store.getAccount(PERP_ACCOUNT_A.toLowerCase() as Address)!.lastValuation, "OK");
    } finally {
      await r.close();
    }
  });

  it("an order that never fills: the name is spent once the delay has passed, and the account goes cold", async () => {
    const r = await rig(300, { coldPerTick: 1 });
    try {
      await r.tick();
      shortOpened(r.evm, PERP_ACCOUNT_A);
      for (let i = 0; i < SETTLE + 2; i++) await r.tick();
      const t = await r.tick();
      assert.equal(r.valued(t, PERP_ACCOUNT_A), false, "no short, the delay passed: back on the rotation");
    } finally {
      await r.close();
    }
  });

  it("a short opened around the venue (no event) is reached within ⌈cold / 16⌉ ticks", async () => {
    const r = await rig(300);
    try {
      await r.tick();
      r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!.szi = -SZ;
      let reached = false;
      for (let i = 0; i < Math.ceil(301 / 16) && !reached; i++) reached = r.valued(await r.tick(), PERP_ACCOUNT_A);
      assert.ok(reached);
    } finally {
      await r.close();
    }
  });

  it("an unreadable venue event scan values every account for that tick only", async () => {
    const r = await rig(100);
    try {
      await r.tick();
      await r.tick();
      let failing = true;
      const orig = r.evm.chain.request.bind(r.evm.chain);
      r.evm.chain.request = (async (args: { method: string; params?: unknown }) => {
        const q = (args.params as { address?: string }[] | undefined)?.[0];
        if (failing && args.method === "eth_getLogs" && q?.address?.toLowerCase() === VENUE.toLowerCase()) throw new Error("mock: refused");
        return orig(args);
      }) as typeof r.evm.chain.request;
      assert.equal((await r.tick()).evaluated, 101);
      failing = false;
      assert.ok((await r.tick()).evaluated <= 17);
    } finally {
      await r.close();
    }
  });

  it("review, High: a market-wide mark/oracle disagreement does not make accounts with no short UNKNOWN, so they stay cold", async () => {
    const r = await rig(300);
    try {
      await r.tick();
      r.evm.oracle = r.evm.oracle * 2n; // P2: mark and oracle far apart, for everyone
      let last = 0;
      for (let i = 0; i < 3; i++) last = (await r.tick()).evaluated;
      assert.ok(last <= 17, `${last} accounts valued: a pricing rule that no account without a short needs made them hot`);
    } finally {
      await r.close();
    }
  });

  it("review, High: the independent mark is fetched once per window (not per account), and only for accounts holding a short", async () => {
    let calls = 0;
    const src: PerpsIndependentPriceSource = { name: "counting", mark: async () => ((calls += 1), { markRaw: 1n, atS: 0, source: "counting" }) };
    const r = await rig(50, {}, src, true);
    try {
      r.evm.addAccount(getAddress("0x5eac000000000000000000000000000000000002") as Address, PERP_OWNER_A, KEEPER);
      r.evm.addAccount(getAddress("0x5eac000000000000000000000000000000000003") as Address, PERP_OWNER_A, KEEPER);
      await r.tick(); // 53 accounts valued, two of them with a short
      assert.equal(calls, 1, "one fetch for the tick, none for the 51 accounts with no short");
    } finally {
      await r.close();
    }
  });

  it("review round two: a failed independent-mark fetch is not reused for the other shorts", async () => {
    let calls = 0;
    const src: PerpsIndependentPriceSource = {
      name: "flaky",
      mark: async () => {
        calls += 1;
        if (calls === 1) throw new Error("429 Too Many Requests");
        return { markRaw: 1n, atS: 0, source: "flaky" };
      },
    };
    // one account at a time: shorts valued at the same moment share one in-flight fetch, its failure included; what
    // must hold is that the next one asks again
    const r = await rig(0, { concurrency: 1 }, src, true);
    try {
      r.evm.addAccount(getAddress("0x5eac000000000000000000000000000000000002") as Address, PERP_OWNER_A, KEEPER);
      r.evm.addAccount(getAddress("0x5eac000000000000000000000000000000000003") as Address, PERP_OWNER_A, KEEPER);
      await r.tick();
      assert.equal(calls, 2, "after the first fetch failed, the next short asked again — and the one after shared that answer");
    } finally {
      await r.close();
    }
  });
});
