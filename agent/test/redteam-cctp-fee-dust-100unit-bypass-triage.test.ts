/**
 * TRIAGE VERIFIER BYPASS (third) of 91a04d4 / 1962efb / 41578ba / 8c46835 — RT-20261126-20 with a stranger's LP NFT
 * worth 100 base units (US$0.0001), or with more stranger dust ids than the probe budget.
 *
 * 41578ba drops from the plan only ids PROBED as unable to carry any fee under the router's cap (< 100 units) or at 0.
 * (A) A stranger position that closes for exactly 100 units carries a fee cap of 1 unit, so it "qualifies"; the burn
 *     closes it with maxFee 1 and opens a crossing of ~100 units while the rung needs 3,000 USDC.
 * (B) maxValueProbes + 1 stranger dust ids of 3 units each: the last one is never probed (valueUsdc null), an unprobed
 *     id "qualifies" the pool, and the dust pool is burned as the crossing.
 * Either way the Base leg is SENT, and while that crossing is in flight every later firing of the rung routes "wait"
 * (bridgeDecision) — no reserve repay, no keeper-funded sale — until delivery or the 1800 s stall. The attacker repeats
 * it after each delivery for the price of one more NFT.
 *
 * Passing = the attack fails.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base as baseChain } from "viem/chains";
import { CCTP_FINALITY_POLICY_DEFAULTS, CCTP_IRIS, HF_LADDER, KAMINO_ZCASH_MARKET, evmAddressToBytes32 } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { KeeperBaseBurner } from "../src/solana/baseBurner.js";
import { CircleFeeClient } from "../src/solana/circleFees.js";
import { KeeperSolanaDispatcher, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { NULL_ORACLE, OILSKIN_ERRORS, PK, ata, RESERVE_LEN, SF_ONE, obligationPda, type GrantView, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
import { expectedRecipientOf, type PairReader, type PairView } from "../src/solana/pair.js";
import type { SolanaReader } from "../src/solana/reader.js";
import type { SolanaSnapshot } from "../src/solana/valuation.js";
import type { KeeperEvent, Notifier } from "../src/notify/notifier.js";
import { Logger, memorySink } from "../src/log.js";
import { ACCOUNT_A, CBBTC as CBBTC_FIXTURE, FACTORY, USDC, newMockChain } from "./fixtures.js";
import { LP_VENUE_DIRECT_ADDR, MockOilskin } from "./mockOilskin.js";

// ---- Circle's recorded fee schedule (in-repo file, served by a stub fetch: no network)
// agent/test/*.ts under tsx, agent/dist/test/*.js under `npm test`: the same in-repo file either way
const FEES = ["../../docs/research/cctp-fees-2026-09-25.json", "../../../docs/research/cctp-fees-2026-09-25.json"].map((p) => new URL(p, import.meta.url)).find((u) => existsSync(u))!;
const recorded = JSON.parse(readFileSync(FEES, "utf8")) as { reads: { url: string; body: unknown }[] };
const body = (suffix: string) => recorded.reads.find((r) => r.url.endsWith(suffix))!.body;
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const NOW_MS = Date.parse("2026-09-25T21:58:43.744Z");
const fees = () => new CircleFeeClient({ baseUrl: CCTP_IRIS.mainnet, deadlineMs: 500, fetchImpl: (async (u: unknown) => (String(u).endsWith("/fees/6/5") ? json(body("/fees/6/5")) : json(body("/allowance")))) as unknown as typeof fetch, log: new Logger(memorySink().sink, "debug"), now: () => NOW_MS });

// ---- the real Base dispatcher over the mock chain (copied from base-burner.test.ts's baseRig)
const ROUTER = getAddress("0x2000000000000000000000000000000000000001");
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002");
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER_BASE = privateKeyToAccount(KEY).address;
const RECIPIENT = ("0x" + "22".repeat(32)) as `0x${string}`;
const CFG = { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

const POOL_DIRECT = ("0x" + "0".repeat(24) + "d1".repeat(20)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const DUST_ID = 9_999n;

/** A linked Base account with NO LP left and `idle` USDC (the attacker's donation). */
function baseRig(account: `0x${string}`, recipient: `0x${string}`, idle: bigint, dustUsdc: bigint | null = null, count = 1) {
  const chain = newMockChain();
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE, lpVenueDirect: LP_VENUE_DIRECT_ADDR });
  oil.install([account]);
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: baseChain, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const notifier = { failures: 0, channels: ["test"], hasPersonChannel: true, deliver: async () => ({ personReached: true }) };
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER_BASE, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, factory: FACTORY, lpVenueDirect: LP_VENUE_DIRECT_ADDR, reader, ladder: HF_LADDER, log: new Logger(memorySink().sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000), notifier });
  oil.setPositions(account, []);
  if (dustUsdc !== null) {
    // the attacker mints a 1-tick Slipstream position in the direct venue's pool and transfers the NFT to the account
    const ids = Array.from({ length: count }, (_, i) => DUST_ID + BigInt(i));
    oil.setDirectPositions(account, ids.map((id) => ({ id, poolId: POOL_DIRECT })));
    for (const id of ids) {
      oil.directStrangers.add(id);
      oil.setCloseYield(id, dustUsdc, 0n);
    }
    oil.poolPrices.set(POOL_DIRECT, SQRT_P);
  }
  oil.usdcBalances.set(account.toLowerCase(), idle);
  oil.solanaRecipients.set(account.toLowerCase(), recipient);
  oil.grant(KEEPER_BASE, ROUTER, GRANT_SELECTORS["StrategyRouter.closeLpAndBurn"], {});
  const burner = new KeeperBaseBurner({ base: dispatcher, fees: fees(), policy: CCTP_FINALITY_POLICY_DEFAULTS, collateralAssetForProbe: CBBTC_FIXTURE, log: new Logger(memorySink().sink, "debug") });
  return { oil, burner };
}

