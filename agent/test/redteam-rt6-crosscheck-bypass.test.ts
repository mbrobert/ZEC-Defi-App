/**
 * Triage verification of RT-20261126-6 (bypass of c49f64d). The cross-check confirms only the HF and four UserAccount
 * fields; the ROUTE (idle USDC covers the need -> Solana repay) and the GRANT (live, rung allowed) still come from the
 * primary RPC alone. A lying primary that hides the Account's own USDC, or forges the Solana grant's rung mask, still
 * makes the honest keepers close the Base LP and burn it home while an honest second source would say otherwise.
 * Harness copied from solana-burn-crosscheck.test.ts.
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
function readerOver(snapshot: SolanaSnapshot, allowedRungs = 0b11111): SolanaReader {
  const grant: GrantView = { account: ACCOUNT, keeper: KEEPER.publicKey, version: 1, epoch: 0n, expiryTs: NOW_S + 86_400n, periodSecs: 86_400n, periodStartTs: NOW_S, repayUsdcPerPeriod: 10_000n * ONE_USDC, repayUsdcSpent: 0n, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs };
  return {
    readAccount: async () => VIEW,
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

function rig(reader: SolanaReader, crossCheck?: SolanaReader | null) {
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
    crossCheck,
    bridgeStallS: 1800,
  });
  return { d, burnerCalls, solanaSent, lines: sink.lines as string[] };
}


/** A second, independent RPC: it answers the UserAccount by address and its own refreshed snapshot. */
function secondOver(snapshot: SolanaSnapshot | Error, view: UserAccountView | null = VIEW): SolanaReader {
  return {
    // Setup (founder's standing permission, 2026-12-02 triage; no assertion changed): the second source reads the same,
    // whole grant — so the proofs below reach the route and rung checks rather than a missing grant read.
    readGrant: readerOver(AT_EMERGENCY).readGrant,
    readAccount: async () => view,
    snapshot: async () => {
      if (snapshot instanceof Error) throw snapshot;
      return snapshot;
    },
  } as unknown as SolanaReader;
}

const AT_EMERGENCY = snapshotWithDebt(6_190n * ONE_USDC); // HF ≈ 1.05, under the emergency rung's disarm level
const HEALTHY = snapshotWithDebt(3_990n * ONE_USDC); // HF ≈ 1.63


const EMERGENCY_IX = rungIndexOf("emergency")!;
const withIdle = (s: SolanaSnapshot, usdc: bigint): SolanaSnapshot => ({ ...s, accountUsdc: usdc });
const IDLE = 1_000n * ONE_USDC; // the Account's own USDC: far more than the ~150 USDC the emergency rung needs

describe("RT-20261126-6 bypass (triage verification): the second source checks the HF, not the route or the grant", () => {
  it("control: honest primary — the Account's own USDC covers the need, no Base burn", async () => {
    const truth = withIdle(AT_EMERGENCY, IDLE);
    const r = rig(readerOver(truth), secondOver(truth));
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0, "honest route is the Solana repay");
  });

  it("bypass A: primary hides the Account's USDC; the honest second source sees it — still no Base burn expected", async () => {
    const truth = withIdle(AT_EMERGENCY, IDLE);
    const lie = withIdle(AT_EMERGENCY, 0n);
    const r = rig(readerOver(lie), secondOver(truth));
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0, `the Base LP was closed and burned on the primary's word alone: ${JSON.stringify(r.burnerCalls.map((c) => c.usdcNeeded.toString()))}`);
  });

  it("control: honest primary — the owner excluded the emergency rung, no Base burn", async () => {
    const mask = 0b11111 & ~(1 << EMERGENCY_IX);
    const r = rig(readerOver(AT_EMERGENCY, mask), Object.assign(secondOver(AT_EMERGENCY), { readGrant: readerOver(AT_EMERGENCY, mask).readGrant /* setup: the whole grant, its rung mask as the owner set it */ }) as unknown as SolanaReader);
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0);
  });

  it("bypass C: primary forges the grant's rung mask; the honest second source would show the rung excluded — still no Base burn expected", async () => {
    const mask = 0b11111 & ~(1 << EMERGENCY_IX);
    const r = rig(readerOver(AT_EMERGENCY /* lie: all rungs allowed */), Object.assign(secondOver(AT_EMERGENCY), { readGrant: readerOver(AT_EMERGENCY, mask).readGrant /* setup: the whole grant, its rung mask as the owner set it */ }) as unknown as SolanaReader);
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0, "a rung the owner excluded was taken on Base on the primary's word alone");
  });
});
