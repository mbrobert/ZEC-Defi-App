/**
 * Red team RT-20261127-51 (Low), against RT-20261127-2's fix (85dbdf3 program, f7ed70b keeper).
 * The fix makes the program accept whatever oracles each reserve's config names, passed as extra accounts. The keeper
 * sends `keeper_protect` as a LEGACY transaction (src/solana/dispatcher.ts, no address lookup table), where every
 * account costs 32 bytes and the transaction must fit Solana's 1,232-byte packet. With both reserve farms on
 * (RT-20261124-27) and three more oracles on the ZEC reserve (Pyth, Switchboard price and TWAP: one
 * `update_reserve_config` each by Kamino's market owner), a REPAY-ONLY rung from the account's idle USDC can no
 * longer be sent at all: keeper protection is off while klend and liquidators keep working.
 *
 * Harness: copied from solana-dispatch-bridge.test.ts (pair unlinked, so the rung is answered on Solana), with the
 * deployment's address lookup table configured: the table exists and holds the Kamino context, and still the protect
 * is built as a legacy transaction.
 * Passing = the attack fails: the keeper's protect goes out under every oracle configuration a reserve can name.
 */
import { describe, it } from "node:test";
import type { KeeperEvent, Notifier } from "../src/notify/notifier.js";
import assert from "node:assert/strict";
import { AddressLookupTableAccount, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
// The deploy-time table both cross-chain transactions already ride (docs/SOLANA-DEPLOY.md §2b): its Kamino context, as
// solana/scripts/lookup-table.mjs `requiredAddresses()` lists it (call-shape edit when adopted as the regression: the
// agent suite compiles with tsc and cannot import that .mjs, so the same addresses come from the agent's own pins).
const TABLE_KEY = Keypair.generate().publicKey;
const TABLE = new AddressLookupTableAccount({ key: TABLE_KEY, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: [PK.klend, PK.market, lendingMarketAuthority(), PK.zecReserve, PK.usdcReserve, PK.zecMint, PK.usdcMint, PK.zecLiquiditySupply, PK.zecCollateralMint, PK.zecCollateralSupply, PK.usdcLiquiditySupply, PK.usdcFeeVault, new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), PK.farms, new PublicKey("Sysvar1nstructions1111111111111111111111111"), PK.tokenProgram, SystemProgram.programId] } });
import { KAMINO_ZCASH_MARKET, evmAddressToBytes32 } from "@zyo/shared";
const SCOPE_FEED = new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices);
import type { BurnResult } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { KeeperSolanaDispatcher, type BaseBurner, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { NULL_ORACLE, OILSKIN_ERRORS, PK, RESERVE_LEN, SF_ONE, ata, lendingMarketAuthority, obligationPda, type GrantView, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { expectedRecipientOf, type PairReader, type PairView } from "../src/solana/pair.js";
import type { SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot } from "../src/solana/valuation.js";

const BASE = "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const;
const BURN_TX = ("0x" + "ab".repeat(32)) as `0x${string}`;
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIG = B58[7]!.repeat(88);

/** One position at the price given: 10 ZEC, a debt that puts it in the de-risk band, no idle USDC. */
function world(opts: { zecUsd?: number; debtUsdc?: bigint; idleUsdc?: bigint; allowedRungs?: number; keeperUsdc?: bigint; keeperAtasExist?: boolean; keeperZecSystemOwned?: boolean } = {}) {
  const zecUsd = opts.zecUsd ?? 1000;
  const collateralZec = 10n * ONE_ZEC;
  const debtUsdc = opts.debtUsdc ?? 5_909n * ONE_USDC; // HF = 6,500 / 5,909 ≈ 1.10 — under the de-risk rung (1.11), above the emergency (1.07)
  const idleUsdc = opts.idleUsdc ?? 0n;
  const slot = 447_000_000n;
  const nowS = 1_789_000_000n;
  const account = Keypair.generate().publicKey;
  const keeper = Keypair.generate();
  const view: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: obligationPda(account), createdSlot: slot, entryHfBps: 0n, baseAccount: evmAddressToBytes32(BASE) };
  const reserve = (zec: boolean): ReserveView => {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return { slot, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n, liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? zecUsd : 1), mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: SCOPE_FEED, scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default };
  };
  const collateralUsd = (Number(collateralZec) / 1e8) * zecUsd;
  const debtUsd = Number(debtUsdc) / 1e6;
  const obligation: ObligationView = { slot, stale: false, priceStatus: 63, owner: account, lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve], zecDepositedCtokens: collateralZec, usdcBorrowedAmountSf: debtUsdc * SF_ONE, depositedValueSf: usdSf(collateralUsd), borrowFactorAdjustedDebtValueSf: usdSf(debtUsd), borrowedAssetsMarketValueSf: usdSf(debtUsd), allowedBorrowValueSf: usdSf(collateralUsd * 0.4), unhealthyBorrowValueSf: usdSf(collateralUsd * LT), hasDebt: true };
  const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: slot, unixTimestamp: nowS, priceUsd });
  const snapshot: SolanaSnapshot = { slot, nowS, obligation, zecReserve: reserve(true), usdcReserve: reserve(false), scopeZec: scope(430, zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: idleUsdc, accountZec: 0n };
  const grant: GrantView = { account, keeper: keeper.publicKey, version: 1, epoch: 0n, expiryTs: nowS + 86_400n, periodSecs: 86_400n, periodStartTs: nowS, repayUsdcPerPeriod: 10_000n * ONE_USDC, repayUsdcSpent: 0n, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs: opts.allowedRungs ?? 0b1111 };
  const reader = {
    discover: async () => [{ account, view }],
    snapshot: async () => snapshot,
    readGrant: async () => grant,
    tokenBalance: async () => opts.keeperUsdc ?? 5_000n * ONE_USDC,
  } as unknown as SolanaReader;
  const pairView: PairView = { baseAccount: BASE, recipientOnBase: expectedRecipientOf(account), expectedRecipient: expectedRecipientOf(account), status: "unlinked" };
  const pair: PairReader = { read: async () => pairView };
  const sent: Uint8Array[] = [];
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Uint8Array) => {
      sent.push(raw);
      return SIG;
    },
    confirmTransaction: async () => ({ value: { err: null } }),
    getAddressLookupTable: async (key: PublicKey) => ({ value: key.equals(TABLE_KEY) ? TABLE : null }),
    // RT-20261124-19: the keeper's own USDC and ZEC token accounts exist unless a case says otherwise; every other
    // single-account read answers nothing, as before.
    getAccountInfo: async (key: PublicKey) => {
      // Review of bb14771: anyone can pre-fund an ATA address with lamports, leaving a System-owned, empty account
      // there — it exists, but it is not the token account the program requires.
      if (opts.keeperZecSystemOwned && key.equals(ata(keeper.publicKey, PK.zecMint))) return { data: Buffer.alloc(0), owner: SystemProgram.programId, lamports: 890_880, executable: false };
      if (!(opts.keeperAtasExist ?? true)) return null;
      for (const mint of [PK.usdcMint, PK.zecMint]) {
        if (!key.equals(ata(keeper.publicKey, mint))) continue;
        const data = Buffer.alloc(165); // an SPL token account: mint at 0..32, owner at 32..64
        mint.toBuffer().copy(data, 0);
        keeper.publicKey.toBuffer().copy(data, 32);
        return { data, owner: PK.tokenProgram, lamports: 2_039_280, executable: false };
      }
      return null;
    },
    // RT-20261124-27: the dispatcher reads both reserves' farm fields fresh; neither has a farm (mainnet today)
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(() => ({ owner: PK.klend, data: new Uint8Array(RESERVE_LEN) })),
  } as never;
  return { account, keeper, view, snapshot, grant, reader, pair, sent, connection, nowS };
}