function solanaRecord(account: string, over: Partial<SolanaDispatchRecord> = {}): SolanaDispatchRecord {
  const now = "2026-09-25T22:00:00.000Z";
  return { key: `${account}:1:1:derisk`, account, episode: 1, seq: 1, action: "derisk", rung: "derisk", hf: 1.1, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

// ---- the Solana side (copied from solana-dispatch-bridge.test.ts's world()): 10 ZEC at $1,000, HF ≈ 1.10
const BASE = "0x1646587E543bC2f63137bAa86F8598E1274aED78" as const;
const ONE_ZEC = 100_000_000n;
const ONE_USDC = 1_000_000n;
const usdSf = (usd: number): bigint => (BigInt(Math.round(usd * 1e9)) * SF_ONE) / 1_000_000_000n;
const SIG = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[7]!.repeat(88);

function world() {
  const zecUsd = 1000;
  const collateralZec = 10n * ONE_ZEC;
  const debtUsdc = 5_909n * ONE_USDC;
  const slot = 447_000_000n;
  const nowS = 1_789_000_000n;
  const account = Keypair.generate().publicKey;
  const keeper = Keypair.generate();
  const view: UserAccountView = { owner: Keypair.generate().publicKey, bump: 255, version: 1, grantEpoch: 0n, obligation: obligationPda(account), createdSlot: slot, entryHfBps: 0n, baseAccount: evmAddressToBytes32(BASE) };
  const reserve = (zec: boolean): ReserveView => {
    const supply = 1_000_000n * (zec ? ONE_ZEC : ONE_USDC);
    return { slot, stale: false, priceStatus: 63, status: 0, loanToValuePct: 40, liquidationThresholdPct: 65, borrowFactorPct: 100n, liquidityMint: zec ? PK.zecMint : PK.usdcMint, liquidityAvailable: supply, liquidityBorrowedSf: 0n, marketPriceSf: usdSf(zec ? zecUsd : 1), mintDecimals: zec ? 8 : 6, collateralTotalSupply: supply, maxAgePriceSeconds: 180n, scopePriceFeed: new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices), scopePriceChain0: zec ? 430 : 13, scopePriceChain: [zec ? 430 : 13, 65535, 65535, 65535], pythPrice: NULL_ORACLE, switchboardPrice: NULL_ORACLE, switchboardTwap: NULL_ORACLE, farmCollateral: PublicKey.default, farmDebt: PublicKey.default };
  };
  const collateralUsd = (Number(collateralZec) / 1e8) * zecUsd;
  const debtUsd = Number(debtUsdc) / 1e6;
  const obligation: ObligationView = { slot, stale: false, priceStatus: 63, owner: account, lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve], zecDepositedCtokens: collateralZec, usdcBorrowedAmountSf: debtUsdc * SF_ONE, depositedValueSf: usdSf(collateralUsd), borrowFactorAdjustedDebtValueSf: usdSf(debtUsd), borrowedAssetsMarketValueSf: usdSf(debtUsd), allowedBorrowValueSf: usdSf(collateralUsd * 0.4), unhealthyBorrowValueSf: usdSf(collateralUsd * 0.65), hasDebt: true };
  const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: slot, unixTimestamp: nowS, priceUsd });
  const snapshot: SolanaSnapshot = { slot, nowS, obligation, zecReserve: reserve(true), usdcReserve: reserve(false), scopeZec: scope(430, zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: 0n, accountZec: 0n };
  const grant: GrantView = { account, keeper: keeper.publicKey, version: 1, epoch: 0n, expiryTs: nowS + 86_400n, periodSecs: 86_400n, periodStartTs: nowS, repayUsdcPerPeriod: 10_000n * ONE_USDC, repayUsdcSpent: 0n, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs: 0b1111 };
  const reader = { discover: async () => [{ account, view }], snapshot: async () => snapshot, readGrant: async () => grant, tokenBalance: async () => 5_000n * ONE_USDC } as unknown as SolanaReader;
  const pairView: PairView = { baseAccount: BASE, recipientOnBase: expectedRecipientOf(account), expectedRecipient: expectedRecipientOf(account), status: "linked" };
  const pair: PairReader = { read: async () => pairView };
  const sent: Uint8Array[] = [];
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Uint8Array) => (sent.push(raw), SIG),
    confirmTransaction: async () => ({ value: { err: null } }),
    // The founder's choice (2026-12-02): the keeper's own USDC and ZEC token accounts exist (since RT-20261124-19 a
    // missing one is created in a transaction of its own first).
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
  return { account, keeper, reader, pair, sent, connection };
}

