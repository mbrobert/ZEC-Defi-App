/**
 * Red team, v5 nonce design: a journaled version the node will never accept wedges its nonce — and every nonce above it
 * — for good. Fees have no ceiling: `sign` takes the RPC's fee estimate as given, and a replacement is priced at
 * +12.5 % over the NEWEST journaled version under the nonce (`bumpOf(newest)`), applied after `prepare` (so no
 * estimateGas balance check sees it). Every version is journaled BEFORE its broadcast, refused or not. Once the newest
 * version's maxFee × gas exceeds the keeper's balance, an honest node refuses it ("insufficient funds"); `unstick`
 * re-broadcasts it, and every later replacement — the record's own `pinTo`, the last resort's `inFlightOf` — is priced
 * above it, so nothing the keeper can sign under that nonce is ever affordable. Two ways in:
 *   1. a node that acknowledges and drops the keeper's sends for long enough that the compounding bumps pass the
 *      balance (here 1,000 × the base fee; ~59 bumps, one per two ticks: about an hour at the 30 s poll);
 *   2. one lying fee answer at a sign (here eth_maxPriorityFeePerGas = 10^24; in viem 2.56 an eth_fillTransaction
 *      answer is a single read that carries both fees and the gas, skipping estimateGas).
 * The rig's balance rule: the pooled node refuses a maxFee above the cap, as geth does for maxFee × gas > balance.
 * Asserts the SAFE outcome (the emergency mines once the node is honest), so it fails while the bug is there.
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

describe("red team v5: an unaffordable newest version wedges its nonce for good", () => {
  it("a node that accepts the keeper's sends and drops them for 200 ticks — the uncapped +12.5 % bumps pass the balance, and protection never comes back once the node is honest", async () => {
    const r = rig({ blockSeconds: 30n });
    const BALANCE_CAP = 1_000_000_000n; // 1,000 × the base fee: the keeper's balance / gas
    r.node.refuse = (tx) => (tx.maxFee > BALANCE_CAP ? `insufficient funds for gas * price + value: have 5000000000000000000 want ${tx.maxFee * 200_000n}` : null);
    await r.tick(); // discover; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10);
    await r.tick(); // the repay goes out
    r.evm.scene(PERP_ACCOUNT_A, 40); // and the short falls to the last resort, which never gives up
    // the dropping phase: every send is acknowledged and never propagated (the keeper's pool entries vanish)
    for (let i = 0; i < 200; i++) {
      await r.tick();
      r.node.pool.get(KEEPER)?.clear();
      await r.node.mine(3);
    }
    const st0 = r.store.snapshotPerpSends()!;
    const top = st0.sends.reduce((m, v) => (BigInt(v.maxFee) > m ? BigInt(v.maxFee) : m), 0n);
    // honest from here on: the node mines what it is sent; the short is still below the last resort
    for (let i = 0; i < 12; i++) {
      await r.tick();
      await r.node.mine();
    }
    await r.node.mine(2);
    const rungs = r.minedRungs(PERP_ACCOUNT_A);
    assert.ok(rungs.length > 0, `nothing mined after the node turned honest: newest maxFee ${top} (base ${r.node.baseFee}), ${st0.sends.length} versions under nonce(s) ${[...new Set(st0.sends.map((v) => v.nonce))].join(",")}; ${JSON.stringify(r.records())}`);
    assert.ok(rungs.includes(EMERGENCY), `the emergency never mined: ${JSON.stringify(rungs)} ${JSON.stringify(r.records())}`);
  });
});

describe("red team v5: one lying priority-fee read", () => {
  it("a single eth_maxPriorityFeePerGas answer of 10^24 at the repay's sign — protection still comes once reads are honest", async () => {
    const r = rig({ blockSeconds: 30n });
    const BALANCE_CAP = 10n ** 20n; // the keeper's balance / gas: any maxFee above it is refused by an honest node
    r.node.refuse = (tx) => (tx.maxFee > BALANCE_CAP ? `insufficient funds for gas * price + value: have 5000000000000000000 want ${tx.maxFee * 200_000n}` : null);
    await r.tick(); // discover; healthy
    r.evm.scene(PERP_ACCOUNT_A, 10);
    r.node.tipEstimate = 10n ** 24n; // ONE lying read: the repay's sign is the only fee read in this tick
    await r.tick();
    r.node.tipEstimate = 1_000n; // honest from here on
    for (let i = 0; i < 6; i++) {
      await r.node.mine();
      await r.tick();
    }
    r.evm.scene(PERP_ACCOUNT_A, 40);
    for (let i = 0; i < 12; i++) {
      await r.node.mine();
      await r.tick();
    }
    await r.node.mine(2);
    const st = r.store.snapshotPerpSends()!;
    const fees = st.sends.map((v) => `${v.nonce}:${v.kind}:${v.key?.split(":").at(-1) ?? "-"}:maxFee ${BigInt(v.maxFee) > 10n ** 21n ? "1e" + (v.maxFee.length - 1) : v.maxFee}`);
    const refused = r.node.submissions.filter((s) => /insufficient funds/.test(s.outcome)).length;
    assert.ok(r.minedRungs(PERP_ACCOUNT_A).length > 0 && r.minedRungs(PERP_ACCOUNT_A).includes(EMERGENCY), `no emergency mined (${refused} sends refused for funds): ${JSON.stringify(r.records())} journal ${JSON.stringify(fees)}`);
  });
});
