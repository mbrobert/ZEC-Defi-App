/**
 * Next up 150 (review of 78b822f, Low): the keeper names the account's largest collateral in its unwind, so a venue
 * change on that one collateral (the router's KeeperAssetNotAllowed, Next up 44) stopped ALL protection until the owner
 * re-allowed it — even when another collateral the owner allowed, its lending contracts unchanged, repays the same
 * debt. On that refusal the keeper now tries the account's other held collaterals, largest first, whose exit lists
 * reach every book the account owes; one is used only when its own simulation passes, exactly one transaction is
 * sent, and the owner is told the dominant one is still paused. Otherwise the hold stands as before.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { ladderFor } from "@zyo/shared";
import { GRANT_SELECTORS } from "../src/abi/oilskin.js";
import { KeeperDispatcher } from "../src/dispatch/keeperDispatcher.js";
import type { DispatchResult } from "../src/dispatch/types.js";
import { Logger, memorySink } from "../src/log.js";
import { AaveReader, aaveAddressesFromShared, reserveSpecsFromShared } from "../src/services/chain.js";
import { VenueReader } from "../src/services/venues.js";
import type { DispatchRecord, VenueBook } from "../src/store/keeperStore.js";
import type { Address } from "../src/types/evm.js";
import { ACCOUNT_A, CBBTC, USDC, WETH, newMockChain } from "./fixtures.js";
import { MORPHO_VENUE_ADDR, MockOilskin } from "./mockOilskin.js";

const LADDER_125 = ladderFor(1.25);
const ROUTER = getAddress("0x2000000000000000000000000000000000000001") as Address;
const LP_VENUE = getAddress("0x2000000000000000000000000000000000000002") as Address;
const CL_POOL = getAddress("0x3000000000000000000000000000000000000003") as Address;
const KEY = ("0x" + "42".repeat(32)) as Hex;
const KEEPER = privateKeyToAccount(KEY).address;
const POOL = ("0x" + "aa".repeat(32)) as Hex;
const SQRT_P = 5_000_000_000_000_000_000_000_000_000n;
const CFG = { deadlineMs: 500, bandToleranceBps: 100, bandMaxToleranceBps: 500, txDeadlineS: 120, priceMaxAgeS: 3 * 3600, oracleDeviationBps: 300, hfToleranceBps: 100, swapMaxSlippageBps: 100, maxValueProbes: 24, grantExpiryWarnS: 7 * 86_400 };

/** 40 WETH (the dominant: $98,138 × 0.83) and 1 cbBTC ($79,600 × 0.78) on the Aave venue, USDC owed for HF `hf`. */
const WETH_AMT = 40n * 10n ** 18n;
const ONE_BTC = 100_000_000n;
const debtFor = (hf: number) => BigInt(Math.round(((40 * 2_453.45 * 0.83 + 79_600 * 0.78) / hf) * 1e6));

function record(over: Partial<DispatchRecord> = {}): DispatchRecord {
  const now = "2026-12-02T00:00:00.000Z";
  return { key: `${ACCOUNT_A.toLowerCase()}:1:1:repay`, account: ACCOUNT_A.toLowerCase() as Address, episode: 1, seq: 1, action: "repay", rung: "repay", hf: 1.15, status: "PENDING", attempts: 0, createdAt: now, updatedAt: now, ...over };
}