function solanaDispatcher(w: ReturnType<typeof world>, baseBurner: KeeperBaseBurner) {
  const sink = memorySink();
  const events: KeeperEvent[] = [];
  const d = new KeeperSolanaDispatcher({
    connection: w.connection, reader: w.reader, programId: Keypair.generate().publicKey, keeper: w.keeper,
    rungs: [{ id: 0, disarmHf: 1.25 }, { id: 1, disarmHf: 1.18 }, { id: 2, disarmHf: 1.11 }, { id: 3, disarmHf: 1.07 }],
    rungIndex: () => 2,
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    saleDiscountBps: 0, keeperMaxSaleUsdc: 5_000n * ONE_USDC, planMarginBps: 50, confirmTimeoutMs: 2_000, idlErrors: OILSKIN_ERRORS,
    log: new Logger(sink.sink, "debug"), pair: w.pair, baseBurner, attestation: null, bridgeStallS: 1800,
    // Setup (founder's standing permission, 2026-12-02 triage; the triage verifier's bypass 1bb487c): the factory on the
    // Base dispatcher (Next up 50 refuses every burn without one) and a lookup table here (Next up 54 routes no burn
    // without one) — without them the rig stopped before the code the row is about.
    cctpLookupTable: Keypair.generate().publicKey,
    // Verifier's rig fix: a second Solana source that agrees (RT-20261126-6). Without one the Solana dispatcher never asks
    // the Base leg at all, so an end-to-end case passes whatever planBurn does (a79f537's end-to-end case on main does).
    // Setup (founder's standing permission, 2026-12-02 triage; no assertion changed): since the RT-20261126-6 triage fix
    // the second source also reads the grant — the same one.
    crossCheck: { readAccount: async () => (await w.reader.discover())[0]!.view, snapshot: w.reader.snapshot, readGrant: w.reader.readGrant } as unknown as SolanaReader,
    notifier: { channels: ["test"], hasPersonChannel: true, failures: 0, deliver: async (e: KeeperEvent) => (events.push(e), { personReached: true }) } as unknown as Notifier,
  });
  return { d, lines: sink.lines as string[] };
}

const burnInput = (over: Partial<Parameters<KeeperBaseBurner["dispatch"]>[0]> = {}): Parameters<KeeperBaseBurner["dispatch"]>[0] => ({
  record: solanaRecord(Keypair.generate().publicKey.toBase58()), baseAccount: ACCOUNT_A, expectedRecipient: RECIPIENT, usdcNeeded: 3_000_000_000n, action: "burn-emergency", ...over,
});

