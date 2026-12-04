/**
 * Next up 43 (RT-20261126-6): the second Solana source a Base burn must be confirmed by. The harness is the red team's
 * (`redteam-solana-rpc-forced-burn.test.ts`), with a second reader.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { HF_LADDER, evmAddressToBytes32, KAMINO_ZCASH_MARKET } from "@zyo/shared";
import type { BurnResult } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { KeeperSolanaDispatcher, type BaseBurner, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { OILSKIN_ERRORS, NULL_ORACLE, PK, PRICE_STATUS_LIQUIDATION_CHECKS, SF_ONE, obligationPda, type GrantView, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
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
const GRANT: GrantView = { account: ACCOUNT, keeper: KEEPER.publicKey, version: 1, epoch: 0n, expiryTs: NOW_S + 86_400n, periodSecs: 86_400n, periodStartTs: NOW_S, repayUsdcPerPeriod: 10_000n * ONE_USDC, repayUsdcSpent: 0n, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs: 0b1111 };
function readerOver(snapshot: SolanaSnapshot): SolanaReader {
  const grant = GRANT;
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


/** A second, independent RPC: it answers the UserAccount by address, its own refreshed snapshot and the grant. */
function secondOver(snapshot: SolanaSnapshot | Error, view: UserAccountView | null = VIEW, grant: GrantView | null = GRANT): SolanaReader {
  return {
    readGrant: async () => grant,
    readAccount: async () => view,
    snapshot: async () => {
      if (snapshot instanceof Error) throw snapshot;
      return snapshot;
    },
  } as unknown as SolanaReader;
}

const AT_EMERGENCY = snapshotWithDebt(6_190n * ONE_USDC); // HF ≈ 1.05, under the emergency rung's disarm level
const HEALTHY = snapshotWithDebt(3_990n * ONE_USDC); // HF ≈ 1.63

describe("Next up 43 (RT-20261126-6): a Base burn needs a second Solana source to agree", () => {
  it("no second source configured: no burn; the rung is answered on Solana", async () => {
    const r = rig(readerOver(AT_EMERGENCY), null);
    const out = await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0);
    assert.ok(!("bridge" in out && out.bridge), JSON.stringify(out));
    assert.ok(r.lines.some((l) => /SOLANA_CROSSCHECK_RPC_URL/.test(l)), "the reason names the variable");
  });

  it("both sources agree: the burn goes, asking for the smaller of their two needs", async () => {
    const r = rig(readerOver(AT_EMERGENCY), secondOver(snapshotWithDebt(6_180n * ONE_USDC)));
    const out = await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 1, JSON.stringify(out));
    assert.equal(out.status, "SENT");
    const alone = rig(readerOver(AT_EMERGENCY), secondOver(AT_EMERGENCY));
    await alone.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.ok(r.burnerCalls[0]!.usdcNeeded < alone.burnerCalls[0]!.usdcNeeded, "the second source's smaller need is the one asked");
  });

  it("the second source reads the account healthy: no burn", async () => {
    const r = rig(readerOver(AT_EMERGENCY), secondOver(HEALTHY));
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0);
    assert.ok(r.lines.some((l) => /at or above the disarm level/.test(l)));
  });

  it("the two sources both under the rung but further apart than the HF tolerance: no burn", async () => {
    const r = rig(readerOver(AT_EMERGENCY), secondOver(snapshotWithDebt(6_400n * ONE_USDC)));
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0);
    assert.ok(r.lines.some((l) => /two Solana sources disagree/.test(l)));
  });

  it("the second source cannot be read, has no such Account, or names another Base account: no burn", async () => {
    for (const second of [secondOver(new Error("rpc 429")), secondOver(AT_EMERGENCY, null), secondOver(AT_EMERGENCY, { ...VIEW, baseAccount: new Uint8Array(32).fill(7) })]) {
      const r = rig(readerOver(AT_EMERGENCY), second);
      await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
      assert.equal(r.burnerCalls.length, 0);
    }
  });

  it("triage of RT-20261126-6: the route is re-read through the second source — the Account's own USDC it sees covering the need (hidden by the first) sends no burn", async () => {
    const r = rig(readerOver(AT_EMERGENCY), secondOver({ ...AT_EMERGENCY, accountUsdc: 1_000n * ONE_USDC }));
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0);
    assert.ok(r.lines.some((l) => /own USDC .* covering the need/.test(l)), r.lines.join("\n"));
  });

  it("triage of RT-20261126-6: the grant is re-read through the second source — the rung excluded there, another epoch or expiry, an expired grant, or none: no burn", async () => {
    const ix = rungIndexOf("emergency")!;
    const cases: [GrantView | null, RegExp][] = [
      [{ ...GRANT, allowedRungs: 0b1111 & ~(1 << ix) }, /rung \d+ as not allowed/],
      [{ ...GRANT, epoch: 1n }, /grant differently/],
      [{ ...GRANT, expiryTs: GRANT.expiryTs + 1n }, /grant differently/],
      [null, /no grant/],
    ];
    for (const [g, why] of cases) {
      const r = rig(readerOver(AT_EMERGENCY), secondOver(AT_EMERGENCY, VIEW, g));
      await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
      assert.equal(r.burnerCalls.length, 0, String(why));
      assert.ok(r.lines.some((l) => why.test(l)), `${why}: ${r.lines.join("\n")}`);
    }
  });

  it("triage of RT-20261126-6: the second source must confirm the rung FIRED — between the fire and disarm levels, and above the HF the record fired at by more than the tolerance: no burn", async () => {
    // the first source fired the emergency rung at a reported 1.04; the honest second reads ≈ 1.0612 (fire 1.05, disarm 1.07)
    const second = snapshotWithDebt(6_125n * ONE_USDC);
    const lied = snapshotWithDebt(6_120n * ONE_USDC);
    const r = rig(readerOver(lied), secondOver(second));
    await r.d.dispatch({ record: { ...emergencyRecord(ACCOUNT), hf: 1.04 }, inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0);
    assert.ok(r.lines.some((l) => /does not confirm the rung fired/.test(l)), r.lines.join("\n"));
    // the same reads, the record fired at the HF both sources see: the burn goes
    const ok = rig(readerOver(lied), secondOver(second));
    await ok.d.dispatch({ record: { ...emergencyRecord(ACCOUNT), hf: 1.0615 }, inFlightAgeS: null });
    assert.equal(ok.burnerCalls.length, 1, ok.lines.join("\n"));
  });

  it("triage of RT-20261126-6 (red team pass 13): the ZEC reserve's klend price checks are re-read through the second source — a first source that reports them whole while the second reads one clear sends no burn", async () => {
    const clear = { ...AT_EMERGENCY, zecReserve: { ...AT_EMERGENCY.zecReserve, priceStatus: PRICE_STATUS_LIQUIDATION_CHECKS } };
    assert.equal(evaluateSolana(clear, PARAMS).kind, "OK", "premise: the second source still values the account, under the rung");
    const r = rig(readerOver(AT_EMERGENCY), secondOver(clear));
    await r.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0);
    assert.ok(r.lines.some((l) => /price check clear on the ZEC reserve/.test(l)), r.lines.join("\n"));
    // control: both read the checks whole — the burn goes
    const ok = rig(readerOver(AT_EMERGENCY), secondOver(AT_EMERGENCY));
    await ok.d.dispatch({ record: emergencyRecord(ACCOUNT), inFlightAgeS: null });
    assert.equal(ok.burnerCalls.length, 1);
  });
});
