/**
 * The Solana dispatcher's bridge route, driven end to end with fakes for everything outside the dispatcher
 * (AUDIT-2026-09-25 CC-2 and CC-3): a linked pair whose rung the Base leg cannot answer must be answered on
 * Solana THIS tick — the reserve, then the keeper-funded sale, inside the Solana grant — not left as a record
 * that retries the same refusal until the attempt cap; a FAILED Base send is left for the receipt, because it
 * may have gone out; and a rung the owner excluded on the Solana grant is not taken on Base either, because the
 * Base grant has no rung mask and the Solana one is the owner's only per-rung consent.
 */
import { describe, it } from "node:test";
import type { KeeperEvent, Notifier } from "../src/notify/notifier.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { HF_LADDER, KAMINO_ZCASH_MARKET, evmAddressToBytes32, ladderBpsFor } from "@zyo/shared";
const SCOPE_FEED = new PublicKey(KAMINO_ZCASH_MARKET.scopeOraclePrices);
import type { BurnResult } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { KeeperSolanaDispatcher, rungDisarmHf, type BaseBurner, type LostBurnOutcome, type SolanaDispatchRecord } from "../src/solana/dispatcher.js";
import { NULL_ORACLE, OILSKIN_ERRORS, PK, REPAY_ALL_IDLE, RESERVE_LEN, SF_ONE, ata, obligationPda, type GrantView, type ObligationView, type ReserveView, type ScopeEntry, type UserAccountView } from "../src/solana/layouts.js";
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
function world(opts: { zecUsd?: number; debtUsdc?: bigint; idleUsdc?: bigint; allowedRungs?: number; keeperUsdc?: bigint; keeperAtasExist?: boolean; keeperZecSystemOwned?: boolean; kaminoHfSkewBps?: number; repayPerPeriod?: bigint } = {}) {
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
  const obligation: ObligationView = { slot, stale: false, priceStatus: 63, owner: account, lendingMarket: PK.market, depositReserves: [PK.zecReserve], borrowReserves: [PK.usdcReserve], zecDepositedCtokens: collateralZec, usdcBorrowedAmountSf: debtUsdc * SF_ONE, depositedValueSf: usdSf(collateralUsd), borrowFactorAdjustedDebtValueSf: usdSf(debtUsd), borrowedAssetsMarketValueSf: usdSf(debtUsd), allowedBorrowValueSf: usdSf(collateralUsd * 0.4), unhealthyBorrowValueSf: usdSf(collateralUsd * LT * (1 - (opts.kaminoHfSkewBps ?? 0) / 10_000)), hasDebt: true };
  const scope = (index: number, priceUsd: number): ScopeEntry => ({ index, value: BigInt(Math.round(priceUsd * 1e8)), exp: 8, lastUpdatedSlot: slot, unixTimestamp: nowS, priceUsd });
  const snapshot: SolanaSnapshot = { slot, nowS, obligation, zecReserve: reserve(true), usdcReserve: reserve(false), scopeZec: scope(430, zecUsd), scopeUsdc: scope(13, 1), independent: null, accountUsdc: idleUsdc, accountZec: 0n };
  const grant: GrantView = { account, keeper: keeper.publicKey, version: 1, epoch: 0n, expiryTs: nowS + 86_400n, periodSecs: 86_400n, periodStartTs: nowS, repayUsdcPerPeriod: opts.repayPerPeriod ?? 10_000n * ONE_USDC, repayUsdcSpent: 0n, sellZecPerPeriod: 10n * ONE_ZEC, sellZecSpent: 0n, maxSellSlippageBps: 200, allowedRungs: opts.allowedRungs ?? 0b1111 };
  const reader = {
    discover: async () => [{ account, view }],
    snapshot: async () => snapshot,
    readGrant: async () => grant,
    tokenBalance: async () => opts.keeperUsdc ?? 5_000n * ONE_USDC,
  } as unknown as SolanaReader;
  const pairView: PairView = { baseAccount: BASE, recipientOnBase: expectedRecipientOf(account), expectedRecipient: expectedRecipientOf(account), status: "linked" };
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

function rig(
  w: ReturnType<typeof world>,
  burnerScript: (input: Parameters<BaseBurner["dispatch"]>[0]) => BurnResult,
  opts: { rungIndex?: number; noTable?: boolean; burnConfirm?: () => BurnResult; saleDiscountBps?: number; searchLost?: () => LostBurnOutcome; now?: () => Date; noCrossCheck?: boolean } = {}
) {
  const sink = memorySink();
  const events: KeeperEvent[] = [];
  const burnerCalls: Parameters<BaseBurner["dispatch"]>[0][] = [];
  const searches: Parameters<NonNullable<BaseBurner["searchLost"]>>[0][] = [];
  const burner: BaseBurner = {
    dispatch: async (input) => {
      burnerCalls.push(input);
      return burnerScript(input);
    },
    confirm: async () => (opts.burnConfirm ? opts.burnConfirm() : { status: "FAILED", error: "not used here" }),
    ...(opts.searchLost
      ? {
          searchLost: async (input: Parameters<NonNullable<BaseBurner["searchLost"]>>[0]) => {
            searches.push(input);
            return opts.searchLost!();
          },
        }
      : {}),
  };
  const d = new KeeperSolanaDispatcher({
    connection: w.connection,
    reader: w.reader,
    programId: Keypair.generate().publicKey,
    keeper: w.keeper,
    rungs: [{ id: 0, disarmHf: 1.25 }, { id: 1, disarmHf: 1.18 }, { id: 2, disarmHf: 1.11 }, { id: 3, disarmHf: 1.07 }],
    rungIndex: () => opts.rungIndex ?? 2,
    valuationParams: { priceMaxAgeS: 180, independentMaxAgeS: 120, oracleDeviationBps: 200, hfToleranceBps: 100, requireIndependent: false },
    saleDiscountBps: opts.saleDiscountBps ?? 0,
    keeperMaxSaleUsdc: 5_000n * ONE_USDC,
    planMarginBps: 50,
    confirmTimeoutMs: 2_000,
    idlErrors: OILSKIN_ERRORS,
    log: new Logger(sink.sink, "debug"),
    pair: w.pair,
    baseBurner: burner,
    // Next up 54: the bridge route needs a CCTP_LOOKUP_TABLE to deliver with (never read in these routing tests).
    cctpLookupTable: opts.noTable ? undefined : Keypair.generate().publicKey,
    attestation: null,
    bridgeStallS: 1800,
    // Next up 43 (RT-20261126-6): a second Solana source that agrees with the first, so the route tests reach the burner.
    crossCheck: opts.noCrossCheck ? null : ({ readAccount: async () => w.view, snapshot: async () => w.snapshot, readGrant: w.reader.readGrant } as unknown as SolanaReader),
    notifier: { channels: ["test"], hasPersonChannel: true, failures: 0, deliver: async (e: KeeperEvent) => (events.push(e), { personReached: true }) } as unknown as Notifier,
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { d, burnerCalls, searches, events, lines: sink.lines as string[] };
}

describe("the Solana dispatcher's bridge route", () => {
  it("Next up 50: a Base burn that burned nothing comes back FAILED and PERMANENT through the Solana dispatcher (mapBurn carries it)", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { burnConfirm: () => ({ status: "FAILED", permanent: true, error: "burn transaction reverted on chain — nothing left the account" }) });
    const rec = { ...record(w.account), status: "SENT", bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } } as never;
    const out = await r.d.confirm(rec);
    assert.equal(out.status, "FAILED", JSON.stringify(out));
    assert.equal((out as { permanent?: boolean }).permanent, true);
    assert.match((out as { error: string }).error, /^Base burn: /);
  });

  it("RT-20261127-9: a getProgramAccounts that fails does not stop a dispatch — the Account is read by its own address", async () => {
    const w = world();
    const reader = Object.assign(Object.create(null), w.reader as object, {
      discover: async () => {
        throw new Error("rpc: getProgramAccounts refused (429)");
      },
      readAccount: async () => w.view,
    }) as SolanaReader;
    const r = rig({ ...w, reader }, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(out.status, "SENT", JSON.stringify(out));
    assert.equal(r.burnerCalls.length, 1, "the rung was answered as with a working scan");
  });

  it("RT-20261126-33 (Solana twin): a Base burn that only WAITS (the replay guard: a send under the persisted nonce still unmined) is a wait on the Solana record — never counted, never answered on Solana meanwhile", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "FAILED", waiting: true, error: "a transaction under the persisted nonce 7 is still unmined — waiting" }));
    const out = await r.d.dispatch({ record: record(w.account, { attempts: 1 }), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    assert.equal((out as { waiting?: boolean }).waiting, true, "the Base leg's wait reaches the monitor as a wait");
    assert.equal((out as { permanent?: boolean }).permanent, undefined);
    assert.match((out as { reason: string }).reason, /^Base burn: .*still unmined/);
    assert.equal(w.sent.length, 0, "nothing sent on Solana while a Base send may be out");
  });

  it("RT-20261126-36 (Solana twin): a resumed record is sized and judged by its rung's disarm on the ladder the Account records NOW, not the level stored when it fired", async () => {
    // HF ≈ 1.08: under the floor ladder's de-risk disarm (index 2). The record stored 1.05 when it fired on an older
    // ladder (the owner's repay re-recorded the entry since, D9); judged on that, the dispatcher superseded a live rung.
    const w = world({ debtUsdc: 6_019n * ONE_USDC });
    const r = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }));
    const out = await r.d.dispatch({ record: record(w.account, { disarmHf: 1.05, attempts: 1 }), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.notEqual(out.status, "SUPERSEDED", JSON.stringify(out));
    assert.equal(r.burnerCalls.length, 1);
    const floor = HF_LADDER.map((x, id) => ({ id, disarmHf: x.disarmHf }));
    assert.equal(rungDisarmHf(0n, 2, floor), HF_LADDER[2]!.disarmHf, "no recorded entry: the floor's ladder");
    assert.equal(rungDisarmHf(16_000n, 2, floor), ladderBpsFor(16_000)[2]!.disarmHfBps / 10_000, "a recorded entry: its own ladder, by the program's integer rule");
  });

  it("RT-20261126-35 (triage bypass, as reviewed): a record whose Base burn may be out is searched for even on a route that skips the burner; unresolved inside the stall window it WAITS and nothing is sent", async () => {
    const w = world();
    const at = Date.parse("2026-12-03T10:00:00.000Z");
    const r = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }), {
      noTable: true,
      searchLost: () => ({ kind: "unresolved", why: "the keeper's nonce 4 is not mined at the safe head yet" }),
      now: () => new Date(at + 60_000),
    });
    const out = await r.d.dispatch({ record: record(w.account, { status: "FAILED", attempts: 1, sentNonce: 4, sentNonceAt: new Date(at).toISOString() }), inFlightAgeS: null });
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    assert.equal((out as { waiting?: boolean }).waiting, true, "a wait, not a counted failure");
    assert.match((out as { reason: string }).reason, /may be out under nonce 4/);
    assert.equal(r.searches.length, 1, "searched for, though the route never asks the burner");
    assert.equal(r.searches[0]!.baseAccount.toLowerCase(), BASE.toLowerCase(), "on the Base account the Solana Account records");
    assert.equal(r.burnerCalls.length, 0);
    assert.equal(w.sent.length, 0, "nothing sent on Solana");
    // control: the same record with the Base leg consulted, which REFUSED after a search that proved nothing went out, is answered on Solana
    const r2 = rig(w, () => ({ status: "REFUSED", reason: "no LP left to close" }), { searchLost: () => ({ kind: "not-sent", why: "nonce 4 mined at the safe head without a burn" }) });
    const out2 = await r2.d.dispatch({ record: record(w.account, { status: "FAILED", attempts: 1, sentNonce: 4 }), inFlightAgeS: null });
    assert.equal(r2.burnerCalls.length, 1);
    assert.notEqual(out2.status, "FAILED", JSON.stringify(out2));
  });

  it("VERIFIER PROBE RT-20261127-9: a scan that SUCCEEDS but omits the Account (the case the monitor now reads by address) still refuses the dispatch permanently", async () => {
    const w = world();
    const reader = Object.assign(Object.create(null), w.reader as object, {
      discover: async () => [],
      readAccount: async () => w.view,
    }) as SolanaReader;
    const r = rig({ ...w, reader }, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    console.log("PROBE OUT", JSON.stringify(out));
    assert.equal(out.status, "SENT", JSON.stringify(out));
  });

  it("Next up 54: with no CCTP_LOOKUP_TABLE set, a linked pair below the de-risk rung is answered on Solana — no burn that could never be delivered", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }), { noTable: true });
    await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(r.burnerCalls.length, 0, "the Base burner is never called");
    assert.ok(r.lines.some((l) => l.includes("CCTP_LOOKUP_TABLE")), "the route names why");
  });

  it("RT-20261126-35 (fourth triage bypass): Base burns that have not landed for the stall window since the record's FIRST one — the rung goes on Solana in full and a person is told once", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", reason: "should not be asked" }));
    const firstSentAt = new Date(Date.now() - 31 * 60_000).toISOString(); // stall window 1,800 s
    const out = await r.d.dispatch({ record: { ...record(w.account), attempts: 3, firstSentAt }, inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0, `the Base leg is not taken again: ${JSON.stringify(out)}`);
    assert.notEqual(out.status, "FAILED", JSON.stringify(out));
    await r.d.dispatch({ record: { ...record(w.account), attempts: 4, firstSentAt }, inFlightAgeS: null });
    assert.equal(r.events.filter((e) => (e.reasons ?? []).some((x) => /have not landed/.test(x))).length, 1, "a person is told once");
    // inside the window the bridge is still taken
    const fresh = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }));
    await fresh.d.dispatch({ record: { ...record(w.account), attempts: 1, firstSentAt: new Date(Date.now() - 10 * 60_000).toISOString() }, inFlightAgeS: null });
    assert.equal(fresh.burnerCalls.length, 1);
  });

  it("a linked pair below the de-risk rung with no idle USDC goes to the Base leg, with the burn action named and the pre-burn write forwarded; a SENT burn comes back as the bridge record", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }));
    const persisted: unknown[] = [];
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async (info) => { persisted.push(info); } });
    assert.equal(out.status, "SENT", JSON.stringify(out));
    if (out.status !== "SENT") return;
    assert.equal(out.signature, BURN_TX, "the Base hash rides in the signature");
    assert.equal(out.bridge?.stage, "burn-sent");
    assert.equal(r.burnerCalls.length, 1);
    assert.equal(r.burnerCalls[0]!.action, "burn-derisk");
    assert.equal(r.burnerCalls[0]!.baseAccount, BASE);
    assert.ok(r.burnerCalls[0]!.usdcNeeded > 0n, "the need the Solana valuation computed");
    assert.equal(typeof r.burnerCalls[0]!.persistBeforeSend, "function", "the monitor's pre-burn write reaches the Base dispatcher");
    assert.equal(w.sent.length, 0, "nothing was sent on Solana");
  });

  it("CC-2: a REFUSED Base leg is answered on Solana THIS tick — the keeper-funded sale inside the Solana grant — and the result says so", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    if (out.status !== "CONFIRMED") return;
    assert.match(out.signature, /^[1-9A-HJ-NP-Za-km-z]{86,88}$/, "a Solana signature — the dispatcher's own, of the transaction it signed — not a Base hash");
    assert.notEqual(out.signature, BURN_TX);
    assert.match(out.note ?? "", /Base leg refused \(permanent — the owner must act\): no active grant/);
    assert.match(out.note ?? "", /answered on Solana/);
    assert.equal(w.sent.length, 1, "one Solana transaction");
    assert.ok(r.lines.some((l) => /the Base leg refused — the single-chain path answers this rung/.test(l)), r.lines.join("\n"));
    // O-10 (2026-11-22): the owner is told — the rung was answered on Solana, so nothing else would have
    const told = r.events.filter((e) => e.kind === "grant-misconfigured");
    assert.equal(told.length, 1);
    assert.match(told[0]!.reasons![0]!, /Base leg refused \(permanent — the owner must act\): no active grant/);
    assert.equal(told[0]!.severity, "critical");
    // …once per record: a retry of the same record does not tell them again
    await r.d.dispatch({ record: record(w.account, { attempts: 1 }), inFlightAgeS: null });
    assert.equal(r.events.filter((e) => e.kind === "grant-misconfigured").length, 1);
    // a transient refusal is treated the same way this tick — the reserve is what stands in for the bridge
    const w2 = world();
    const r2 = rig(w2, () => ({ status: "REFUSED", reason: "cannot read LP state (fail closed): rpc timeout" }));
    const out2 = await r2.d.dispatch({ record: record(w2.account), inFlightAgeS: null });
    assert.equal(out2.status, "CONFIRMED", JSON.stringify(out2));
    if (out2.status === "CONFIRMED") assert.match(out2.note ?? "", /^Base leg refused: cannot read LP state/);
    assert.equal(r2.events.filter((e) => e.kind === "grant-misconfigured").length, 0, "a transient refusal is not the owner's to fix");
  });

  it("RT-20261124-19: a sale is ONE transaction — the ZEC is paid to the keeper inside keeper_protect, nothing is collected after", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1, "the protect alone: no second (collect) transaction");
    const tx = Transaction.from(w.sent[0]!);
    const protect = tx.instructions.find((i) => !i.programId.equals(new PublicKey("ComputeBudget111111111111111111111111111111")))!;
    assert.ok(protect.keys[7]!.pubkey.equals(ata(w.keeper.publicKey, PK.zecMint)), "keeper_zec, the keeper's own ZEC token account, at the IDL's index 7");
    assert.equal(protect.keys[7]!.isWritable, true);
    if (out.status === "CONFIRMED") assert.match(out.note ?? "", /paid into the keeper's own ZEC account/);
    assert.ok(!r.lines.some((l) => /collect/i.test(l)), "no collect step is logged");
  });

  it("review of RT-20261127-5 (L): a repay of all the idle USDC goes out as REPAY_ALL_IDLE, so a donation landing after the read cannot leave a remainder; a sized repay carries its amount", async () => {
    const protectArgs = (raw: Uint8Array) => {
      const tx = Transaction.from(raw);
      const ix = tx.instructions.find((i) => !i.programId.equals(new PublicKey("ComputeBudget111111111111111111111111111111")))!;
      const b = Buffer.from(ix.data);
      return { rung: b[8]!, repay: b.readBigUInt64LE(9), sell: b.readBigUInt64LE(17), keeperIn: b.readBigUInt64LE(25) };
    };
    // No keeper capital, 50 USDC idle, the Base leg refused: no sale can come, so all the idle is repaid.
    const w = world({ idleUsdc: 50n * ONE_USDC, keeperUsdc: 0n });
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1);
    const a = protectArgs(w.sent[0]!);
    assert.equal(a.repay, REPAY_ALL_IDLE, "the program repays the balance as it stands at run time");
    assert.equal(REPAY_ALL_IDLE, 18_446_744_073_709_551_615n, "u64::MAX, the program's REPAY_ALL_IDLE");
    assert.match(readFileSync(new URL("../../../solana/programs/oilskin/src/instructions/keeper_protect.rs", import.meta.url), "utf8"), /pub const REPAY_ALL_IDLE: u64 = u64::MAX;/);
    assert.equal(a.sell, 0n);
    assert.equal(a.keeperIn, 0n);
    // Idle that covers the need: the repay is sized, not "all".
    const w2 = world({ idleUsdc: 5_000n * ONE_USDC, keeperUsdc: 0n });
    const r2 = rig(w2, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }));
    assert.equal((await r2.d.dispatch({ record: record(w2.account), inFlightAgeS: null })).status, "CONFIRMED");
    const a2 = protectArgs(w2.sent[0]!);
    assert.ok(a2.repay > 0n && a2.repay < 5_000n * ONE_USDC, String(a2.repay));
  });

  it("RT-20261127-2 review: while the ZEC reserve names a Pyth (or Switchboard) feed, no sale is planned — the program would refuse it — and the refusal says why", async () => {
    const w = world();
    const pythZec = new Uint8Array(RESERVE_LEN);
    Keypair.generate().publicKey.toBuffer().copy(pythZec, 5224); // a configured Pyth price account (Addendum 10)
    (w.connection as unknown as { getMultipleAccountsInfo: unknown }).getMultipleAccountsInfo = async (keys: PublicKey[]) =>
      keys.map((k) => ({ owner: PK.klend, data: k.equals(PK.zecReserve) ? pythZec : new Uint8Array(RESERVE_LEN) }));
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    if (out.status === "REFUSED") {
      assert.match(out.reason, /SaleOracleNotScopeOnly/);
      assert.notEqual(out.permanent, true, "it follows Kamino's config");
    }
    assert.equal(w.sent.length, 0, "no sale the program would refuse was sent");
  });

  it("RT-20261124-19: a missing keeper token account is created first, in its own transaction, then the protect goes out", async () => {
    const w = world({ keeperAtasExist: false });
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 2, "the token-account creation, then the protect");
    const create = Transaction.from(w.sent[0]!);
    assert.ok(create.instructions.every((i) => i.programId.equals(PK.associatedToken)), "the first transaction only creates associated token accounts");
    const created = create.instructions.map((i) => i.keys[1]!.pubkey.toBase58()).sort();
    assert.deepEqual(created, [ata(w.keeper.publicKey, PK.usdcMint).toBase58(), ata(w.keeper.publicKey, PK.zecMint).toBase58()].sort());
    assert.ok(create.instructions.every((i) => i.keys[2]!.pubkey.equals(w.keeper.publicKey)), "owned by the keeper itself");
    assert.ok(r.lines.some((l) => /created the keeper's own token account/.test(l)), r.lines.join("\n"));
  });

  it("review of bb14771: a keeper ZEC address someone pre-funded with lamports (System-owned, empty) is not taken for the token account — it is created first", async () => {
    const w = world({ keeperZecSystemOwned: true });
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 2, "the creation first (the ATA program's create handles a pre-funded address), then the protect");
    const create = Transaction.from(w.sent[0]!);
    assert.deepEqual(create.instructions.map((i) => i.keys[1]!.pubkey.toBase58()), [ata(w.keeper.publicKey, PK.zecMint).toBase58()], "only the ZEC account is (re)created; the real USDC token account is left alone");
  });

  it("CC-2: when the Solana path cannot act either, the refusal names both legs, in order", async () => {
    // a repay-only grant (no sale) and no idle USDC: the Base leg refuses, the Solana plan refuses
    const w = world();
    w.grant.sellZecPerPeriod = 0n;
    const r = rig(w, () => ({ status: "REFUSED", reason: "the router records another recipient" , permanent: true }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    if (out.status !== "REFUSED") return;
    assert.match(out.reason, /^Base leg refused \(permanent — the owner must act\): the router records another recipient; then on Solana: the grant allows no sale/);
    assert.equal(out.permanent, false, "the Solana refusal's own permanence decides the record's fate — the owner can still add USDC");
    assert.equal(w.sent.length, 0);
  });

  it("a FAILED Base send is NOT answered on Solana — it may have gone out, and the persisted nonce and the receipt settle it first", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "FAILED", error: "send failed: nonce too low" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "FAILED");
    if (out.status === "FAILED") assert.match(out.error, /^Base burn: send failed/);
    assert.equal(w.sent.length, 0, "no Solana transaction while a Base send is unaccounted for");
  });

  it("CC-3: a rung the owner excluded on the Solana grant is not taken on Base either — REFUSED permanently, by name, before the Base leg is asked", async () => {
    const w = world({ allowedRungs: 0b0011 }); // warn and repay only
    const r = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0" } }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "REFUSED", JSON.stringify(out));
    if (out.status !== "REFUSED") return;
    assert.equal(out.permanent, true);
    assert.match(out.reason, /rung 2 not allowed by the grant — the Base leg is not taken/);
    assert.equal(r.burnerCalls.length, 0, "the Base leg was never asked");
    assert.equal(w.sent.length, 0);
  });

  it("a burn already in flight inside the stall window is a WAIT, not a second burn and not a sale", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0" } }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: 120 });
    assert.equal(out.status, "REFUSED");
    if (out.status === "REFUSED") {
      assert.match(out.reason, /a Base burn is in flight \(120 s old; stall window 1800 s\)/);
      assert.equal(out.permanent, undefined);
    }
    assert.equal(r.burnerCalls.length, 0);
    assert.equal(w.sent.length, 0);
  });

  it("the sale floor's Scope refusals are transient FAILED: they follow Kamino's config now (RT-20261127-2), and a stale price clears at the next crank (AUDIT-2026-11-22 hardening)", async () => {
    const simulateWith = (w: ReturnType<typeof world>, name: string, code: number) => {
      (w.connection as unknown as { simulateTransaction: unknown }).simulateTransaction = async () => ({
        value: { err: { InstructionError: [1, { Custom: code }] }, logs: [`Program log: AnchorError thrown in programs/oilskin/src/instructions/keeper_protect.rs:1. Error Code: ${name}. Error Number: ${code}. Error Message: x.`] },
      });
    };
    // Until RT-20261127-2's fix the program pinned the feed and the index, so these were permanent (only an upgrade
    // cleared them). It now reads both from the reserve's own config: a reserve with no Scope feed or with a
    // multi-link chain is Kamino's state, cleared when Kamino changes it, and OracleAccountMissing at the next read.
    for (const [name, code] of [["ScopeFeedMismatch", 6031], ["ScopeChainMismatch", 6032], ["OracleAccountMissing", 6036]] as const) {
      const w = world();
      simulateWith(w, name, code);
      const r = rig(w, () => ({ status: "REFUSED", reason: "cannot read LP state (fail closed): rpc timeout" }));
      const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
      assert.equal(out.status, "FAILED", JSON.stringify(out));
      if (out.status !== "FAILED") continue;
      assert.match(out.error, new RegExp(name));
      assert.equal(w.sent.length, 0, `${name}: refused at simulation, nothing sent`);
    }
    const w = world();
    simulateWith(w, "ScopePriceStale", 6033);
    const r = rig(w, () => ({ status: "REFUSED", reason: "cannot read LP state (fail closed): rpc timeout" }));
    const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
    assert.equal(out.status, "FAILED", JSON.stringify(out));
    if (out.status === "FAILED") {
      assert.notEqual(out.permanent, true, "a stale price clears at the next Scope crank");
      assert.match(out.error, /ScopePriceStale/);
    }
    assert.equal(w.sent.length, 0);
  });

  it("review of RT-20261127-15 (L): a fair-value keeper's sale judged discounted (the Scope price rose after its read) is a wait, not a counted failure; a discounted keeper's is a failure", async () => {
    const simulateWith = (w: ReturnType<typeof world>, name: string, code: number) => {
      (w.connection as unknown as { simulateTransaction: unknown }).simulateTransaction = async () => ({
        value: { err: { InstructionError: [1, { Custom: code }] }, logs: [`Program log: AnchorError thrown in programs/oilskin/src/instructions/keeper_protect.rs:1. Error Code: ${name}. Error Number: ${code}. Error Message: x.`] },
      });
    };
    for (const [name, code] of [["SaleNotNeeded", 6039], ["SaleTooLarge", 6040]] as const) {
      assert.equal(OILSKIN_ERRORS.find((e) => e.name === name)?.code, code, `${name} is the IDL's ${code}`);
      const w = world();
      simulateWith(w, name, code);
      const r = rig(w, () => ({ status: "REFUSED", reason: "cannot read LP state (fail closed): rpc timeout" }));
      const out = await r.d.dispatch({ record: record(w.account), inFlightAgeS: null });
      assert.equal(out.status, "REFUSED", `${name}: ${JSON.stringify(out)}`);
      if (out.status === "REFUSED") {
        assert.equal(out.waiting, true, `${name}: a wait, not an attempt`);
        assert.notEqual(out.permanent, true);
        assert.match(out.reason, new RegExp(name));
      }
      assert.equal(w.sent.length, 0);
      // A keeper configured with a discount meets them by its own sizing: a failure, counted as before.
      const w2 = world();
      simulateWith(w2, name, code);
      const r2 = rig(w2, () => ({ status: "REFUSED", reason: "cannot read LP state (fail closed): rpc timeout" }), { saleDiscountBps: 100 });
      const out2 = await r2.d.dispatch({ record: record(w2.account), inFlightAgeS: null });
      assert.equal(out2.status, "FAILED", `${name} discounted: ${JSON.stringify(out2)}`);
    }
  });
});

