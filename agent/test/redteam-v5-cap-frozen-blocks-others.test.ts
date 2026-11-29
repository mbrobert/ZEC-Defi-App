/**
 * Red team, v5 nonce design: a protect frozen at the attempt cap blocks every OTHER account's last resort. A non-last-
 * resort record at `maxDispatchAttempts` whose send may be out is held: `resumePending` asks `sendSettled` and
 * `continue`s — it is never dispatched again, so its own `pinTo` replacement is never made. If its protect is priced
 * under the base fee (a 2× base-fee spike the attacker sustains, after a node that dropped its sends brought it to the cap), it can never mine, and every nonce above it — every other
 * account's protect, their emergencies included — queues behind it: another account's `resolve` judges only its OWN
 * nonce (`aged` needs latest === sent; `under` reads its own newest), `unstick` re-broadcasts the same underpriced
 * bytes, and `inFlightOf` scans only the emergency's own account. S4 covers the same account only.
 * Asserts the SAFE outcome (account B's emergency mines while the spike lasts), so it fails while the bug is there.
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
import { A_40, MARK_10, MARK_40, sceneHealth, FakeHyperEvm, PARAMS, PERPS_FACTORY, PERP_ACCOUNT_A, PERP_ACCOUNT_B, PERP_OWNER_A, PERP_OWNER_B, RESERVE0, VENUE, rung0 } from "./perpsFixtures.js";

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

describe("red team v5: one account's frozen, underpriced protect wedges another account's last resort", () => {
  it("A's repay held at the cap under a sustained 2× base-fee spike — B's emergency still mines", async () => {
    const r = rig({ blockSeconds: 30n, accounts: 2 });
    const b = r.evm.accounts.get(PERP_ACCOUNT_B.toLowerCase())!;
    b.accountValueE6 = 3n * b.accountValueE6; // B healthy while A's short is at the repay rung
    await r.tick(); // discover both; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10); // the mark moves; only A crosses (repay)
    b.accountValueE6 = 3n * 3_900_000_000n;
    await r.tick(); // A's repay is pooled at nonce 0 (attempt 1)
    // a node that acknowledges and drops the keeper's sends for a few minutes: A's own replacements (each a counted
    // attempt) bring it to the cap with a send out
    for (let i = 0; i < 20; i++) {
      const a = r.store.listDispatches({ account: PERP_ACCOUNT_A })[0]!;
      if (a.attempts >= 3 && a.status === "SENT") break;
      r.node.pool.get(KEEPER)?.clear();
      await r.node.mine(3);
      await r.tick();
    }
    const atCap = r.store.listDispatches({ account: PERP_ACCOUNT_A })[0]!;
    assert.ok(atCap.attempts >= 3 && atCap.status === "SENT", `rig: A's repay did not reach the cap with a send out: ${JSON.stringify(r.records())}`);
    // the node is honest again, but the base fee spikes (2 × — sustained) above A's pooled, already-signed replacement
    r.node.baseFee = 2n * r.node.baseFee;
    for (let i = 0; i < 6; i++) {
      await r.node.mine();
      await r.tick();
    }
    const aRec = r.store.listDispatches({ account: PERP_ACCOUNT_A })[0]!;
    // B's short falls to its last resort at the same mark (its account value cut to the +40 % scene's distance)
    const target = sceneHealth(MARK_40, A_40).hfBps;
    let lo = 0n;
    let hi = b.accountValueE6;
    while (hi - lo > 1_000n) {
      const mid = (lo + hi) / 2n;
      if (sceneHealth(MARK_10, mid).hfBps <= target) lo = mid;
      else hi = mid;
    }
    b.accountValueE6 = lo;
    for (let i = 0; i < 12; i++) {
      await r.tick();
      await r.node.mine();
    }
    const bRecs = r.store.listDispatches({ account: PERP_ACCOUNT_B }).map((x) => [x.rung, x.status, x.sentNonce, x.attempts, (x.error ?? "").slice(0, 120)]);
    const pooled = r.node.pooled(KEEPER).map((t) => `${t.nonce}:${t.kind}:maxFee ${t.maxFee}`);
    assert.ok(r.minedRungs(PERP_ACCOUNT_B).includes(EMERGENCY), `B's emergency never mined (base fee ${r.node.baseFee}); A's repay: ${aRec.status} attempts ${aRec.attempts} "${(aRec.error ?? "").slice(0, 120)}"; B: ${JSON.stringify(bRecs)}; pool ${JSON.stringify(pooled)}`);
  });
});
