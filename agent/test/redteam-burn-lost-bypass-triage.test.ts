/**
 * VERIFIER BYPASS of the RT-20261126-35 fix (triage 2026-12-03), built on the imported proof's rig. Original header:
 * RED TEAM RT-20261126-35 (Medium; merges hunt-6 candidates [4], [2], [9]): a Base burn whose send result is
 * lost after broadcast leaves a record with `sentNonce` and no `bridge`, and every layer reads that as
 * "nothing in flight".
 *
 * Attacker: none needed — a slow Base RPC or the dispatch deadline; a withholding Base RPC (relays
 * eth_sendRawTransaction, then never answers / errors) does it on every attempt.
 *
 *   A. The replay (replayGuard sees latest > sentNonce, re-plans against the unchanged Solana need) sends a
 *      SECOND closeLpAndBurn; the first burn is never adopted, so its USDC is never tracked or delivered.
 *   B. After an emergency burn landed, the replay finds no LP: REFUSED, and the Solana dispatcher (CC-2)
 *      answers the same rung again in the same tick — the keeper-funded sale — while the first burn's USDC
 *      sits untracked at Circle. Per the refuter on [2] the safe outcome is NOT "leave the position
 *      unprotected": it is that the first burn is adopted (the result carries its bridge, as the in-flight
 *      rule then waits on it) and the keeper does not act twice for one need.
 *
 * Each case has a control that passes today (the honest replay still acts; CC-2 still falls back).
 * Passing = the attack fails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
import { KeeperSolanaDispatcher, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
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
  const faults = { loseAnswers: 0, failRecipientRead: 0 };
  const latest = () => chain.txCount.get(KEEPER.toLowerCase()) ?? 0;
  const pending = () => { let n = latest(); while (pool.has(n)) n += 1; return n; };
  const orig = chain.request.bind(chain);
  chain.request = async (args: { method: string; params?: unknown }) => {
    const p = (args.params ?? []) as unknown[];
    if (args.method === "eth_getTransactionCount" && String(p[0]).toLowerCase() === KEEPER.toLowerCase()) {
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
    if (args.method === "eth_sendRawTransaction") {
      const raw = p[0] as Hex;
      const nonce = parseTransaction(raw).nonce ?? 0;
      if (nonce < latest()) throw new Error(`nonce too low: ${nonce} < ${latest()}`);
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
  return { chain, oil, dispatcher, relayed, faults, mine, landed };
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
function crossRig(opts: { ids?: bigint[]; fees?: unknown } = {}) {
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

describe("RT-20261126-35 bypass (verifier): a REFUSED earlier than the fix's adoption step still lets Solana answer the need again", () => {
  it("the fix's own path: an honest next tick adopts the landed burn (control, passes on main)", async () => {
    const x = crossRig();
    const { rec, firstHash } = await lostEmergencyBurn(x);
    const out = await x.d.dispatch({ record: rec, inFlightAgeS: null });
    assert.equal(out.status === "SENT" || out.status === "CONFIRMED" ? out.bridge?.burnTxHash : undefined, firstHash, JSON.stringify(out));
    assert.equal(x.w.sent.length, 0);
  });

  it("bypass 1: the withholding Base RPC fails the solanaRecipient read on the next tick — REFUSED before step 2c, and the Solana side sells/repays for the same need while the landed burn is untracked", async () => {
    const x = crossRig();
    const { rec, firstHash } = await lostEmergencyBurn(x);
    x.b.faults.failRecipientRead = 1;
    const out = await x.d.dispatch({ record: rec, inFlightAgeS: null });
    const bridge = out.status === "SENT" || out.status === "CONFIRMED" ? out.bridge : undefined;
    assert.equal(x.w.sent.length, 0, `attacker made the keeper act twice for one need: a Solana transaction in the same tick as the untracked burn ${firstHash} (${JSON.stringify(out)})`);
    assert.ok(bridge?.burnTxHash === firstHash || out.status === "FAILED", `the landed burn was neither adopted nor waited on: ${JSON.stringify(out)}`);
  });

  it("bypass 2: Circle's Standard minimum rises above the ceiling on the next tick — the burner REFUSES before dispatchBurn runs, and the Solana side answers the same need", async () => {
    const fees = { finalityInputs: async () => ({ fees: { fastMinFeeBps: 1, standardMinFeeBps: 20 }, allowance: null, notes: [] }) };
    let high = false;
    const switchable = { finalityInputs: async () => (high ? fees.finalityInputs() : { fees: null, allowance: null, notes: [] }) };
    const x = crossRig({ fees: switchable });
    const { rec, firstHash } = await lostEmergencyBurn(x);
    high = true;
    const out = await x.d.dispatch({ record: rec, inFlightAgeS: null });
    assert.equal(x.w.sent.length, 0, `the keeper acted twice for one need: a Solana transaction while burn ${firstHash} is out and untracked (${JSON.stringify(out)})`);
  });
});

/**
 * Review of RT-20261126-35 (3433d80, High) — not part of the imported proof: the lost burn is searched for on Base
 * (`KeeperDispatcher.searchLostBurn`, through `KeeperBaseBurner.searchLost`) before the Solana side does anything, on
 * every route, with the real chain of keeper code over the mock Base chain.
 */