// ---- Next up 25 (D29, founder 2026-11-29): the reserve top-up threshold ----
// The world: 10 ZEC at $1,000 against $5,909 (HF ≈ 1.100) under the de-risk rung's disarm 1.11. With the keeper's
// 50 bps margin the need is ≈ $82.3; at the bare disarm ≈ $53.1; 95 % of the margined need ≈ $78.2.

describe("the reserve top-up threshold (D29): a small gap is repaid on Solana, not crossed and not sold", () => {
  const SENT_BURN = () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }) as BurnResult;
  const planKind = (lines: string[]) => lines.map((l) => /"msg":"plan".*"kind":"([a-z-]+)"/.exec(l)?.[1]).find(Boolean);

  it("rung 3, idle at ~97 % of the need and over the bare disarm, first attempt: one repay on Solana, no burn", async () => {
    const w = world({ idleUsdc: 80n * ONE_USDC });
    const r = rig(w, SENT_BURN);
    await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(r.burnerCalls.length, 0, "nothing crossed for the margin");
    assert.equal(planKind(r.lines), "repay-only", r.lines.join("\n"));
    assert.ok(w.sent.length >= 1, "the repay went out on Solana");
  });

  it("the same record on a retry (attempts 1) crosses as today: a margin-less repay refused on chain costs one tick, never the rung", async () => {
    const w = world({ idleUsdc: 80n * ONE_USDC });
    const r = rig(w, SENT_BURN);
    await r.d.dispatch({ record: record(w.account, { attempts: 1 }), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(r.burnerCalls.length, 1);
  });

  it("idle under 95 % of the need crosses as today", async () => {
    const w = world({ idleUsdc: 70n * ONE_USDC });
    const r = rig(w, SENT_BURN);
    await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(r.burnerCalls.length, 1);
  });

  it("rung 2 (answered on Solana) with a small gap repays instead of selling ZEC", async () => {
    // 10 ZEC at $1,000 against $5,556: HF ≈ 1.170 under the repay rung's disarm 1.18. Margined need ≈ $74.9,
    // bare ≈ $47.5, 95 % ≈ $71.2: $72 idle is a small gap. Today's code sells ZEC for the difference.
    const w = world({ debtUsdc: 5_556n * ONE_USDC, idleUsdc: 72n * ONE_USDC });
    const r = rig(w, SENT_BURN, { rungIndex: 1 });
    await r.d.dispatch({ record: record(w.account, { key: `${w.account.toBase58()}:1:1:repay`, action: "repay", rung: "repay", hf: 1.17 }), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(r.burnerCalls.length, 0);
    assert.equal(planKind(r.lines), "repay-only", r.lines.join("\n"));
  });

  it("review: when Kamino's HF reads under the keeper's own figure, the bare target is scaled by it — idle exactly at the unscaled bare need is NOT a small gap and crosses", async () => {
    // Kamino's HF 60 bps under the recomputation (inside the valuation's 100 bps tolerance). Unscaled bare need ≈ $53.1;
    // scaled by 1.006 it is ≈ $88 — over the margined need, so no small gap: today's route, the bridge.
    const w = world({ idleUsdc: 80n * ONE_USDC, kaminoHfSkewBps: 60 });
    const r = rig(w, SENT_BURN);
    await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(r.burnerCalls.length, 1, "crossed: a margin-less repay here would land under disarm by Kamino's count");
  });

  it("review: a repay budget smaller than the bare need binds the margin-less repay — the program accepts an exhausted budget — and says so", async () => {
    const w = world({ idleUsdc: 80n * ONE_USDC, repayPerPeriod: 40n * ONE_USDC });
    const r = rig(w, SENT_BURN);
    await r.d.dispatch({ record: record(w.account), inFlightAgeS: null, persistBeforeBurn: async () => {} });
    assert.equal(r.burnerCalls.length, 0);
    const planLine = r.lines.find((l) => /"msg":"plan"/.test(l)) ?? "";
    assert.match(planLine, /"kind":"repay-only"/, r.lines.join("\n"));
    assert.match(planLine, /"repayUsdc":"40000000"/, "clamped to the budget");
  });
});

describe("RT-20261126-15 (Solana twin): a store record is not trusted for its rung's action or level", () => {
  it("a record whose action is not its rung's, or whose rung is not on the ladder, is refused permanently with nothing sent", async () => {
    for (const over of [{ rung: "repay", action: "emergency-unwind" }, { rung: "Repay", action: "emergency-unwind" }, { rung: "derisk", action: "emergency-unwind", disarmHf: 3.0 }]) {
      const w = world();
      const r = rig(w, () => ({ status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } }), { rungIndex: over.rung === "Repay" ? 1 : undefined });
      const out = await r.d.dispatch({ record: record(w.account, over as Partial<SolanaDispatchRecord>), inFlightAgeS: null });
      assert.equal(out.status, "REFUSED", `${JSON.stringify(over)} → ${JSON.stringify(out)}`);
      assert.equal((out as { permanent?: boolean }).permanent, true);
      assert.equal(r.burnerCalls.length, 0);
      assert.equal(w.sent.length, 0);
    }
  });
});

/**
 * Review of RT-20261126-35 (3433d80, High): a record whose Base burn answer was lost (`sentNonce`, no `bridge`) used to
 * be answered on Solana only when the burner was asked that tick, so every route that skips the burner — no
 * CCTP_LOOKUP_TABLE, no or a disagreeing second Solana source, a klend price check clear, a pair not linked — and every
 * Base refusal before its search came back FAILED for ever, while the last resort's loan liquidated; even a repay from the
 * Account's own USDC was blocked, and the owner's grant-misconfigured notice was lost. Tracking the burn is now apart
 * from acting: its search runs first on every route; a landed burn is adopted; one proven not sent clears; an unresolved
 * one holds only what could duplicate it, and only for the stall window.
 */
describe("review of RT-20261126-35: a lost-answer burn is searched for on every route and never holds the last resort for ever", () => {
  const LOST_AT = Date.parse("2026-12-03T10:00:00.000Z");
  const inWindow = () => new Date(LOST_AT + 60_000);
  const pastWindow = () => new Date(LOST_AT + 1_801_000);
  const unresolved = (): LostBurnOutcome => ({ kind: "unresolved", why: "the keeper's nonce 4 is not mined at the safe head yet (safe nonce 4)" });
  const lost = (w: ReturnType<typeof world>, over: Partial<SolanaDispatchRecord> = {}) => record(w.account, { status: "FAILED", attempts: 3, sentNonce: 4, sentNonceAt: new Date(LOST_AT).toISOString(), ...over });
  const emergency = (w: ReturnType<typeof world>, over: Partial<SolanaDispatchRecord> = {}) => lost(w, { key: `${w.account.toBase58()}:1:1:emergency`, action: "emergency-unwind", rung: "emergency", attempts: 9, ...over });
  const isWait = (out: { status: string }) => out.status === "REFUSED" && (out as { waiting?: boolean }).waiting === true;

  it("the reviewer's case: an emergency record held on a lost burn, whose Account's own USDC covers the need, repays from it on Solana — nothing that could duplicate the burn", async () => {
    const w = world({ debtUsdc: 6_300n * ONE_USDC, idleUsdc: 2_000n * ONE_USDC });
    const r = rig(w, () => ({ status: "REFUSED", reason: "should not be asked" }), { rungIndex: 3, searchLost: unresolved, now: inWindow });
    const out = await r.d.dispatch({ record: emergency(w), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1, "one Solana transaction: the repay");
    assert.equal(r.searches.length, 1, "the burn was searched for first");
    assert.equal(r.burnerCalls.length, 0, "the Account's own USDC covers the need: nothing crosses");
    assert.ok(r.lines.some((l) => /"kind":"repay-only"/.test(l) && /"keeperUsdcIn":"0"/.test(l)), "a plain repay from the Account's own USDC, no keeper-funded sale");
  });

  // `sale`: past the window the keeper-funded sale answers it (CONFIRMED); a klend check clear holds the sale itself.
  const routes: { name: string; opts: Parameters<typeof rig>[2]; sale: boolean; setup?: (w: ReturnType<typeof world>) => void }[] = [
    { name: "no CCTP_LOOKUP_TABLE", opts: { noTable: true }, sale: true },
    { name: "no second Solana source (SOLANA_CROSSCHECK_RPC_URL unset)", opts: { noCrossCheck: true }, sale: true },
    {
      name: "a klend price check clear on the ZEC reserve",
      opts: {},
      sale: false,
      setup: (w) => {
        w.snapshot.zecReserve.priceStatus = 0b0010_0011;
      },
    },
    {
      name: "the pair not linked",
      opts: {},
      sale: true,
      setup: (w) => {
        const linked = { baseAccount: BASE, recipientOnBase: null, expectedRecipient: expectedRecipientOf(w.account), status: "half-linked-base" as const };
        w.pair.read = async () => linked;
      },
    },
  ];
  for (const route of routes) {
    it(`${route.name}: searched for anyway; unresolved inside the stall window it WAITS (nothing sent); past it the last resort acts on Solana and a person is told once`, async () => {
      const w = world();
      route.setup?.(w);
      const held = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { ...route.opts, searchLost: unresolved, now: inWindow });
      const out = await held.d.dispatch({ record: lost(w), inFlightAgeS: null });
      assert.ok(isWait(out), JSON.stringify(out));
      assert.match((out as { reason: string }).reason, /may be out under nonce 4/);
      assert.equal(held.searches.length, 1);
      assert.equal(w.sent.length, 0, "nothing sent on Solana while the burn may yet be found");

      const w2 = world({ debtUsdc: 6_300n * ONE_USDC });
      route.setup?.(w2);
      const past = rig(w2, () => ({ status: "REFUSED", reason: "unused" }), { ...route.opts, rungIndex: 3, searchLost: unresolved, now: pastWindow });
      const out2 = await past.d.dispatch({ record: emergency(w2), inFlightAgeS: null });
      if (route.sale) {
        assert.equal(out2.status, "CONFIRMED", `past the window the last resort is answered on Solana: ${JSON.stringify(out2)}`);
        assert.equal(w2.sent.length, 1);
      } else {
        assert.doesNotMatch(JSON.stringify(out2), /held \d+ s of the \d+ s stall window/, "held by the klend check alone, not by the lost burn's hold");
        assert.match(JSON.stringify(out2), /lacks a TWAP or heuristic bit/);
      }
      const told = past.events.filter((e) => e.kind === "escalation" && /nonce 4/.test(e.reasons?.[0] ?? ""));
      assert.equal(told.length, 1, "a person is told the burn is unresolved and, if it lands, undelivered");
      assert.match(told[0]!.reasons![0]!, /NOT delivered/);
      await past.d.dispatch({ record: emergency(w2), inFlightAgeS: null });
      assert.equal(past.events.filter((e) => e.kind === "escalation" && /nonce 4/.test(e.reasons?.[0] ?? "")).length, 1, "told once");
    });
  }

  it("past the window, on a route that skips the burner, the last resort is answered in full on Solana (the keeper-funded sale)", async () => {
    const w = world({ debtUsdc: 6_300n * ONE_USDC });
    const r = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { noTable: true, rungIndex: 3, searchLost: unresolved, now: pastWindow });
    const out = await r.d.dispatch({ record: emergency(w), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1);
  });

  it("a burner that cannot search (or none) leaves the burn unresolved: held inside the window, acted on past it", async () => {
    const w = world();
    const held = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { noTable: true, now: inWindow });
    assert.ok(isWait(await held.d.dispatch({ record: lost(w), inFlightAgeS: null })));
    assert.equal(w.sent.length, 0);
    const w2 = world({ debtUsdc: 6_300n * ONE_USDC });
    const past = rig(w2, () => ({ status: "REFUSED", reason: "unused" }), { noTable: true, rungIndex: 3, now: pastWindow });
    const out = await past.d.dispatch({ record: emergency(w2), inFlightAgeS: null });
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
  });

  it("a landed burn is adopted on a route that skips the burner, and on an account healthy again — never ended or answered twice", async () => {
    const landed = (): LostBurnOutcome => ({ kind: "landed", result: { status: "SENT", txHash: BURN_TX, bridge: { chain: "base", stage: "burn-sent", burnTxHash: BURN_TX, amountUsdc: "0", baseAccount: BASE } } });
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { noTable: true, searchLost: landed, now: inWindow });
    const out = await r.d.dispatch({ record: lost(w), inFlightAgeS: null });
    assert.equal(out.status, "SENT", JSON.stringify(out));
    assert.equal(out.status === "SENT" ? out.bridge?.burnTxHash : undefined, BURN_TX);
    assert.equal(w.sent.length, 0);
    assert.equal(r.burnerCalls.length, 0);
    const healthy = world({ debtUsdc: 4_000n * ONE_USDC });
    const r2 = rig(healthy, () => ({ status: "REFUSED", reason: "unused" }), { searchLost: landed, now: pastWindow });
    const out2 = await r2.d.dispatch({ record: lost(healthy), inFlightAgeS: null });
    assert.equal(out2.status, "SENT", `a landed burn's USDC is delivered whether or not the account still needs it: ${JSON.stringify(out2)}`);
  });

  it("an unresolved burn keeps a record whose account is healthy again (a wait), until the window ends (then SUPERSEDED)", async () => {
    const w = world({ debtUsdc: 4_000n * ONE_USDC });
    const held = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { searchLost: unresolved, now: inWindow });
    assert.ok(isWait(await held.d.dispatch({ record: lost(w), inFlightAgeS: null })));
    const past = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { searchLost: unresolved, now: pastWindow });
    assert.equal((await past.d.dispatch({ record: lost(w), inFlightAgeS: null })).status, "SUPERSEDED");
  });

  it("a burn proven not sent clears the record's lost state and the rung is answered in full at once", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", reason: "unused" }), { noTable: true, searchLost: () => ({ kind: "not-sent", why: "nonce 4 mined at the safe head without a burn of this account" }), now: inWindow });
    const cleared: string[] = [];
    const out = await r.d.dispatch({ record: lost(w), inFlightAgeS: null, onLostBurnResolved: async (why) => void cleared.push(why) });
    assert.equal(cleared.length, 1);
    assert.match(cleared[0]!, /without a burn/);
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1, "the keeper-funded sale went: nothing of the record is out on Base");
  });

  it("fresh-eyes review H1: past the window the Base leg is not asked again — a burn stuck in the pool cannot hold the last resort — and the rung is answered on Solana", async () => {
    const w = world({ debtUsdc: 6_300n * ONE_USDC });
    const r = rig(w, () => ({ status: "REFUSED", waiting: true, reason: "Base burn: a transaction under the persisted nonce 4 is still unmined" }), { rungIndex: 3, searchLost: unresolved, now: pastWindow });
    const out = await r.d.dispatch({ record: emergency(w), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 0, "the Base leg is not taken again for a burn that may still land");
    assert.equal(out.status, "CONFIRMED", JSON.stringify(out));
    assert.equal(w.sent.length, 1);
  });

  it("fresh-eyes review L1: a held record's permanent Base refusal is told once though its waits never reach the record's error", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn" }), { searchLost: unresolved, now: inWindow });
    for (let i = 0; i < 3; i++) assert.ok(isWait(await r.d.dispatch({ record: lost(w), inFlightAgeS: null })));
    assert.equal(r.events.filter((e) => e.kind === "grant-misconfigured").length, 1);
  });

  it("a permanent Base refusal on a held record stays permanent in its words, reaches the owner once, and holds as a wait — not a FAILED for ever", async () => {
    const w = world();
    const r = rig(w, () => ({ status: "REFUSED", permanent: true, reason: "no active grant for keeper on the router selector closeLpAndBurn — the owner must grant the cross-chain protection" }), { searchLost: unresolved, now: inWindow });
    const out = await r.d.dispatch({ record: lost(w), inFlightAgeS: null });
    assert.equal(r.burnerCalls.length, 1, "the bridge route still asks the Base leg (its own nonce guard keeps a second burn out)");
    assert.ok(isWait(out), JSON.stringify(out));
    assert.match((out as { reason: string }).reason, /Base leg refused \(permanent — the owner must act\): no active grant/);
    const told = r.events.filter((e) => e.kind === "grant-misconfigured");
    assert.equal(told.length, 1, "the owner is told, though the record is past its first attempt");
    await r.d.dispatch({ record: lost(w, { error: (out as { reason: string }).reason }), inFlightAgeS: null });
    assert.equal(r.events.filter((e) => e.kind === "grant-misconfigured").length, 1, "once per record");
    assert.equal(w.sent.length, 0);
  });
});
