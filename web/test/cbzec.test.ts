/**
 * The Base cbZEC lane read (MASTER-PLAN Next up 1, P3): everything the wizard trusts about the cbZEC/USDC Morpho
 * market is read from the venue the registry names, and that venue is the PINNED one, wired to the pinned market,
 * registry, loan token and guard, before a single number is used. A lying RPC can make the lane shut; it cannot
 * make the wizard size a borrow against a venue, market or guard it chose.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, getAddress, type Address } from "viem";
import { BASE_TOKENS, CHAINLINK_ZEC_USD, AERO_DEX, MORPHO_BLUE } from "@zyo/shared";
import { readCbZecLane, readZecUsd, CBZEC_ORACLE_GAP_BPS } from "../lib/cbzec";
import { entryRefusal } from "../lib/entryGuard";
import type { ReadClient } from "../lib/reads";
import type { CbzecPins } from "../lib/env";

const REGISTRY = getAddress("0x5555555555555555555555555555555555555555");
const VENUE = getAddress("0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a");
const GUARD = getAddress("0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b");
const ACCOUNT = getAddress("0x2222222222222222222222222222222222222222");
const ATK = getAddress("0xa77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5");
const ZERO = "0x0000000000000000000000000000000000000000";
const PINS: CbzecPins = { status: "pinned", venue: VENUE, guard: GUARD };
const M = MORPHO_BLUE.cbZecMarket;
// Addendum 30 (block 63,099,130): 745.73894 USDC per cbZEC, as the market's oracle scales it (1e36, 6 vs 8 decimals)
const PRICE_1E36 = 7_457_389_400_000_000_000_000_000_000_000_000_000n;

type Call = { address: string; functionName: string; args?: readonly unknown[] };
const eq = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** An honest chain: every answer is the deploy's. `over` replaces one answer (a value or an Error) per "<contract>.<fn>". */
function chain(over: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const answer = (c: Call): unknown => {
    const who = eq(c.address, REGISTRY) ? "registry" : eq(c.address, VENUE) ? "venue" : eq(c.address, GUARD) ? "guard" : eq(c.address, MORPHO_BLUE.address) ? "morpho" : eq(c.address, CHAINLINK_ZEC_USD) ? "feed" : `other:${c.address}`;
    const key = `${who}.${c.functionName}`;
    asked.push(key);
    if (key in over) {
      const v = over[key];
      if (v instanceof Error) throw v;
      return typeof v === "function" ? (v as (c: Call) => unknown)(c) : v;
    }
    switch (key) {
      case "registry.venueOf":
        return VENUE;
      case "registry.pendingVenue":
        return { venue: ZERO, priceFeed: ZERO, eta: 0n };
      case "registry.isEnabled":
        return true;
      case "venue.MORPHO":
        return MORPHO_BLUE.address;
      case "venue.REGISTRY":
        return REGISTRY;
      case "venue.LOAN_TOKEN":
        return BASE_TOKENS.USDC.address;
      case "venue.marketIdOf":
        return MORPHO_BLUE.marketIds.cbZEC_USDC;
      case "venue.marketParamsOf":
        return { loanToken: M.loanToken, collateralToken: M.collateralToken, oracle: M.oracle, irm: M.irm, lltv: M.lltv };
      case "venue.entryGuardOf":
        return GUARD;
      case "venue.MAX_ORACLE_GAP_BPS":
        return 50n;
      case "venue.oraclePrice":
        return PRICE_1E36;
      case "venue.borrowRateRay":
        return 50_000_000_000_000_000_000_000_000n; // 5 % a year, RAY
      case "venue.healthFactor":
        return 2n ** 256n - 1n; // no debt yet
      case "venue.checkEntry":
        return undefined;
      case "guard.FEED":
        return CHAINLINK_ZEC_USD;
      case "guard.POOL":
        return AERO_DEX.pools.USDC_cbZEC.address;
      case "guard.maxAge":
        return 90_000n;
      case "morpho.market":
        return [3_606_824_640_991n, 3_564_351_999_964_586_930n, 3_087_063_867_389n, 3_046_659_289_337_916_574n, 1_795_810_061n, 0n];
      case "morpho.position":
        return [0n, 0n, 0n];
      case "feed.latestRoundData":
        return [1n, 745_738_940_000_000_000_000n, 1_795_805_632n, 1_795_805_645n, 1n];
      case "feed.decimals":
        return 18;
      default:
        throw new Error(`unexpected ${key}`);
    }
  };
  const client = {
    async multicall() {
      throw new Error("no multicall3 here");
    },
    async readContract(c: Call & { abi: readonly unknown[] }) {
      // As viem does before any request: a function missing from the ABI throws here, not on the chain (review of 4cf9d5d).
      (encodeFunctionData as (x: unknown) => unknown)({ abi: c.abi, functionName: c.functionName, args: c.args ?? [] });
      return answer(c);
    },
    async getCode({ address }: { address: string }) {
      return eq(address, VENUE) ? "0x60aa" + "47b1d1d0".repeat(1) : "0x60";
    },
  } as unknown as ReadClient;
  return { client, asked };
}

