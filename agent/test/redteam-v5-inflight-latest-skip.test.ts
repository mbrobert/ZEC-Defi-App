/**
 * Red team, v5 nonce design: the last resort plans BESIDE another rung's unmined protect on one high `latest` read.
 * `inFlightOf` skips a journaled protect whose receipt it cannot read when `n < latest` ("the node says spent ... the
 * last resort never waits on that"), and returns null: the emergency allocates a FRESH nonce above it instead of
 * replacing it. One lying (or one fresher-backend) latest read, with the receipt read coming from a backend that has
 * not seen it, is enough: the repay protect at n is still pooled, the emergency is pooled at n+1, and BOTH mine — the
 * emergency sized against a snapshot the repay's top-up has not moved (PK-8: the reserve counted twice, the grant's
 * budget charged for both). Rule 4 says exactly one of the two can mine.
 * Asserts the SAFE outcome (one of the two protects mines), so it fails while the bug is there.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvm } from "viem/chains";
import type { HfRungId } from "@zyo/shared";
import { accountCreatedEvent } from "../src/abi/oilskin.js";
import { Logger, memorySink } from "../src/log.js";
import { KeeperPerpsDispatcher, type PerpsDispatchRecord } from "../src/perps/dispatcher.js";
import { PerpsMonitor, perpLadderRungs } from "../src/perps/monitor.js";
import { PerpsReader } from "../src/perps/reader.js";
import { storePerpSendJournal } from "../src/perps/sendJournal.js";
import { AccountDiscovery } from "../src/services/discovery.js";
import { KeeperStore, emptyState } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ProgressWatchdog } from "../src/watchdog.js";
import { MempoolNode, type MempoolNodeOpts } from "./perpsMempoolNode.js";
import { FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, RESERVE0, VENUE, rung0 } from "./perpsFixtures.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const keeperAccount = privateKeyToAccount(KEY);
const KEEPER = keeperAccount.address.toLowerCase() as Address;
const NEVER_WRITTEN = join(dirname(fileURLToPath(import.meta.url)), "redteam-v5.never-written.json");
const REPAY = 1;
const DERISK = 2;
const EMERGENCY = 3;

function memoryStore(): KeeperStore {
  const store = new KeeperStore(NEVER_WRITTEN);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = store as any;
  s.open = async () => {
    s.state = emptyState();
    s.locked = true;
  };
  s.close = async () => {
    s.locked = false;
  };
  s.persist = async () => undefined;
  s.assertLockOurs = async () => undefined;
  s.assertUntampered = async () => undefined;
  return store;
}

function rig(o: MempoolNodeOpts & { seed?: number; accounts?: 1 | 2 } = {}) {
  const evm = new FakeHyperEvm();
  evm.addAccount(PERP_ACCOUNT_A, PERP_OWNER_A, KEEPER);
  if (o.accounts === 2) evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER);
  const node = new MempoolNode(evm, { coreWriterDelay: 1, ...o });
  if (o.seed) node.seed(KEEPER, o.seed);
  const client = evm.chain.publicClient();
  const wallet = createWalletClient({ account: keeperAccount, chain: hyperEvm, transport: evm.chain.transport() });
  const reader = () => new PerpsReader(client, VENUE, { deadlineMs: 5_000, independent: null });
  const valuationParams = { independentMaxAgeS: 120, oracleDeviationBps: 200, requireIndependent: false };
  const store = memoryStore();
  const d = new KeeperPerpsDispatcher({
    client,
    wallet,
    keeper: KEEPER,
    venue: VENUE,
    reader: reader(),
    valuationParams,
    deriskFractionBps: 3_333,
    planMarginBps: 50,
    actionDelayBlocks: 1,
    deadlineMs: 5_000,
    log: new Logger(memorySink().sink, "debug", { svc: "test" }),
    journal: storePerpSendJournal(store), // as the keeper wires it (perps/keeper.ts)
  });
  const monitor = new PerpsMonitor({
    reader: reader(),
    discovery: new AccountDiscovery(client, { factory: PERPS_FACTORY, event: accountCreatedEvent, argNames: { owner: "owner", account: "account" }, chunkBlocks: 1000, deadlineMs: 5000 }),
    store,
    floorLadder: perpLadderRungs(PARAMS.minEntryDistanceBps),
    dispatcher: d,
    log: new Logger(memorySink().sink, "debug"),
    config: { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5000, maxRungRefires: 2, discoveryFromBlock: evm.chain.blockNumber, waitingEscalateS: 600 },
    valuationParams,
    onEscalate: () => {},
  });
  const wd = new ProgressWatchdog({ stallMs: 10000, backoff: { initialMs: 10, maxMs: 100, factor: 2 } });
  let opened = false;
  const open = async () => {
    if (!opened) {
      await store.open();
      await d.init();
      opened = true;
    }
  };
  const tick = async () => {
    await open();
    await monitor.tick(wd.beginTick());
  };
  const records = () => store.listDispatches().map((r) => [r.account.slice(0, 8), r.rung, r.status, r.sentNonce, r.attempts, (r.error ?? "").slice(0, 90)]);
  const minedRungs = (account: Address) => node.protects(account).map((m) => node.rungOf(m));
  return { evm, node, d, store, tick, open, wallet, records, minedRungs };
}

let seq = 0;
const record = (account: Address, rung: HfRungId, over: Partial<PerpsDispatchRecord> = {}): PerpsDispatchRecord => ({
  key: `${account}:1:${++seq}:${rung}`,
  account,
  episode: 1,
  seq,
  action: rung === "repay" ? "repay" : rung === "emergency" ? "emergency" : "derisk",
  rung,
  hf: 1.5,
  status: "PENDING",
  attempts: 0,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
  disarmHf: rung0(rung).disarmHfBps / 10_000,
  ...over,
} as PerpsDispatchRecord);
void record; void assert; void describe; void it; void REPAY; void DERISK; void EMERGENCY; void PERP_ACCOUNT_B; void RESERVE0;

describe("red team v5: the last resort and an unmined protect both mine", () => {
  it("one latest read one past the repay's nonce at the emergency's inFlightOf — exactly one of the two protects mines", async () => {
    const r = rig({ seed: 10 });
    await r.open();
    r.evm.scene(PERP_ACCOUNT_A, 10);
    const repay = record(PERP_ACCOUNT_A, "repay");
    const first = await r.d.dispatch({ record: repay, persistBeforeSend: async () => {} });
    assert.equal(first.status, "SENT");
    assert.equal(r.node.pending(KEEPER), 11, "the repay is pooled at nonce 10, unmined");
    r.evm.scene(PERP_ACCOUNT_A, 40);
    r.node.script.latest = [11]; // ONE read: the first latest read of the emergency's dispatch (inFlightOf's)
    const em = await r.d.dispatch({ record: record(PERP_ACCOUNT_A, "emergency"), replaceInFlight: true, persistBeforeSend: async () => {} });
    assert.equal(em.status, "SENT");
    await r.node.mineAll();
    const rungs = r.minedRungs(PERP_ACCOUNT_A);
    const nonces = r.node.protects(PERP_ACCOUNT_A).map((m) => m.nonce);
    const asked = r.evm.sent.filter((x) => x.rung > 0).map((x) => `rung ${x.rung} topUp ${x.topUpE6} reduce ${x.reduceSz}`);
    const a = r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!;
    assert.equal(rungs.length, 1, `both the repay and the emergency mined for one need: rungs ${JSON.stringify(rungs)} at nonces ${JSON.stringify(nonces)}; asked ${JSON.stringify(asked)} against a reserve of ${RESERVE0} (spot after landing ${a.spotE6}; grant top-up spent ${a.grant!.topUpSpent})`);
  });
});
