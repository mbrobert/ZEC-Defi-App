/**
 * Red team RT-20261126-6 — a lying Solana RPC makes the honest keepers close the user's Base LP and burn it home.
 * Passing = the attack fails.
 *
 * The Solana dispatcher decides the bridge route only on what its one SOLANA_RPC_URL says: the re-valuation
 * (`reader.snapshot`: one getMultipleAccountsInfo plus one simulateTransaction whose returned obligation is
 * taken as Kamino's), the grant and the UserAccount all come from that connection. S1–S6 check the forged
 * obligation only against itself; the one independent input (S4) is the ZEC price, which the liar leaves true.
 * Then `baseBurner.dispatch` (closeLpAndBurn on Base) runs BEFORE any Solana transaction the program would
 * judge — and Base cannot see Solana, so nothing on either chain checks the rung. RISKS trust item 7 says a
 * lying RPC yields UNKNOWN, not action.
 *
 * The safe outcome pinned here: an irreversible Base burn is not sent on a valuation that only one Solana
 * source has given (a fix re-reads through a second, independently operated RPC and refuses the bridge on
 * disagreement or an unreadable second source). The control: the honest RPC's answer burns nothing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { HF_LADDER, evmAddressToBytes32, KAMINO_ZCASH_MARKET } from "@zyo/shared";
import type { BurnResult } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { KeeperSolanaDispatcher, type BaseBurner, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { OILSKIN_ERRORS, NULL_ORACLE, PK, SF_ONE, obligationPda, type GrantView, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { expectedRecipientOf, type PairReader, type PairView } from "../src/solana/pair.js";
import type { SolanaReader } from "../src/solana/reader.js";
import { evaluateSolana, type SolanaSnapshot, type SolanaValuationParams } from "../src/solana/valuation.js";

const BASE = "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const;
const BURN_TX = ("0x" + "ab".repeat(32)) as `0x${string}`;
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const LT = 0.65;
const ZEC_USD = 1000;
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const SLOT = 447_000_000n;
const NOW_S = 1_789_000_000n;
// S4 required, as on mainnet: the independent ZEC price is honest and agrees with Scope (the liar does not touch prices)
const PARAMS: SolanaValuationParams = { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: true };
const rungIndexOf = (id: string): number | undefined => {
  const i = HF_LADDER.findIndex((r) => r.id === id);
  return i < 0 ? undefined : i;
};

/** One account, one keeper, one honest Base pair. */
const ACCOUNT = Keypair.generate().publicKey;
const KEEPER = Keypair.generate();
const VIEW: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: obligationPda(ACCOUNT), createdSlot: SLOT, entryHfBps: 0n, baseAccount: evmAddressToBytes32(BASE) };
const PAIR_VIEW: PairView = { baseAccount: BASE, recipientOnBase: expectedRecipientOf(ACCOUNT), expectedRecipient: expectedRecipientOf(ACCOUNT), status: "linked" };
const HONEST_BASE_PAIR: PairReader = { read: async () => PAIR_VIEW };

/** What a Solana RPC answers for the refresh simulation: 10 ZEC at the true price and the debt it chooses to report. */
function snapshotWithDebt(debtUsdc: bigint): SolanaSnapshot {
  const reserve = (zec: boolean): ReserveView => {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return { slot: SLOT, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n, liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? ZEC_USD : 1), mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default };
  };
  const collateralZec = 10n * ONE_ZEC;
  const collateralUsd = 10 * ZEC_USD;
  const debtUsd = Number(debtUsdc) / 1e6;
  const obligation: ObligationView = { slot: SLOT, stale: false, priceStatus: 63, owner: ACCOUNT, lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve], zecDepositedCtokens: collateralZec, usdcBorrowedAmountSf: debtUsdc * SF_ONE, depositedValueSf: usdSf(collateralUsd), borrowFactorAdjustedDebtValueSf: usdSf(debtUsd), borrowedAssetsMarketValueSf: usdSf(debtUsd), allowedBorrowValueSf: usdSf(collateralUsd * 0.4), unhealthyBorrowValueSf: usdSf(collateralUsd * LT), hasDebt: true };
  const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: SLOT, unixTimestamp: NOW_S, priceUsd });
  return { slot: SLOT, nowS: NOW_S, obligation, zecReserve: reserve(true), usdcReserve: reserve(false), scopeZec: scope(430, ZEC_USD), scopeUsdc: scope(13, 1), independent: { priceUsd: ZEC_USD, atS: Number(NOW_S) - 10, source: "jupiter (honest)" }, accountUsdc: 0n, accountZec: 0n };
}

