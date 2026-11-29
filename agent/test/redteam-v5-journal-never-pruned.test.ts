/**
 * Red team, v5 nonce design: the send journal is never pruned on the happy path, so the keeper stops sending for good
 * after MAX_JOURNAL_VERSIONS (512) protects in its lifetime. `raiseFloor` is reached only through `minedAt` (a record
 * whose own txHash has no receipt, or the last resort's `inFlightOf` scan of its own account) and `corroboratedSkip`.
 * A protect that mines and is confirmed by its own hash never raises the floor, so every version stays above it and
 * `applyAdd` refuses the 513th sign — for every account. A new account whose short reaches the LAST RESORT is not
 * rescued: its `inFlightOf` scans only its own (absent) versions, so nothing raises the floor and its sign is refused.
 * Asserts the SAFE outcomes (the 513th repay goes out; the new account's emergency mines), so it fails while the bug is
 * there. In-memory store, the store-backed journal as perps/keeper.ts wires it; nothing leaves the process.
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

describe("red team v5: the send journal fills on the happy path", () => {
  it("after 512 ordinary fire → mine → confirm episodes, a 513th repay and another account's emergency still go out", { timeout: 600_000 }, async () => {
    const r = rig({ seed: 10 });
    await r.tick(); // discover; healthy
    const a = r.evm.accounts.get(PERP_ACCOUNT_A.toLowerCase())!;
    let failure = "";
    for (let i = 0; i < 513; i++) {
      // a fresh need: the short at +10 % (the repay rung), the reserve and the period budget refilled by the owner
      a.spotE6 = RESERVE0;
      a.grant!.topUpSpent = 0n;
      r.evm.scene(PERP_ACCOUNT_A, 10);
      await r.tick(); // the repay fires and is SENT
      const fired = r.store.listDispatches().at(-1)!;
      if (fired.status !== "SENT") {
        const st0 = r.store.snapshotPerpSends()!;
        failure = `episode ${i}: the repay is ${fired.status}: ${fired.error ?? ""} (journal floor ${st0.floor}, next ${st0.next}, ${st0.sends.length} versions)`;
        break;
      }
      await r.node.mine(2); // it mines; its CoreWriter action lands
      await r.tick(); // confirmed by its own hash
      assert.equal(r.store.listDispatches().at(-1)!.status, "CONFIRMED");
      r.evm.scene(PERP_ACCOUNT_A, 0);
      await r.tick(); // healthy: the episode ends
    }
    // account A closes its short; a new account B is opened and its short goes straight to the last resort
    a.szi = 0n;
    r.evm.addAccount(PERP_ACCOUNT_B, PERP_OWNER_B, KEEPER, {}, { block: r.evm.chain.blockNumber + 1n });
    await r.node.mine();
    await r.tick(); // discover B
    r.evm.scene(PERP_ACCOUNT_B, 40);
    for (let i = 0; i < 8; i++) {
      await r.tick();
      await r.node.mine();
    }
    await r.node.mine(2);
    const st = r.store.snapshotPerpSends()!;
    const bRecs = r.store.listDispatches({ account: PERP_ACCOUNT_B }).map((x) => [x.rung, x.status, x.sentNonce, x.attempts, (x.error ?? "").slice(0, 160)]);
    const bOk = r.minedRungs(PERP_ACCOUNT_B).includes(EMERGENCY);
    assert.ok(failure === "" && bOk, `513th repay: ${failure || "sent"}; account B's emergency ${bOk ? "mined" : `never mined: ${JSON.stringify(bRecs)}`} (journal floor ${st.floor}, ${st.sends.length} versions)`);
  });
});
