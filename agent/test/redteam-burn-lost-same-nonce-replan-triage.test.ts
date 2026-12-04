/**
 * VERIFIER BYPASS (sixth triage pass, 2026-12-03) of the RT-20261126-35 fix on main e135a12. The rig is
 * redteam-burn-lost-late-resend-triage.test.ts's (copied: not exported), plus `withheld`: the raw sends a withholding RPC
 * kept (never relayed to the node) and can broadcast later. Only this header, that rig field and the describe block are new.
 *
 * e135a12 holds a lost burn until max(firstSentAt + stall window, sentNonceAt + one burn's validity), where sentNonceAt is
 * meant to be the LATEST burn's time. But a re-send at the SAME nonce keeps sentNonceAt (third-pass rule, right for a
 * re-priced version: same call, same deadline). A withholding RPC that never relays the send leaves pending == latest, so
 * `replayGuard` reads "never reached the node" and the replay RE-PLANS a fresh closeLpAndBurn pinned to the same nonce, with
 * a fresh deadline (txDeadlineS from now). sentNonceAt stays at the first send, so the hold ends at first + stall window
 * while that fresh burn is valid until its own sentAt + validity. Re-sent at t+1790 and withheld, the burn is still valid at
 * t+1810, when the record goes lostPast and the Solana side acts in full; the RPC then broadcasts it and it lands. Both chains
 * answered one need (the row's Case B). Attack 2: the same across records through bridgeInFlightAgeS.
 *
 * Passing = the attack fails.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWalletClient, getAddress, keccak256, parseTransaction, toFunctionSelector, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { Keypair, PublicKey } from "@solana/web3.js";
import { CCTP_FINALITY_POLICY_DEFAULTS, HF_LADDER, KAMINO_ZCASH_MARKET, evmAddressToBytes32 } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchRecord } from "../src/store/keeperStore.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import type { Address } from "../src/types/evm.js";
import { KeeperBaseBurner } from "../src/solana/baseBurner.js";
import { KeeperSolanaDispatcher, lostBurnAgeS, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { SOLANA_LADDER } from "../src/solana/keeper.js";
import { SolanaMonitor } from "../src/solana/monitor.js";
import { BASE58_ID_CODEC, KeeperStore } from "../src/store/keeperStore.js";
import { NULL_ORACLE, OILSKIN_ERRORS, PK, ata, RESERVE_LEN, SF_ONE, obligationPda, type GrantView, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { expectedRecipientOf, type PairView } from "../src/solana/pair.js";
import type { SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot } from "../src/solana/valuation.js";
import { ACCOUNT_A, ACCOUNT_B, CBBTC, FACTORY, USDC, newMockChain } from "./fixtures.js";
import { MockOilskin } from "./mockOilskin.js";

const KEY = ("0x" + "42".repeat(32)) as Hex;
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const CFG = { deadlineMs: 1_000, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const SIG = "8".repeat(88);

/** fixM2-nonce-replay's burn rig (copied: not exported), plus `loseAnswers`: the RPC relays the send into the pool, then the answer is lost. */
function baseRig(recipient: Hex, ids: bigint[] = [1n, 2n, 3n, 4n]) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, 10n ** 30n);
  oil.setPositions(ACCOUNT_A, ids.map((id) => ({ id, poolId: POOL })));
  oil.defaultCloseYield = { usdc: 2_000_000_000n, other: 0n };
  oil.solanaRecipients.set(ACCOUNT_A.toLowerCase(), recipient);
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"]);
  const execute = chain.onSendRawTransaction!;
  const pool = new Map<number, Hex>();
  const relayed: { nonce: number; hash: Hex }[] = [];
  const faults = { loseAnswers: 0, failRecipientRead: 0, lagLogs: 0, dropSends: 0, sequencerHolds: false, mineBeforePendingRead: 0 };
  const sequencer = new Map<number, Hex>();
  const withheld: Hex[] = [];
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const pending = () => { let n = latest(); while (pool.has(n)) n += 1; return n; };
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
      // Verifier bypass (third pass, race): the held send mines just before the Nth pending-nonce read (the replay's
      // simulation has passed; its send's nonce is read next).
      if (String(p[1] ?? "latest") === "pending" && faults.mineBeforePendingRead > 0 && --faults.mineBeforePendingRead === 0) {
        for (let n = latest(); sequencer.has(n); n = latest()) { const raw = sequencer.get(n)!; sequencer.delete(n); await execute(raw); }
      }
      return `0x${(String(p[1] ?? "latest") === "pending" ? pending() : latest()).toString(16)}`;
    }
    if (args.method === "eth_call" && faults.failRecipientRead > 0) {
      const c = p[0] as { to?: string; data?: string; input?: string };
      const data = String(c?.data ?? c?.input ?? "");
      if (String(c?.to).toLowerCase() === ROUTER.toLowerCase() && data.startsWith(toFunctionSelector("solanaRecipient(address)"))) {
        faults.failRecipientRead -= 1;
        throw new Error("mock: the Base RPC withheld the solanaRecipient read");
      }
    }
    // Verifier bypass (second triage pass): a provider whose log index lags its head (or a load-balanced node behind the one
    // that answered the safe nonce) answers eth_getLogs with nothing for the newest blocks — no error, just an empty list.
    if (args.method === "eth_getLogs" && faults.lagLogs > 0) {
      faults.lagLogs -= 1;
      return [];
    }
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const nonce = parseTransaction(raw).nonce ?? 0;
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
      // Verifier bypass (third pass): a withholding RPC — the send is never relayed and never answered.
      if (faults.dropSends > 0) { faults.dropSends -= 1; relayed.push({ nonce, hash: keccak256(raw) }); withheld.push(raw); throw new Error("mock: the RPC withheld the send (never relayed, never answered)"); }
      // Verifier bypass (third pass): Base's public node keeps nothing in its own pool (keeperDispatcher.ts overKnown's own
      // note) — a send priced out waits at the sequencer, pending == latest, and a same-nonce re-send is refused underpriced.
      if (faults.sequencerHolds) {
        if (sequencer.has(nonce)) throw new Error("replacement transaction underpriced");
        sequencer.set(nonce, raw);
        relayed.push({ nonce, hash: keccak256(raw) });
        if (faults.loseAnswers > 0) { faults.loseAnswers -= 1; throw new Error("mock: the answer was lost after relay"); }
        return keccak256(raw);
      }
      pool.set(nonce, raw);
      relayed.push({ nonce, hash: keccak256(raw) });
      if (faults.loseAnswers > 0) { faults.loseAnswers -= 1; throw new Error("mock: the answer was lost after relay"); }
      return keccak256(raw);
    }
    return orig(args as never);
  };
  const mine = async () => { for (let n = latest(); pool.has(n); n = latest()) { const raw = pool.get(n)!; pool.delete(n); await execute(raw); } };
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 1_000 });
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, factory: FACTORY, reader, ladder: HF_LADDER, log: new Logger(memorySink().sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000) });
  const landed = () => oil.executed.filter((e) => e.mutate).length;
  return { chain, oil, dispatcher, relayed, faults, mine, landed, sequencer, withheld, execute };
}