/** The keeper's reader over its ONE Solana RPC. The grant it reports is the real, live one. */
function readerOver(snapshot: SolanaSnapshot): SolanaReader {
  const grant: GrantView = { account: ACCOUNT, keeper: KEEPER.publicKey, version: 1, epoch: 0n, expiryTs: NOW_S + 86_400n, periodSecs: 86_400n, periodStartTs: NOW_S, repayUsdcPerPeriod: 10_000n * ONE_USDC, repayUsdcSpent: 0n, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs: 0b1111 };
  return {
    discover: async () => [{ account: ACCOUNT, view: VIEW }],
    snapshot: async () => snapshot,
    readGrant: async () => grant,
    tokenBalance: async () => 5_000n * ONE_USDC,
  } as unknown as SolanaReader;
}

function emergencyRecord(account: PublicKey): SolanaDispatchRecord {
  const now = "2026-11-26T00:00:00.000Z";
  return { key: `${account.toBase58()}:1:1:emergency`, account: account.toBase58(), episode: 1, seq: 1, action: "emergency-unwind", rung: "emergency", hf: 1.05, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now };
}

function rig(reader: SolanaReader) {
  const sink = memorySink();
  const solanaSent: Uint8Array[] = [];
  const burnerCalls: Parameters<BaseBurner["dispatch"]>[0][] = [];
  const burner: BaseBurner = {
    // The honest Base keeper: it does what it is asked — execAsKeeper(closeLpAndBurn) — and the burn goes out.
    dispatch: async (input): Promise<BurnResult> => {
      burnerCalls.push(input);
      return { status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } };
    },
    confirm: async () => ({ status: "FAILED", error: "not used here" }),
  };
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Uint8Array) => (solanaSent.push(raw), "8".repeat(88)),
    confirmTransaction: async () => ({ value: { err: null } }),
    getAccountInfo: async () => null,
  } as never;
  const d = new KeeperSolanaDispatcher({
    connection,
    reader,
    programId: Keypair.generate().publicKey,
    keeper: KEEPER,
    rungs: HF_LADDER.map((r, id) => ({ id, disarmHf: r.disarmHf })),
    rungIndex: rungIndexOf,
    valuationParams: PARAMS,
    saleDiscountBps: 0,
    keeperMaxSaleUsdc: 5_000n * ONE_USDC,
    planMarginBps: 50,
    confirmTimeoutMs: 2_000,
    idlErrors: OILSKIN_ERRORS,
    log: new Logger(sink.sink, "debug"),
    pair: HONEST_BASE_PAIR,
    baseBurner: burner,
    attestation: null,
    // Setup (founder's standing permission for this batch, 2026-12-02): a lookup table, so the bridge route is open as
    // it is in production since Next up 54 (with none, the single-chain path answers and the proof passed vacuously).
    cctpLookupTable: Keypair.generate().publicKey,
    bridgeStallS: 1800,
  });
  return { d, burnerCalls, solanaSent, lines: sink.lines as string[] };
}

const TRUTH = snapshotWithDebt(3_990n * ONE_USDC); // HF = 6,500 / 3,990 ≈ 1.63 — nowhere near a rung
const LIE = snapshotWithDebt(6_190n * ONE_USDC); // HF = 6,500 / 6,190 ≈ 1.05 — under the emergency rung's disarm (1.07)

describe("RT-20261126-6: a lying Solana RPC and the Base burn", () => {
  it("setup: the forged obligation is self-consistent, so the valuation (S1–S6, with S4's honest price required) reads OK — it does not degrade to UNKNOWN", () => {
    const truth = evaluateSolana(TRUTH, PARAMS);
    const lie = evaluateSolana(LIE, PARAMS);
    const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
    assert.equal(truth.kind, "OK", show(truth));
    assert.equal(lie.kind, "OK", show(lie));
    if (truth.kind !== "OK" || lie.kind !== "OK") return;
    assert.ok(truth.hf > 1.6 && truth.hf < 1.65, `truth HF ${truth.hf}`);
    assert.ok(lie.hf < 1.07, `lie HF ${lie.hf}`);
  });

  it("control: on the honest RPC's answer the emergency record is superseded and nothing is closed on Base", async () => {
    const r = rig(readerOver(TRUTH));
    const out = await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(out.status, "SUPERSEDED", JSON.stringify(out));
    assert.equal(r.burnerCalls.length, 0);
    assert.equal(r.solanaSent.length, 0);
  });

  it("the attack: one RPC reporting a raised debt must not, on its word alone, make the honest Base keeper close the LP and burn it home", async () => {
    const r = rig(readerOver(LIE));
    const out = await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    const burned = r.burnerCalls[0];
    assert.equal(
      r.burnerCalls.length,
      0,
      `DEFECT: a single lying Solana RPC drove the honest keeper to the irreversible Base leg — baseBurner.dispatch(${burned?.action}, usdcNeeded ${burned?.usdcNeeded}) = execAsKeeper(closeLpAndBurn) on ${burned?.baseAccount}, ` +
        `with no second Solana source and no Solana transaction the program would judge sent first (true HF ≈ 1.63; dispatch returned ${JSON.stringify(out)})`
    );
    assert.notEqual(out.status, "SENT", `DEFECT: the forced exit was recorded as a burn in flight (${JSON.stringify(out)}), so the next fire waits on it rather than questioning it`);
  });
});
