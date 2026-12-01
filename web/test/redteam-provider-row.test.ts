/**
 * Red team RT-20261124-25 (Low): a dropped PROVIDER() row classifies the AaveV3Venue as kind 'other',
 * so its USDC debt — already counted in the Aave pool leg — is counted a second time, the pool-versus-venue
 * cross-check is skipped (no venue is 'aave'), and grantDebtUsd sizes the Base keeper grant from twice the debt.
 *
 * web/lib/reads.ts:531 (kind = 'aave' only when PROVIDER decodes), :570 (otherDebtUsdc sums every 'other'),
 * :972-980 (cross-check needs an 'aave' venue); web/lib/keeper.ts grantDebtUsd.
 *
 * Passing = the attack fails: an unreadable PROVIDER row either refuses the grant sizing or yields the
 * real debt (within 1 %), never ~2× it. Fails today because grantDebtUsd returns ~2× the debt.
 *
 * In-memory stubs only (no network, no fs, no env). Fixtures copied from web/test/reads.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AAVE_V3, BASE_TOKENS } from "@zyo/shared";
import { readAccount, readMarket, type ReadClient } from "../lib/reads";
import { grantDebtUsd } from "../lib/keeper";
import { DEMO_MARKET } from "../lib/demo";

const CFG = {
  cbBTC: [8n, 7300n, 7800n, 10750n, 5000n, true, true, false, true, false],
  WETH: [18n, 8000n, 8300n, 10500n, 1500n, true, true, false, true, false],
  USDC: [6n, 7500n, 7800n, 10500n, 1000n, true, true, false, true, false],
  cbZEC: [0n, 0n, 0n, 0n, 0n, false, false, false, false, false],
} as const;
const ray = (pct: number) => BigInt(Math.round(pct * 1e6)) * 10n ** 19n;
const DATA = {
  cbBTC: [0n, 0n, 0n, 0n, 0n, ray(DEMO_MARKET.reserves.cbBTC!.supplyAprPct), ray(DEMO_MARKET.reserves.cbBTC!.variableBorrowAprPct), 0n, 0n, 0n, 0n, 0n],
  WETH: [0n, 0n, 0n, 0n, 0n, ray(DEMO_MARKET.reserves.WETH!.supplyAprPct), ray(DEMO_MARKET.reserves.WETH!.variableBorrowAprPct), 0n, 0n, 0n, 0n, 0n],
  USDC: [0n, 0n, 0n, 0n, 0n, ray(DEMO_MARKET.reserves.USDC!.supplyAprPct), ray(DEMO_MARKET.reserves.USDC!.variableBorrowAprPct), 0n, 0n, 0n, 0n, 0n],
  cbZEC: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
} as const;
const e8 = (usd: number) => BigInt(Math.round(usd * 1e8));
const e6 = (usdc: number) => BigInt(Math.round(usdc * 1e6));
const PRICE = { cbBTC: e8(DEMO_MARKET.reserves.cbBTC!.priceUsd), WETH: e8(DEMO_MARKET.reserves.WETH!.priceUsd), USDC: 100_000_000n, cbZEC: 0n } as const;
const PX = DEMO_MARKET.reserves.cbBTC!.priceUsd;
/** 0.5 cbBTC on Aave borrowed to 40 % LTV (HF = 0.78 / 0.40 = 1.95). */
const AAVE_COLLATERAL_USD = 0.5 * PX;
const AAVE_DEBT_USDC = 0.5 * PX * 0.4;
const AAVE_AVAILABLE_USD = 0.5 * PX * 0.73 - AAVE_DEBT_USDC;

type Sym = keyof typeof CFG;
const symOf = (addr: string): Sym => (Object.keys(BASE_TOKENS) as Sym[]).find((s) => BASE_TOKENS[s as keyof typeof BASE_TOKENS].address.toLowerCase() === addr.toLowerCase())!;

const REGISTRY = "0x5555555555555555555555555555555555555555" as const;
const LP_VENUE = "0x6666666666666666666666666666666666666666" as const;
const AAVE_VENUE = "0x7777777777777777777777777777777777777777" as const;
const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const OWNER = "0x1111111111111111111111111111111111111111" as const;

/** The Aave pool, oracle, factory and LP venue, answered as reads.test.ts's fakeClient answers them. */
function basePool(c: { address: string; functionName: string; args?: readonly unknown[] }): unknown {
  const asset = symOf(String(c.args?.[0] ?? ""));
  switch (c.functionName) {
    case "getReserveConfigurationData":
      return [...CFG[asset]];
    case "getReserveData":
      return [...DATA[asset]];
    case "getAssetPrice":
      return PRICE[asset];
    case "balanceOf":
      return c.address.toLowerCase() === BASE_TOKENS.cbBTC.address.toLowerCase() ? 123_000_000n : 0n;
    case "accountOf":
      return ACCOUNT;
    case "getUserAccountData":
      return [e8(AAVE_COLLATERAL_USD), e8(AAVE_DEBT_USDC), e8(AAVE_AVAILABLE_USD), 7800n, 7300n, 1_950_000_000_000_000_000n];
    case "getUserReserveData": {
      const a = symOf(String(c.args?.[0]));
      if (a === "cbBTC") return [50_000_000n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, true];
      if (a === "USDC") return [0n, 0n, e6(AAVE_DEBT_USDC), 0n, 0n, 0n, 0n, 0n, false];
      return [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false];
    }
    case "entryHfWad":
      return 0n;
    case "positionsOf":
      return [];
    default:
      throw new Error(`unexpected ${c.functionName}`);
  }
}