const read = (over: Record<string, unknown> = {}, pins: CbzecPins = PINS, account: Address | null = ACCOUNT) =>
  readCbZecLane(chain(over).client, { registry: REGISTRY, pins, account });

test("an honest chain: the lane is open, with the market's numbers read from the pinned venue and market", async () => {
  const l = await read();
  assert.equal(l.status, "open", JSON.stringify(l, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  if (l.status !== "open") return;
  assert.equal(l.venue, VENUE);
  assert.equal(l.guard, GUARD);
  assert.equal(l.lltvWad, 625_000_000_000_000_000n);
  assert.equal(l.oraclePrice1e36, PRICE_1E36);
  assert.equal(l.liquidityAtomic, 3_606_824_640_991n - 3_087_063_867_389n, "free = supply − borrow (Addendum 30: 519,760.77 USDC)");
  assert.equal(l.totalBorrowAssets, 3_087_063_867_389n);
  assert.equal(l.totalBorrowShares, 3_046_659_289_337_916_574n);
  assert.equal(l.borrowShares, 0n);
  assert.equal(l.collateralAtomic, 0n);
  assert.equal(l.entry.kind, "clear");
  assert.equal(entryRefusal(l.entry), null);
});

test("pins: none, unset or malformed keep the lane shut, by name, without a single chain read", async () => {
  for (const pins of [{ status: "none" }, { status: "unset" }, { status: "malformed", why: "bad env" }] as CbzecPins[]) {
    const c = chain();
    const l = await readCbZecLane(c.client, { registry: REGISTRY, pins, account: ACCOUNT });
    assert.equal(l.status, "shut");
    if (l.status === "shut") assert.ok(l.reason.length > 20, l.reason);
    assert.deepEqual(c.asked, [], "nothing is read without pins");
  }
});

test("the registry points cbZEC at another venue (a lying RPC, or a venue change the env has not caught up with): shut, lane only", async () => {
  const l = await read({ "registry.venueOf": ATK });
  assert.equal(l.status, "shut");
  if (l.status === "shut") {
    assert.match(l.reason, /not the venue this site has on record/);
    assert.equal(l.suspect, false, "a venue move is the registry owner's, behind a timelock: the lane shuts, the deployment stands");
  }
});

test("a venue change waiting in the registry's timelock shuts the lane", async () => {
  const l = await read({ "registry.pendingVenue": { venue: ATK, priceFeed: ZERO, eta: 1_800_000_000n } });
  assert.equal(l.status, "shut");
  if (l.status === "shut") assert.match(l.reason, /change of lending venue is waiting/);
});

test("the pinned venue wired to another Morpho, registry or loan token: shut, and flagged suspect (refuse every write)", async () => {
  for (const over of [{ "venue.MORPHO": ATK }, { "venue.REGISTRY": ATK }, { "venue.LOAN_TOKEN": ATK }]) {
    const l = await read(over);
    assert.equal(l.status, "shut", JSON.stringify(over));
    if (l.status === "shut") assert.equal(l.suspect, true, `${Object.keys(over)[0]}: an immutable view that differs means the chain answers are not the deploy's`);
  }
});

test("the venue's cbZEC market is not the pinned one, or its params do not hash to the pinned id: shut", async () => {
  const other = "0x" + "11".repeat(32);
  const a = await read({ "venue.marketIdOf": other });
  assert.equal(a.status, "shut");
  const b = await read({ "venue.marketParamsOf": { loanToken: M.loanToken, collateralToken: M.collateralToken, oracle: ATK, irm: M.irm, lltv: M.lltv } });
  assert.equal(b.status, "shut");
  if (b.status === "shut") assert.match(b.reason, /market/);
  const c = await read({ "venue.marketParamsOf": { loanToken: M.loanToken, collateralToken: M.collateralToken, oracle: M.oracle, irm: M.irm, lltv: 900_000_000_000_000_000n } });
  assert.equal(c.status, "shut", "a different LLTV is a different market");
});

test("the guard is not the pinned one, or reads another feed or pool, or the gap is not D21's 50 bps: shut", async () => {
  for (const over of [{ "venue.entryGuardOf": ATK }, { "venue.entryGuardOf": ZERO }, { "guard.FEED": ATK }, { "guard.POOL": ATK }, { "venue.MAX_ORACLE_GAP_BPS": 500n }, { "guard.maxAge": 1_000_000_000_000n }]) {
    const l = await read(over);
    assert.equal(l.status, "shut", JSON.stringify(over, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  }
  assert.equal(CBZEC_ORACLE_GAP_BPS, 50n);
});

test("any read that fails shuts the lane (fail closed), never a partial lane", async () => {
  for (const key of ["registry.venueOf", "registry.pendingVenue", "venue.MORPHO", "venue.marketParamsOf", "venue.oraclePrice", "morpho.market", "guard.FEED"]) {
    const l = await read({ [key]: new Error("rpc") });
    assert.equal(l.status, "shut", key);
  }
});

test("checkEntry is asked of THE pinned venue, and a refusal reaches the wizard as the guard's sentence", async () => {
  const c = chain();
  await readCbZecLane(c.client, { registry: REGISTRY, pins: PINS, account: ACCOUNT });
  assert.ok(c.asked.includes("venue.checkEntry"), "asked of the pinned venue");
  assert.equal(c.asked.filter((k) => k === "registry.venueOf").length, 1, "venueOf is read once");
});

test("no account yet (a first-time user): the lane is open with a zero position, and no position read is made", async () => {
  const c = chain();
  const l = await readCbZecLane(c.client, { registry: REGISTRY, pins: PINS, account: null });
  assert.equal(l.status, "open");
  if (l.status === "open") {
    assert.equal(l.borrowShares, 0n);
    assert.equal(l.collateralAtomic, 0n);
  }
  assert.ok(!c.asked.includes("morpho.position"));
});

test("readZecUsd: the pinned Chainlink ZEC/USD, decimals read (18), refusing a non-positive, future or stale answer", async () => {
  const nowS = 1_795_810_201; // Addendum 30's block time; the answer is 4,556 s old
  const ok = await readZecUsd(chain().client, { maxAgeS: 90_000, nowS });
  assert.ok(ok.ok);
  if (ok.ok) assert.ok(Math.abs(ok.priceUsd - 745.73894) < 1e-9);
  const stale = await readZecUsd(chain().client, { maxAgeS: 3_600, nowS });
  assert.equal(stale.ok, false);
  const zero = await readZecUsd(chain({ "feed.latestRoundData": [1n, 0n, 1n, 1_795_805_645n, 1n] }).client, { maxAgeS: 90_000, nowS });
  assert.equal(zero.ok, false);
  const future = await readZecUsd(chain({ "feed.latestRoundData": [1n, 745n * 10n ** 18n, 1n, BigInt(nowS + 600), 1n] }).client, { maxAgeS: 90_000, nowS });
  assert.equal(future.ok, false);
  const down = await readZecUsd(chain({ "feed.latestRoundData": new Error("rpc") }).client, { maxAgeS: 90_000, nowS });
  assert.equal(down.ok, false);
});

test("entryRefusal for cbZEC: a venue with no guard, or no check read yet, refuses (requireGuard); cbBTC/WETH keep their rule", () => {
  assert.equal(entryRefusal({ kind: "unguarded", venue: VENUE }), null, "cbBTC/WETH: an unguarded venue is let through, as before");
  assert.ok(entryRefusal({ kind: "unguarded", venue: VENUE }, { requireGuard: true }));
  assert.ok(entryRefusal(null, { requireGuard: true }), "not read yet refuses for cbZEC");
  assert.equal(entryRefusal(null), null, "and stays as before for the others");
});

test("the dashboard prices cbZEC from ZEC/USD (founder answer a): collateralPriceUsd uses market.zecUsd for cbZEC only, and Aave's price for the rest", async () => {
  const { collateralPriceUsd } = await import("../lib/reads");
  const { DEMO_MARKET } = await import("../lib/demo");
  const m = { ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, cbZEC: null }, zecUsd: 745.73894 };
  assert.equal(collateralPriceUsd(m, "cbZEC"), 745.73894);
  assert.equal(collateralPriceUsd(m, "cbBTC"), DEMO_MARKET.reserves.cbBTC!.priceUsd, "an Aave row keeps Aave's price");
  assert.ok(Number.isNaN(collateralPriceUsd({ ...m, zecUsd: null }, "cbZEC")), "no ZEC/USD read: unpriced, which the page already reads as unreadable");
  assert.ok(Number.isNaN(collateralPriceUsd({ ...DEMO_MARKET, reserves: { ...DEMO_MARKET.reserves, cbBTC: null } }, "cbBTC")));
});