function baseRecord(action: string, over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-09-06T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:${action}`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action, rung: action === "burn-emergency" ? "emergency" : "derisk", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

/** solana-dispatch-bridge's world (trimmed): 10 ZEC at $1,000, HF ≈ 1.10, no idle USDC, linked to ACCOUNT_A on Base. */
function solanaWorld() {
  const slot = 447_000_000n;
  const nowS = 1_789_000_000n;
  const account = Keypair.generate().publicKey;
  const keeper = Keypair.generate();
  const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
  const view: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: obligationPda(account), createdSlot: slot, entryHfBps: 0n, baseAccount: evmAddressToBytes32(ACCOUNT_A) };
  const reserve = (zec: boolean): ReserveView => {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return { slot, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n, liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? 1000 : 1), mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default };
  };
  const debtUsdc = 5_909n * ONE_USDC;
  const obligation: ObligationView = { slot, stale: false, priceStatus: 63, owner: account, lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve], zecDepositedCtokens: 10n * ONE_ZEC, usdcBorrowedAmountSf: debtUsdc * SF_ONE, depositedValueSf: usdSf(10_000), borrowFactorAdjustedDebtValueSf: usdSf(5_909), borrowedAssetsMarketValueSf: usdSf(5_909), allowedBorrowValueSf: usdSf(4_000), unhealthyBorrowValueSf: usdSf(6_500), hasDebt: true };
  const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: slot, unixTimestamp: nowS, priceUsd });
  const snapshot: SolanaSnapshot = { slot, nowS, obligation, zecReserve: reserve(true), usdcReserve: reserve(false), scopeZec: scope(430, 1000), scopeUsdc: scope(13, 1), independent: null, accountUsdc: 0n, accountZec: 0n };
  const grant: GrantView = { account, keeper: keeper.publicKey, version: 1, epoch: 0n, expiryTs: nowS + 86_400n, periodSecs: 86_400n, periodStartTs: nowS, repayUsdcPerPeriod: 10_000n * ONE_USDC, repayUsdcSpent: 0n, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs: 0b1111 };
  const reader = { discover: async () => [{ account, view }], snapshot: async () => snapshot, readGrant: async () => grant, tokenBalance: async () => 5_000n * ONE_USDC } as unknown as SolanaReader;
  const expectedRecipient = expectedRecipientOf(account);
  const pairView: PairView = { baseAccount: ACCOUNT_A, recipientOnBase: expectedRecipient, expectedRecipient, status: "linked" };
  const sent: Uint8Array[] = [];
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Uint8Array) => (sent.push(raw), SIG),
    confirmTransaction: async () => ({ value: { err: null } }),
    // Setup (founder's standing permission, 2026-12-02 triage): the keeper's own USDC and ZEC token accounts exist — since
    // RT-20261124-19 a missing one is created in a transaction of its own first.
    getAccountInfo: async (key: PublicKey) => {
      for (const mint of [PK.usdcMint, PK.zecMint]) {
        if (!key.equals(ata(keeper.publicKey, mint))) continue;
        const data = Buffer.alloc(165);
        mint.toBuffer().copy(data, 0);
        keeper.publicKey.toBuffer().copy(data, 32);
        return { owner: PK.tokenProgram, data, lamports: 1, executable: false };
      }
      return null;
    },
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(() => ({ owner: PK.klend, data: new Uint8Array(RESERVE_LEN) })),
  } as never;
  return { account, keeper, reader, view, snapshot, pair: { read: async () => pairView }, sent, connection, expectedRecipient };
}

/** The real chain of keeper code: KeeperSolanaDispatcher → KeeperBaseBurner → KeeperDispatcher.dispatchBurn (mock Base chain). */
function crossRig(opts: { ids?: bigint[]; fees?: unknown; now?: () => Date } = {}) {
  const w = solanaWorld();
  const b = baseRig(w.expectedRecipient, opts.ids);
  const log = new Logger(memorySink().sink, "debug");
  const burner = new KeeperBaseBurner({ base: b.dispatcher, fees: (opts.fees ?? null) as never, policy: CCTP_FINALITY_POLICY_DEFAULTS, collateralAssetForProbe: CBBTC, log });
  const deps: ConstructorParameters<typeof KeeperSolanaDispatcher>[0] = {
    connection: w.connection, reader: w.reader, programId: Keypair.generate().publicKey, keeper: w.keeper,
    rungs: [{ id: 0, disarmHf: 1.25 }, { id: 1, disarmHf: 1.18 }, { id: 2, disarmHf: 1.11 }, { id: 3, disarmHf: 1.07 }],
    rungIndex: () => 2,
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    saleDiscountBps: 0, keeperMaxSaleUsdc: 5_000n * ONE_USDC, planMarginBps: 50, confirmTimeoutMs: 2_000, idlErrors: OILSKIN_ERRORS, log,
    pair: w.pair, baseBurner: burner, attestation: null, bridgeStallS: 1800,
    ...(opts.now ? { now: opts.now } : {}),
    // Setup (founder's standing permission, 2026-12-02 triage): since Next up 54 a burn is routed only with a CCTP lookup table set.
    cctpLookupTable: Keypair.generate().publicKey,
    // Setup (founder's standing permission, 2026-12-02 triage; no assertion changed): since RT-20261126-6 a burn is sent
    // only when a second Solana source agrees — one that reads the same Account and obligation.
    // Setup (founder's standing permission, 2026-12-02 triage; no assertion changed): since the RT-20261126-6 triage fix the
    // second source also reads the grant — the same one.
    crossCheck: { readAccount: async () => w.view, snapshot: async () => w.snapshot, readGrant: w.reader.readGrant } as unknown as SolanaReader,
  };
  const d = new KeeperSolanaDispatcher(deps);
  return { w, b, d, deps };
}

function solRecord(account: PublicKey, over: Partial<SolanaDispatchRecord> = {}): SolanaDispatchRecord {
  const now = "2026-09-25T22:00:00.000Z";
  return { key: `${account.toBase58()}:1:1:emergency-unwind`, account: account.toBase58(), episode: 1, seq: 1, action: "emergency-unwind", rung: "emergency", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}


/** One lost emergency burn, landed on Base; returns what the next tick needs. */
async function lostEmergencyBurn(x: ReturnType<typeof crossRig>) {
  const pre: { nonce?: number }[] = [];
  x.b.faults.loseAnswers = 1;
  const rec = solRecord(x.w.account);
  const first = await x.d.dispatch({ record: rec, inFlightAgeS: null, persistBeforeBurn: async (i) => void pre.push(i) });
  assert.equal(first.status, "FAILED", JSON.stringify(first));
  await x.b.mine();
  assert.equal(x.b.landed(), 1, "the emergency burn landed: the whole LP is burned toward Solana");
  return { rec: { ...rec, status: "FAILED" as const, attempts: 1, sentNonce: pre[0]!.nonce }, firstHash: x.b.relayed[0]!.hash };
}



let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "rt35-hold-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A real SolanaMonitor over a real store, whose dispatcher is the real cross-chain chain above; the clock is the test's. */
async function monitorRig(x: ReturnType<typeof crossRig>, clock: { ms: number }, name: string) {
  const store = new KeeperStore<string, string>(join(dir, `${name}.json`), { idCodec: BASE58_ID_CODEC });
  await store.open();
  const log = new Logger(memorySink().sink, "debug");
  const monitor = new SolanaMonitor({
    reader: x.w.reader, store, ladder: SOLANA_LADDER, dispatcher: x.d, log,
    config: { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, lostBurnHoldS: 1800 },
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    simPayer: x.w.keeper.publicKey, now: () => new Date(clock.ms),
  });
  const createdAt = new Date(clock.ms).toISOString();
  const rec = solRecord(x.w.account, { createdAt, updatedAt: createdAt });
  await store.registerAccount({ account: x.w.account.toBase58(), owner: x.w.view.owner.toBase58(), discoveredAtBlock: 1n }, new Date(clock.ms));
  await store.mutate((s) => {
    const c = (s as unknown as { counters: { episode: number; dispatchSeq: number } }).counters;
    c.episode = Math.max(c.episode, 1);
    c.dispatchSeq = Math.max(c.dispatchSeq, 1);
    s.dispatches.push(rec as never);
  });
  const stored = () => store.getDispatch(rec.key)! as unknown as SolanaDispatchRecord;
  /** One attempt as the monitor runs it: its own intent (pre-send writes into the store), the real dispatcher, the status written back. */
  const attempt = async () => {
    const r = stored();
    const intent = (monitor as unknown as { dispatchIntent(r: unknown, l: Logger): Parameters<KeeperSolanaDispatcher["dispatch"]>[0] }).dispatchIntent(r, log);
    const out = await x.d.dispatch(intent);
    await store.mutate((s) => {
      const d = s.dispatches.find((q) => q.key === rec.key)!;
      if (out.status === "FAILED" || out.status === "REFUSED") d.status = out.status;
    });
    return out;
  };
  return { store, monitor, stored, attempt, close: () => store.close() };
}


async function twoRecordRig(x: ReturnType<typeof crossRig>, clock: { ms: number }, name: string) {
  const store = new KeeperStore<string, string>(join(dir, `${name}.json`), { idCodec: BASE58_ID_CODEC });
  await store.open();
  const log = new Logger(memorySink().sink, "debug");
  const monitor = new SolanaMonitor({
    reader: x.w.reader, store, ladder: SOLANA_LADDER, dispatcher: x.d, log,
    config: { concurrency: 1, unknownEscalationStreak: 2, maxDispatchAttempts: 3, maxResumePerTick: 25, dispatchDeadlineMs: 5_000, maxRungRefires: 2, lostBurnHoldS: 1800 },
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    simPayer: x.w.keeper.publicKey, now: () => new Date(clock.ms),
  });
  const createdAt = new Date(clock.ms).toISOString();
  const acct = x.w.account.toBase58();
  const derisk: SolanaDispatchRecord = { key: `${acct}:1:1:derisk`, account: acct, episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.1, status: "PENDING", attempts: 0, createdAt, updatedAt: createdAt };
  const emergency = solRecord(x.w.account, { key: `${acct}:1:2:emergency-unwind`, seq: 2, createdAt, updatedAt: createdAt });
  await store.registerAccount({ account: acct, owner: x.w.view.owner.toBase58(), discoveredAtBlock: 1n }, new Date(clock.ms));
  assert.equal(await store.beginEpisode(acct), 1, "the account is in episode 1 (its HF is below the emergency rung)");
  await store.mutate((s) => {
    const c = (s as unknown as { counters: { episode: number; dispatchSeq: number } }).counters;
    c.dispatchSeq = Math.max(c.dispatchSeq, 2);
    s.dispatches.push(derisk as never, emergency as never);
  });
  const stored = (key: string) => store.getDispatch(key)! as unknown as SolanaDispatchRecord;
  const attempt = async (key: string) => {
    const intent = (monitor as unknown as { dispatchIntent(r: unknown, l: Logger): Parameters<KeeperSolanaDispatcher["dispatch"]>[0] }).dispatchIntent(stored(key), log);
    const out = await x.d.dispatch(intent);
    await store.mutate((s) => {
      const d = s.dispatches.find((q) => q.key === key)!;
      if (out.status === "FAILED" || out.status === "REFUSED") d.status = out.status;
      if (out.status === "FAILED") d.attempts += 1;
    });
    return { out, intent };
  };
  return { store, monitor, stored, attempt, derisk: derisk.key, emergency: emergency.key, close: () => store.close() };
}

/** Burns that mined and succeeded (the mock records an executed call even when it reverts). */
function okBurns(x: ReturnType<typeof crossRig>): number {
  return x.b.relayed.filter((r) => x.b.chain.receipts.get(r.hash.toLowerCase())?.status === "0x1").length;
}

/** The attacker's RPC broadcasts the held burn only after its deadline: it mines and reverts. Both clocks move together. */
async function lateBroadcast(x: ReturnType<typeof crossRig>, clock: { ms: number }, s: number) {
  x.b.chain.nowS += BigInt(s);
  clock.ms += s * 1000;
  await x.b.mine();
}


/** Move both clocks without mining (the RPC keeps holding what it holds). */
function advance(x: ReturnType<typeof crossRig>, clock: { ms: number }, s: number) {
  x.b.chain.nowS += BigInt(s);
  clock.ms += s * 1000;
}

/** The withholding RPC broadcasts the LAST send it kept (both clocks unchanged). */
async function releaseLast(x: ReturnType<typeof crossRig>) {
  const raw = x.b.withheld.at(-1)!;
  await x.b.execute(raw);
}

describe("RT-20261126-35 bypass (verifier, sixth pass): a burn re-planned at the SAME nonce keeps the first send's time, so the hold ends while it can still land", () => {
  it("control: the same timeline, the withheld re-send broadcast only after its deadline — the Solana side acts once, no burn lands", async () => {
    const clock = { ms: 0 };
    const x = crossRig({ now: () => new Date(clock.ms) });
    clock.ms = Number(x.b.chain.nowS) * 1000;
    const m = await twoRecordRig(x, clock, "same-nonce-control");
    await m.store.mutate((s) => { s.dispatches = s.dispatches.filter((d) => d.key !== m.derisk); });
    x.b.faults.dropSends = 1;
    assert.equal((await m.attempt(m.emergency)).out.status, "FAILED");
    // Setup (founder's standing permission, 2026-12-02 triage; no assertion changed): the re-plan at t+1500 instead of
    // t+1790 — since the sixth-pass fix a re-plan is held to its own validity (txDeadlineS + CLOCK_DRIFT_MAX_S from when it
    // was persisted), so a re-plan at t+1790 is still held at t+1810 (that is the attack's exact state); at t+1500 it has
    // run out by t+1810.
    advance(x, clock, 1_500);
    x.b.faults.dropSends = 1;
    assert.equal((await m.attempt(m.emergency)).out.status, "FAILED");
    assert.equal(m.stored(m.emergency).sentNonce, 0, "re-planned at the same nonce");
    advance(x, clock, 310); // t+1810
    const out = await m.attempt(m.emergency);
    assert.equal(out.out.status, "CONFIRMED", JSON.stringify(out.out));
    advance(x, clock, 400); // the RPC broadcasts it 420 s after it was signed: past its deadline
    await releaseLast(x);
    assert.equal(okBurns(x), 0);
    await m.close();
  });

  it("the emergency record alone: re-planned at nonce 0 at t+1790 s and withheld; at t+1810 s the Solana side acts in full; the RPC then broadcasts the re-send inside its deadline and it lands", async () => {
    const clock = { ms: 0 };
    const x = crossRig({ now: () => new Date(clock.ms) });
    clock.ms = Number(x.b.chain.nowS) * 1000;
    const m = await twoRecordRig(x, clock, "same-nonce-alone");
    await m.store.mutate((s) => { s.dispatches = s.dispatches.filter((d) => d.key !== m.derisk); });
    const trace: string[] = [];
    x.b.faults.dropSends = 1;
    const a = await m.attempt(m.emergency);
    trace.push(`t+0 ${a.out.status} nonce ${m.stored(m.emergency).sentNonce} sentNonceAt ${m.stored(m.emergency).sentNonceAt}`);
    advance(x, clock, 1_790);
    x.b.faults.dropSends = 1;
    const b = await m.attempt(m.emergency);
    trace.push(`t+1790 ${b.out.status} nonce ${m.stored(m.emergency).sentNonce} sentNonceAt ${m.stored(m.emergency).sentNonceAt} sends signed ${x.b.withheld.length}`);
    advance(x, clock, 20);
    const c = await m.attempt(m.emergency);
    trace.push(`t+1810 ${c.out.status} ${"reason" in c.out ? c.out.reason : ""} ${"note" in c.out ? c.out.note : ""}`);
    const solanaActs = x.w.sent.length;
    advance(x, clock, 5); // t+1815: 25 s after the re-send was signed (deadline 120 s)
    await releaseLast(x);
    const landed = okBurns(x);
    trace.push(`solana sends ${solanaActs}, Base burns landed ${landed}`);
    console.log(`SAME-NONCE ALONE: ${trace.join(" | ")}`);
    assert.ok(!(solanaActs > 0 && landed > 0), `both chains answered the same need: the Solana side acted (${solanaActs} send) and the withheld Base re-send then landed (${landed}). Trace: ${trace.join(" | ")}`);
    await m.close();
  });

  it("two records: the de-risk record re-plans at nonce 0 at t+1790 s (withheld); the emergency rung at t+1810 s reads the de-risk burn past its hold and acts; the de-risk re-send then lands", async () => {
    const clock = { ms: 0 };
    const x = crossRig({ now: () => new Date(clock.ms) });
    clock.ms = Number(x.b.chain.nowS) * 1000;
    const m = await twoRecordRig(x, clock, "same-nonce-two");
    const trace: string[] = [];
    x.b.faults.dropSends = 1;
    const a = await m.attempt(m.derisk);
    trace.push(`t+0 derisk ${a.out.status} nonce ${m.stored(m.derisk).sentNonce}`);
    advance(x, clock, 1_790);
    x.b.faults.dropSends = 1;
    const b = await m.attempt(m.derisk);
    trace.push(`t+1790 derisk ${b.out.status} nonce ${m.stored(m.derisk).sentNonce} sentNonceAt ${m.stored(m.derisk).sentNonceAt}`);
    advance(x, clock, 20);
    const e = await m.attempt(m.emergency);
    trace.push(`t+1810 emergency ${e.out.status} inFlightAgeS=${e.intent.inFlightAgeS} ${"note" in e.out ? e.out.note : ""}${"reason" in e.out ? e.out.reason : ""}`);
    const solanaActs = x.w.sent.length;
    advance(x, clock, 10);
    await releaseLast(x);
    const landed = okBurns(x);
    trace.push(`solana sends ${solanaActs}, Base burns landed ${landed}`);
    console.log(`SAME-NONCE TWO: ${trace.join(" | ")}`);
    assert.ok(!(solanaActs > 0 && landed > 0), `both chains answered: the emergency rung acted on Solana (${solanaActs}) and the de-risk re-send then landed (${landed}). Trace: ${trace.join(" | ")}`);
    await m.close();
  });
});