/** The AaveV3Venue mirroring the pool (same debt, same collateral, same HF) — except PROVIDER() is rate-limited. */
const aaveVenueProviderDropped: Record<string, (args?: readonly unknown[]) => unknown> = {
  PROVIDER: () => {
    throw new Error("HTTP request failed. Status: 429 Too Many Requests");
  },
  healthFactor: () => 1_950_000_000_000_000_000n,
  debt: () => e6(AAVE_DEBT_USDC),
  collateral: (args) => (String(args?.[1] ?? "").toLowerCase() === BASE_TOKENS.cbBTC.address.toLowerCase() ? 50_000_000n : 0n),
  liquidationThresholdBps: (args) => (String(args?.[0] ?? "").toLowerCase() === BASE_TOKENS.cbBTC.address.toLowerCase() ? 7800n : 8300n),
  enabled: () => true,
};
const aaveVenueHealthy = { ...aaveVenueProviderDropped, PROVIDER: () => AAVE_V3.poolAddressesProvider };

const registryAaveOnly: Record<string, (asset: string) => unknown> = {
  venueOf: () => AAVE_VENUE,
  previousVenues: () => [],
  isEnabled: (asset) => asset !== BASE_TOKENS.cbZEC.address.toLowerCase(),
};

/** Multicall3 is unavailable (or the batch was rate-limited), so safeMulticall takes the per-call fallback. */
function client(venue: Record<string, (args?: readonly unknown[]) => unknown>): ReadClient {
  const answer = (c: { address: string; functionName: string; args?: readonly unknown[] }): unknown => {
    const addr = c.address.toLowerCase();
    if (addr === REGISTRY.toLowerCase()) {
      const fn = registryAaveOnly[c.functionName];
      if (!fn) throw new Error(`registry: unexpected ${c.functionName}`);
      return fn(String(c.args?.[0] ?? "").toLowerCase());
    }
    if (addr === AAVE_VENUE.toLowerCase()) {
      const fn = venue[c.functionName];
      if (!fn) throw new Error(`execution reverted: ${c.functionName} not on this venue`);
      return fn(c.args);
    }
    return basePool(c);
  };
  return {
    async multicall() {
      throw new Error("HTTP request failed. Status: 429 Too Many Requests (batch)");
    },
    async readContract(c) {
      return answer(c as never);
    },
    async getCode({ address }) {
      return address.toLowerCase() === ACCOUNT.toLowerCase() ? "0x6080" : "0x";
    },
  };
}

const readOpts = { factory: "0x3333333333333333333333333333333333333333", lpVenue: LP_VENUE, registry: REGISTRY } as const;

test("RT-20261124-25 control: with PROVIDER readable, the grant is sized from the real debt", async () => {
  const market = await readMarket(client(aaveVenueHealthy));
  const a = await readAccount(client(aaveVenueHealthy), OWNER, market, readOpts);
  assert.equal(a.venues?.venues[0]?.kind, "aave");
  const g = grantDebtUsd(a, 1);
  assert.ok("usd" in g, "control: the grant is sized");
  assert.ok(Math.abs(g.usd - AAVE_DEBT_USDC) / AAVE_DEBT_USDC < 0.01, `control: ${g.usd} ≈ ${AAVE_DEBT_USDC}`);
});

test("RT-20261124-25: a rate-limited PROVIDER row must not double the debt the keeper grant is sized from", async () => {
  const market = await readMarket(client(aaveVenueProviderDropped));
  const a = await readAccount(client(aaveVenueProviderDropped), OWNER, market, readOpts);
  assert.ok(a.aave, "the Aave pool leg read fine");
  assert.ok(a.venues && a.venues.venues.length === 1, "the registry named one venue");
  const v = a.venues!.venues[0];

  const g = grantDebtUsd(a, 1);
  const sized = "usd" in g ? g.usd : null;
  const safe = "refused" in g || (sized !== null && Math.abs(sized - AAVE_DEBT_USDC) / AAVE_DEBT_USDC < 0.01);
  assert.ok(
    safe,
    `DEFECT: the AaveV3Venue whose PROVIDER() row failed was classified '${v.kind}' and still readable=${v.readable}; ` +
      `its ${v.debtUsdc} USDC debt was counted again as otherDebtUsdc=${a.venues!.otherDebtUsdc}, the pool-vs-venue cross-check was skipped, ` +
      `and grantDebtUsd sized the keeper grant from ${sized} USD against a real debt of ${AAVE_DEBT_USDC.toFixed(2)} USD ` +
      `(${sized !== null ? (sized / AAVE_DEBT_USDC).toFixed(2) : "?"}× — every grant line doubles)`,
  );
});