function record(account: PublicKey, over: Partial<SolanaDispatchRecord> = {}): SolanaDispatchRecord {
  const now = "2026-09-25T22:00:00.000Z";
  return { key: `${account.toBase58()}:1:1:derisk`, account: account.toBase58(), episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

function rig(w: ReturnType<typeof world>, burnerScript: (input: Parameters<BaseBurner["dispatch"]>[0]) => BurnResult, table: PublicKey | null = TABLE_KEY) {
  const sink = memorySink();
  const events: KeeperEvent[] = [];
  const burnerCalls: Parameters<BaseBurner["dispatch"]>[0][] = [];
  const burner: BaseBurner = {
    dispatch: async (input) => {
      burnerCalls.push(input);
      return burnerScript(input);
    },
    confirm: async () => ({ status: "FAILED", error: "not used here" }),
  };
  const d = new KeeperSolanaDispatcher({
    connection: w.connection,
    reader: w.reader,
    programId: Keypair.generate().publicKey,
    keeper: w.keeper,
    rungs: [{ id: 0, disarmHf: 1.25 }, { id: 1, disarmHf: 1.18 }, { id: 2, disarmHf: 1.11 }, { id: 3, disarmHf: 1.07 }],
    rungIndex: () => 2,
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    saleDiscountBps: 0,
    keeperMaxSaleUsdc: 5_000n * ONE_USDC,
    planMarginBps: 50,
    confirmTimeoutMs: 2_000,
    idlErrors: OILSKIN_ERRORS,
    log: new Logger(sink.sink, "debug"),
    pair: w.pair,
    baseBurner: burner,
    attestation: null,
    bridgeStallS: 1800,
    cctpLookupTable: table, // the deployment HAS the table (it must, for the cross-chain path)
    notifier: { channels: ["test"], hasPersonChannel: true, failures: 0, deliver: async (e: KeeperEvent) => (events.push(e), { personReached: true }) } as unknown as Notifier,
  });
  return { d, burnerCalls, events, lines: sink.lines as string[] };
}


const FARM_COLLATERAL = 64; // agent/src/solana/farms.ts RESERVE_FARM_COLLATERAL
const FARM_DEBT = 96; // RESERVE_FARM_DEBT
/** Reserve bytes naming `extra` Pyth / Switchboard price / Switchboard TWAP accounts beside its Scope feed, and a farm. */
function reserveBytes(farmOffset: number, extra: PublicKey[]): Uint8Array {
  const d = new Uint8Array(RESERVE_LEN);
  SCOPE_FEED.toBuffer().copy(d, 5112);
  [5224, 5160, 5192].forEach((o, i) => (extra[i] ?? NULL_ORACLE).toBuffer().copy(d, o));
  Keypair.generate().publicKey.toBuffer().copy(d, farmOffset);
  return d;
}
function withOracles(w: ReturnType<typeof world>, zecExtra: PublicKey[]) {
  const zec = reserveBytes(FARM_COLLATERAL, zecExtra);
  const usdc = reserveBytes(FARM_DEBT, []);
  (w.connection as unknown as { getMultipleAccountsInfo: unknown }).getMultipleAccountsInfo = async (keys: PublicKey[]) =>
    keys.map((k) =>
      k.equals(PK.zecReserve) ? { owner: PK.klend, data: zec } : k.equals(PK.usdcReserve) ? { owner: PK.klend, data: usdc } : { owner: PK.farms, data: new Uint8Array(1) }, // farm user states exist
    );
}

describe("RT-20261127-51: the keeper's protect under the reserves' oracle configs (both farms on)", () => {
  it("control: today's shape (one Scope feed each) — the repay rung goes out", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, []);
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1);
  });

  it("EXPLOIT: three more oracles on the ZEC reserve — the repay rung can no longer be sent", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, [Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey]);
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null }).catch((e: unknown) => ({ status: "THREW", error: String(e) }));
    assert.equal(out.status, "CONFIRMED", `the keeper's protection did not go out: ${JSON.stringify(out)}`);
    for (const raw of w.sent) assert.ok(raw.length <= 1232, `a ${raw.length}-byte transaction`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The fix's own cases (Next up 77): the legacy protect never depends on the table; an over-size one without a usable
// table is a named FAILED, never a throw that stops the tick.
// ---------------------------------------------------------------------------------------------------------------------
const THREE = () => [Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey];
const go = (r: ReturnType<typeof rig>, w: ReturnType<typeof world>) =>
  r.d.dispatch({ record: record(w.account), inFlightAgeS: null }).catch((e: unknown) => ({ status: "THREW", error: String(e) }) as const);

describe("Next up 77: keeper_protect as v0 only when legacy is over the limit", () => {
  it("today's shape stays a LEGACY transaction even with a table configured, and never reads the table", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, []);
    let tableReads = 0;
    (w.connection as unknown as { getAddressLookupTable: unknown }).getAddressLookupTable = async () => ((tableReads += 1), { value: TABLE });
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const out = await go(r, w);
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1);
    assert.doesNotThrow(() => Transaction.from(w.sent[0]!), "a legacy transaction");
    assert.equal(tableReads, 0, "a protect that fits never depends on the table");
  });

  it("an over-size protect goes out as v0 over the lookup table, under the packet limit, with the persisted signature the one sent", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, THREE());
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const persisted: string[] = [];
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeSend: async (i: { signature: string }) => { persisted.push(i.signature); } } as never);
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    const v = VersionedTransaction.deserialize(w.sent[0]!);
    assert.deepEqual(persisted, [base58(v.signatures[0]!)], "the signature written before the send is the transaction's own");
    assert.equal(v.version, 0);
    assert.ok(v.message.addressTableLookups.some((l) => l.accountKey.equals(TABLE_KEY)), "it rides the deploy-time table");
    assert.ok(w.sent[0]!.length <= 1232);
  });

  it("an over-size protect with NO table configured is a named FAILED, not a throw, and nothing is sent", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, THREE());
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }), null);
    const out = await go(r, w);
    assert.equal(out.status, "FAILED", JSON.stringify(out));
    if (out.status === "FAILED") assert.match(out.error, /over Solana's 1232-byte limit.*CCTP_LOOKUP_TABLE/);
    assert.equal(w.sent.length, 0);
  });

  it("an over-size protect whose table read throws is a named FAILED, not a throw", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, THREE());
    (w.connection as unknown as { getAddressLookupTable: unknown }).getAddressLookupTable = async () => {
      throw new Error("RPC down");
    };
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const out = await go(r, w);
    assert.equal(out.status, "FAILED", JSON.stringify(out));
    if (out.status === "FAILED") assert.match(out.error, /over Solana's 1232-byte limit.*no address lookup table could be used/);
    assert.equal(w.sent.length, 0);
  });

  it("a deactivated table is a named FAILED and is not kept", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, THREE());
    const dead = new AddressLookupTableAccount({ key: TABLE_KEY, state: { ...TABLE.state, deactivationSlot: 5n } });
    let reads = 0;
    (w.connection as unknown as { getAddressLookupTable: unknown }).getAddressLookupTable = async () => ((reads += 1), { value: reads === 1 ? dead : TABLE });
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const first = await go(r, w);
    assert.equal(first.status, "FAILED", JSON.stringify(first));
    if (first.status === "FAILED") assert.match(first.error, /deactivated/);
    const second = await go(r, w);
    assert.equal(second.status, "CONFIRMED", "the next dispatch re-read the (replaced) table");
    assert.equal(reads, 2);
  });

  it("a table too short for the protect (v0 still over the packet) is a named FAILED, and the EXTENDED table is read next tick", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, THREE());
    const short = new AddressLookupTableAccount({ key: TABLE_KEY, state: { ...TABLE.state, addresses: [] } });
    let reads = 0;
    (w.connection as unknown as { getAddressLookupTable: unknown }).getAddressLookupTable = async () => ((reads += 1), { value: reads === 1 ? short : TABLE });
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const first = await go(r, w);
    assert.equal(first.status, "FAILED", JSON.stringify(first));
    if (first.status === "FAILED") assert.match(first.error, /does not fit as v0|still \d+ bytes as v0/);
    assert.equal(w.sent.length, 0);
    const second = await go(r, w);
    assert.equal(second.status, "CONFIRMED", "the cached short table was dropped and the extended one used");
  });

  it("a v0 simulation the node refuses (a closed table) is a named FAILED and drops the cached table", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, THREE());
    let reads = 0;
    (w.connection as unknown as { getAddressLookupTable: unknown }).getAddressLookupTable = async () => ((reads += 1), { value: TABLE });
    let sims = 0;
    (w.connection as unknown as { simulateTransaction: unknown }).simulateTransaction = async () => {
      sims += 1;
      if (sims === 1) throw new Error("failed to simulate transaction: invalid transaction: Transaction loads an address table account that doesn't exist");
      return { value: { err: null, logs: [] } };
    };
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const first = await go(r, w);
    assert.equal(first.status, "FAILED", JSON.stringify(first));
    if (first.status === "FAILED") assert.match(first.error, /could not be simulated over the lookup table/);
    await go(r, w);
    assert.equal(reads, 2, "the table was re-read after the refusal");
  });

  it("a table that names no account on this cluster is the same named FAILED", async () => {
    const w = world({ idleUsdc: 2_000n * ONE_USDC });
    withOracles(w, THREE());
    (w.connection as unknown as { getAddressLookupTable: unknown }).getAddressLookupTable = async () => ({ value: null });
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "unused" }));
    const out = await go(r, w);
    assert.equal(out.status, "FAILED", JSON.stringify(out));
    assert.equal(w.sent.length, 0);
  });
});

/** Base58, for comparing a signature with the dispatcher's string form. */
function base58(bytes: Uint8Array): string {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + (Buffer.from(bytes).toString("hex") || "0"));
  let s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