describe("review of RT-20261126-35: the lost burn's search runs on every route, through the real Base dispatcher", () => {
  it("a landed lost burn is adopted though the rung's route never asks the burner (no CCTP_LOOKUP_TABLE)", async () => {
    // the first burn went out while a table was set; the next tick runs without one
    const y = crossRig();
    const { rec, firstHash } = await lostEmergencyBurn(y);
    const d = new KeeperSolanaDispatcher({ ...y.deps, cctpLookupTable: undefined });
    const out = await d.dispatch({ record: rec, inFlightAgeS: null });
    assert.equal(out.status, "SENT", JSON.stringify(out));
    assert.equal(out.status === "SENT" ? out.bridge?.burnTxHash : undefined, firstHash);
    assert.equal(y.w.sent.length, 0, "nothing on Solana");
    assert.equal(y.b.landed(), 1, "no second burn");
  });

  it("a lost burn still in the pool is waited on (a wait, nothing new relayed, nothing on Solana), then adopted once it mines", async () => {
    const x = crossRig();
    const pre: { nonce?: number }[] = [];
    x.b.faults.loseAnswers = 1;
    const rec0 = solRecord(x.w.account);
    const first = await x.d.dispatch({ record: rec0, inFlightAgeS: null, persistBeforeBurn: async (i) => void pre.push(i) });
    assert.equal(first.status, "FAILED", JSON.stringify(first));
    // the nonce was persisted just now (the monitor stamps it): inside the stall window
    const rec = { ...rec0, status: "FAILED" as const, attempts: 1, sentNonce: pre[0]!.nonce, sentNonceAt: new Date().toISOString() };
    const out = await x.d.dispatch({ record: rec, inFlightAgeS: null });
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    assert.equal((out as { waiting?: boolean }).waiting, true);
    assert.equal(x.b.relayed.length, 1, "nothing new relayed on Base");
    assert.equal(x.w.sent.length, 0, "nothing on Solana");
    await x.b.mine();
    const out2 = await x.d.dispatch({ record: rec, inFlightAgeS: null });
    assert.equal(out2.status === "SENT" ? out2.bridge?.burnTxHash : undefined, x.b.relayed[0]!.hash, JSON.stringify(out2));
    assert.equal(x.w.sent.length, 0);
  });

  it("searchLostBurn: a nonce mined at the safe head with no burn of THIS account is not-sent; an unused nonce is unresolved", async () => {
    const x = crossRig();
    await lostEmergencyBurn(x); // the keeper's nonce 0 mined: a burn of ACCOUNT_A
    const other = baseRecord("burn-emergency", { account: ACCOUNT_B.toLowerCase() as Address, key: `${ACCOUNT_B.toLowerCase()}:1:1:burn-emergency`, sentNonce: 0 });
    const notSent = await x.b.dispatcher.searchLostBurn(other);
    assert.equal(notSent.kind, "not-sent", JSON.stringify(notSent));
    const own = await x.b.dispatcher.searchLostBurn(baseRecord("burn-emergency", { sentNonce: 0 }));
    assert.equal(own.kind, "landed", JSON.stringify(own));
    const unused = await x.b.dispatcher.searchLostBurn(baseRecord("burn-emergency", { sentNonce: 1 }));
    assert.equal(unused.kind, "unresolved", JSON.stringify(unused));
  });
});