function rig(opts: { venues?: boolean; hangNotice?: boolean } = { venues: true }) {
  const chain = newMockChain();
  chain.setPosition(ACCOUNT_A, { collateral: [{ asset: WETH, amount: WETH_AMT }, { asset: CBBTC, amount: ONE_BTC }], debt: [{ asset: USDC, amount: debtFor(1.15) }] });
  const oil = new MockOilskin(chain, { router: ROUTER, lpVenue: LP_VENUE });
  oil.install([ACCOUNT_A]);
  oil.poolPrices.set(POOL, SQRT_P);
  oil.setPositions(ACCOUNT_A, [1n, 2n, 3n].map((id) => ({ id, poolId: POOL })));
  oil.grant(KEEPER, ROUTER, GRANT_SELECTORS["StrategyRouter.unwind"]);
  const client = chain.publicClient();
  const wallet = createWalletClient({ account: privateKeyToAccount(KEY), chain: base, transport: chain.transport() });
  const reader = new AaveReader(client, aaveAddressesFromShared(), reserveSpecsFromShared(), { deadlineMs: 500 });
  const venues = opts.venues ? new VenueReader(client, ROUTER, { deadlineMs: 500 }) : null;
  const notified: { kind: string; severity: string; reasons?: string[]; detail?: Record<string, unknown> }[] = [];
  const notifier = {
    failures: 0,
    channels: ["test"],
    hasPersonChannel: true,
    deliver: async (e: { kind: string; severity: string; reasons?: string[]; detail?: Record<string, unknown> }) => {
      notified.push(e);
      // A channel that never answers (the notifier's per-channel wait can run past the dispatch deadline).
      if (opts.hangNotice && e.kind === "grant-misconfigured") await new Promise(() => undefined);
      return { personReached: true };
    },
  };
  const dispatcher = new KeeperDispatcher({ client, wallet, keeper: KEEPER, router: ROUTER, lpVenue: LP_VENUE, usdc: USDC, reader, venues, ladder: LADDER_125, log: new Logger(memorySink().sink, "debug"), config: CFG, now: () => new Date(Number(chain.nowS) * 1000), notifier });
  const sent = () => oil.unwindNamed.filter((u) => u.mutate);
  let books: VenueBook[] | undefined;
  const persistBeforeSend = async (info: { venueBooks?: VenueBook[] }) => {
    books = info.venueBooks;
  };
  return { chain, oil, dispatcher, notified, sent, persistBeforeSend, books: () => books };
}

const lower = (a: string) => a.toLowerCase();
function refused(r: DispatchResult): Extract<DispatchResult, { status: "REFUSED" }> {
  assert.equal(r.status, "REFUSED", JSON.stringify(r));
  return r as Extract<DispatchResult, { status: "REFUSED" }>;
}