describe("RT-20261126-20 bypass (third): a 100-unit stranger NFT, or a probe-budget flood of dust ids", () => {
  it("control: a 3-unit dust NFT alone is still refused (41578ba holds for its own case)", async () => {
    const b = baseRig(ACCOUNT_A, RECIPIENT, 0n, 3n);
    const out = await b.burner.dispatch(burnInput());
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    assert.equal(b.oil.executed.filter((e) => e.mutate).length, 0);
  });

  it("control: 24 dust ids (= maxValueProbes, all probed) are still refused", async () => {
    const b = baseRig(ACCOUNT_A, RECIPIENT, 0n, 3n, CFG.maxValueProbes);
    const out = await b.burner.dispatch(burnInput());
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    assert.equal(b.oil.executed.filter((e) => e.mutate).length, 0);
  });

  it("(A) a stranger's 100-unit LP NFT is not turned into the rung's crossing", async () => {
    const seen: string[] = [];
    for (const action of ["burn-emergency", "burn-derisk"] as const) {
      const b = baseRig(ACCOUNT_A, RECIPIENT, 0n, 100n);
      const out = await b.burner.dispatch(burnInput({ action }));
      const sent = b.oil.executed.filter((e) => e.mutate).length;
      if (sent !== 0 || out.status !== "REFUSED") seen.push(`${action}: ${out.status}, ${sent} broadcast (${JSON.stringify(out)})`);
    }
    assert.deepEqual(seen, [], `ATTACK WORKS — a stranger's 100-unit LP NFT was closed and burned as a 3,000 USDC rung's crossing:\n${seen.join("\n")}`);
  });

  it("(B) maxValueProbes + 1 stranger dust ids (the last unprobed) are not turned into the rung's crossing", async () => {
    const b = baseRig(ACCOUNT_A, RECIPIENT, 0n, 3n, CFG.maxValueProbes + 1);
    const out = await b.burner.dispatch(burnInput());
    const sent = b.oil.executed.filter((e) => e.mutate).length;
    assert.equal(sent, 0, `ATTACK WORKS — a flood of 3-unit stranger ids, one left unprobed, was burned as the crossing: ${out.status} ${JSON.stringify(out)}`);
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
  });

  for (const [label, dust] of [["no stranger NFT", null], ["a 3-unit stranger NFT", 3n]] as const) {
    it(`control, end to end with a real second source: ${label} — the rung is answered on Solana this tick, nothing sent on Base`, async () => {
      const w = world();
      const b = baseRig(BASE, expectedRecipientOf(w.account), 0n, dust);
      const s = solanaDispatcher(w, b.burner);
      const out = await s.d.dispatch({ record: solanaRecord(w.account.toBase58()), inFlightAgeS: null });
      assert.equal(b.oil.executed.filter((e) => e.mutate).length, 0, JSON.stringify(out));
      assert.equal(w.sent.length, 1, JSON.stringify(out));
      assert.match(JSON.stringify(out), /Base leg refused/);
    });
  }

  it("(A) end to end: the de-risk rung is answered on Solana this tick, and the next tick does not wait on the stranger's crossing", async () => {
    const w = world();
    const b = baseRig(BASE, expectedRecipientOf(w.account), 0n, 100n);
    const s = solanaDispatcher(w, b.burner);
    const out = await s.d.dispatch({ record: solanaRecord(w.account.toBase58()), inFlightAgeS: null });
    const baseSent = b.oil.executed.filter((e) => e.mutate).length;
    // what the store would record after a SENT burn: the next firing carries the crossing's age
    const next = await s.d.dispatch({ record: solanaRecord(w.account.toBase58(), { attempts: 1 }), inFlightAgeS: 60 });
    assert.equal(baseSent, 0, `ATTACK WORKS — tick 1: a Base burn of a stranger's 100-unit NFT was broadcast (${out.status} ${JSON.stringify(out)}); Solana txs this tick: ${w.sent.length}; tick 2 (crossing 60 s old): ${next.status} ${JSON.stringify(next)}`);
    assert.equal(w.sent.length, 1, `no Solana transaction this tick: ${out.status} ${JSON.stringify(out)}`);
  });
});