describe("Next up 150: the keeper protects through another allowed collateral when the dominant one is paused", () => {
  it("WETH paused, cbBTC allowed on the same lending contract: ONE transaction, naming cbBTC, repays the debt and confirms; the owner is told WETH is still paused", async () => {
    const r = rig();
    r.oil.keeperPaused.add(lower(WETH));
    const res = await r.dispatcher.dispatch({ record: record(), valuation: null, persistBeforeSend: r.persistBeforeSend });
    assert.equal(res.status, "SENT", `today the dominant's hold stops all protection: ${JSON.stringify(res)}`);
    assert.deepEqual(r.sent().map((u) => lower(u.asset)), [lower(CBBTC)], "exactly one send, and it names the allowed collateral");
    // the paused collateral was asked once by the value probes (they stop at the refusal) and once by the simulation, never sent
    const wethAsks = r.oil.unwindNamed.filter((u) => lower(u.asset) === lower(WETH));
    assert.ok(wethAsks.length <= 2 && wethAsks.every((u) => !u.mutate), JSON.stringify(wethAsks));
    const c = await r.dispatcher.confirm(record({ status: "SENT", txHash: (res as { txHash: Hex }).txHash, venueBooks: r.books() }));
    assert.equal(c.status, "CONFIRMED", JSON.stringify(c));
    const told = r.notified.filter((e) => e.kind === "grant-misconfigured");
    assert.equal(told.length, 1, JSON.stringify(r.notified));
    assert.equal(told[0].severity, "warn");
    assert.match(told[0].reasons![0], /paused on WETH.*went through cbBTC.*allow the keeper on WETH again/);
  });

  it("every held collateral paused: the dominant's hold stands — waiting, told at once, nothing sent — and names what the other one answered", async () => {
    const r = rig();
    r.oil.keeperPaused.add(lower(WETH));
    r.oil.keeperPaused.add(lower(CBBTC));
    const h = refused(await r.dispatcher.dispatch({ record: record(), valuation: null }));
    assert.equal(h.waiting, true);
    assert.equal(h.escalateNow, true);
    assert.notEqual(h.permanent, true);
    assert.match(h.reason, /Keep the keeper on/);
    assert.match(h.reason, /No other collateral could carry the protection: cbBTC: paused too \(KeeperAssetNotAllowed\)/);
    assert.equal(r.sent().length, 0);
    assert.equal(r.notified.filter((e) => e.kind === "grant-misconfigured").length, 0);
  });

  it("an allowed collateral whose lending contracts do not reach the debt is never named: the hold stands, nothing simulated through it", async () => {
    const r = rig();
    r.oil.keeperPaused.add(lower(WETH));
    // cbBTC's registry entry points only at the Morpho venue (deployed there): its unwind would repay nothing on Aave,
    // where the account owes — a naive retry would close LP for no protection.
    r.oil.setVenue(CBBTC, MORPHO_VENUE_ADDR, false);
    const h = refused(await r.dispatcher.dispatch({ record: record(), valuation: null }));
    assert.equal(h.waiting, true);
    assert.match(h.reason, /cbBTC: its lending contracts do not reach the debt on 0x/);
    assert.equal(r.oil.unwindNamed.filter((u) => lower(u.asset) === lower(CBBTC)).length, 0, "cbBTC was not even simulated");
    assert.equal(r.sent().length, 0);
  });

  it("the other collateral's own simulation refuses (the venue's price guard): the dominant's hold stands, waiting and told at once — never a counted failure", async () => {
    const r = rig();
    r.oil.keeperPaused.add(lower(WETH));
    r.oil.twapGuard = { kind: "far", pool: CL_POOL, spotTick: -1200, twapTick: -400 };
    const h = refused(await r.dispatcher.dispatch({ record: record(), valuation: null }));
    assert.equal(h.waiting, true);
    assert.equal(h.escalateNow, true);
    assert.match(h.reason, /cbBTC: the venue is holding the keeper's LP close.*SpotFarFromTwap/);
    assert.equal(r.sent().length, 0);
  });

  it("without the venue reader there is no proof another collateral reaches the debt: the hold stands", async () => {
    const r = rig({ venues: false });
    r.oil.keeperPaused.add(lower(WETH));
    const h = refused(await r.dispatcher.dispatch({ record: record(), valuation: null }));
    assert.match(h.reason, /no venue reader/);
    assert.equal(r.oil.unwindNamed.filter((u) => lower(u.asset) === lower(CBBTC)).length, 0);
    assert.equal(r.sent().length, 0);
  });

  it("the dominant allowed: today's path exactly — WETH named, no alternate read, nobody told", async () => {
    const r = rig();
    const res = await r.dispatcher.dispatch({ record: record(), valuation: null });
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.equal(r.oil.unwindNamed.filter((u) => lower(u.asset) === lower(CBBTC)).length, 0);
    assert.deepEqual(r.sent().map((u) => lower(u.asset)), [lower(WETH)]);
    assert.equal(r.notified.filter((e) => e.kind === "grant-misconfigured").length, 0);
  });

  it("the owner revoked the keeper on the dominant collateral (or never allowed it): the hold stands — no other collateral is used in its place", async () => {
    const r = rig();
    r.oil.keeperPaused.add(lower(WETH));
    r.oil.keeperRevoked.add(lower(WETH));
    const h = refused(await r.dispatcher.dispatch({ record: record(), valuation: null }));
    assert.equal(h.waiting, true);
    assert.equal(h.escalateNow, true);
    assert.match(h.reason, /has not allowed the keeper on WETH \(never allowed, or revoked\).*nor through another collateral/);
    assert.doesNotMatch(h.reason, /changed since/);
    assert.equal(r.oil.unwindNamed.filter((u) => lower(u.asset) === lower(CBBTC)).length, 0, "cbBTC was not even simulated");
    assert.equal(r.sent().length, 0);
  });

  it("the allow flag cannot be read: fail closed — the hold stands, nothing through another collateral", async () => {
    const r = rig();
    r.oil.keeperPaused.add(lower(WETH));
    r.oil.keeperFlagUnreadable = true;
    const h = refused(await r.dispatcher.dispatch({ record: record(), valuation: null }));
    assert.match(h.reason, /could not be read, so no other collateral is used/);
    assert.equal(r.oil.unwindNamed.filter((u) => lower(u.asset) === lower(CBBTC)).length, 0);
    assert.equal(r.sent().length, 0);
  });

  it("a notifier that never answers after a send through another collateral cannot turn the SENT into a stall", async () => {
    const r = rig({ venues: true, hangNotice: true });
    r.oil.keeperPaused.add(lower(WETH));
    const res = await Promise.race([
      r.dispatcher.dispatch({ record: record(), valuation: null }),
      new Promise<DispatchResult>((resolve) => setTimeout(() => resolve({ status: "FAILED", error: "dispatch waited on the owner notice" }), 2_000)),
    ]);
    assert.equal(res.status, "SENT", JSON.stringify(res));
    assert.equal(r.notified.filter((e) => e.kind === "grant-misconfigured").length, 1, "the notice still went out");
  });
});
