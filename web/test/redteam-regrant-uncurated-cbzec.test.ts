/**
 * RT-20261127-17 (Low) — a live cbZEC keeper line held for a position whose pool is no longer in CURATED_POOLS
 * can never be re-signed before the grant expires, so keeper protection of that position lapses at expiry.
 *
 * Flaw: web/lib/keeper.ts:299-301 — mergeGrantLines returns an Error for any carried BASE_TOKENS line with no key
 * in `caps`; web/lib/execute.ts:564-575 — grantLineCaps sets a cbZEC key only when given a cbZEC price; and
 * web/app/dashboard/page.tsx:313-339 — the only cbZEC price the re-grant passes comes from poolImpliedUsdPrices
 * over positions whose `p.pool` is set (i.e. found in CURATED_POOLS). A delisted cbZEC pool leaves `p.pool`
 * undefined, so `sizedAll` is false (live lines are carried), no cbZEC cap exists, and every re-grant before
 * expiry is refused ("cannot check against a price"). After expiry the live line is filtered out, the fresh
 * grant has no cbZEC line, and the keeper's unwind of that position reverts TokenNotBudgeted(cbZEC).
 * The same refusal blocks /new opens with keeper protection (web/lib/execute.ts:252).
 *
 * A fix must make true: a re-grant that carries a live cbZEC line for a held position keeps a BOUNDED cbZEC line
 * (priced from a source independent of the curated pool list — e.g. the ZEC/USD feed the keeper already uses, or
 * the position's own on-chain pool), rather than refusing. The safe-outcome test below models exactly the caps the
 * dashboard builds today when the cbZEC position's pool is uncurated (`implied` empty, cbBTC/WETH from Aave).
 * If a fix adds a new price input to grantLineCaps' call site rather than inside it, update the caps
 * construction here to mirror the new dashboard wiring — the assertion (not an Error, cbZEC line > 0 and
 * bounded) is what must hold.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_TOKENS } from "@zyo/shared";
import { mergeGrantLines, type KeeperTokenBudget } from "../lib/keeper";
import { grantCapPrices, grantLineCaps, grantTokenLimits } from "../lib/execute";

const DEBT_USD = 1_000;
// Test fixtures only (not chain facts): any positive prices exercise the same code path.
const CBBTC_PRICE = 80_000;
const WETH_PRICE = 2_500;
const CBZEC_PRICE = 50;

const U = BASE_TOKENS.USDC.address;
const C = BASE_TOKENS.cbBTC.address;
const A = BASE_TOKENS.AERO.address;
const Z = BASE_TOKENS.cbZEC.address;

/** What the dashboard sizes for the curated (cbBTC-collateral) positions it can see: USDC, cbBTC, AERO. */
function needed() {
  return grantTokenLimits(
    DEBT_USD,
    { address: C, symbol: "cbBTC", decimals: BASE_TOKENS.cbBTC.decimals, priceUsd: CBBTC_PRICE },
    [],
  );
}

/** The live grant: the same three lines plus the cbZEC line the app signed when the cbZEC LP was opened. */
function liveWithCbZec(cbzecLine: bigint): KeeperTokenBudget[] {
  return [
    ...needed().map((l) => ({
      token: l.token,
      symbol: l.token === U ? "USDC" : l.token === C ? "cbBTC" : l.token === A ? "AERO" : "?",
      amountPerPeriod: l.amountPerPeriod,
      spent: 0n,
    })),
    { token: Z, symbol: "cbZEC", amountPerPeriod: cbzecLine, spent: 0n },
  ];
}

// The cbZEC line the app would have signed at open (W3-MED-1 sizing from the pool-implied price).
const SIGNED_CBZEC_LINE = grantLineCaps(DEBT_USD, { cbZEC: CBZEC_PRICE })[Z.toLowerCase()];

test("control: with a cbZEC cap present, a carried live cbZEC line merges and stays bounded by the cap", () => {
  assert.ok(typeof SIGNED_CBZEC_LINE === "bigint" && SIGNED_CBZEC_LINE > 0n, "fixture: a cbZEC price yields a cbZEC cap");
  const caps = grantLineCaps(DEBT_USD, { cbBTC: CBBTC_PRICE, WETH: WETH_PRICE, cbZEC: CBZEC_PRICE });
  const r = mergeGrantLines(needed(), liveWithCbZec(SIGNED_CBZEC_LINE), true, caps);
  assert.ok(!(r instanceof Error), `merge refused: ${(r as Error).message}`);
  const z = (r as { token: string; amountPerPeriod: bigint }[]).find((l) => l.token.toLowerCase() === Z.toLowerCase());
  assert.equal(z?.amountPerPeriod, SIGNED_CBZEC_LINE, "the honest line is carried unchanged");
  // And an inflated read is still trimmed to the cap.
  const inflated = mergeGrantLines(needed(), liveWithCbZec(10n ** 30n), true, caps) as { token: string; amountPerPeriod: bigint }[];
  assert.equal(inflated.find((l) => l.token.toLowerCase() === Z.toLowerCase())?.amountPerPeriod, caps[Z.toLowerCase()]);
});

test("control: an uncurated pool's live line for a token the app does not know is still not carried", () => {
  const stranger = "0x00000000000000000000000000000000000000aa" as `0x${string}`;
  const caps = grantLineCaps(DEBT_USD, { cbBTC: CBBTC_PRICE, WETH: WETH_PRICE });
  const r = mergeGrantLines(needed(), [{ token: stranger, symbol: "?", amountPerPeriod: 10n ** 30n, spent: 0n }], true, caps);
  assert.ok(!(r instanceof Error));
  assert.ok(!(r as { token: string }[]).some((l) => l.token === stranger));
});

test("RT-20261127-17 safe outcome: a live cbZEC line for a position whose pool is uncurated is re-signed, bounded, before expiry", () => {
  // Exactly the caps dashboard/page.tsx builds when the cbZEC position's p.pool is undefined:
  // poolImpliedUsdPrices saw no cbZEC pool (implied = {}), and cbBTC/WETH come from Aave.
  // Setup mirrors the fix's wiring (as this header asks): the caps come from grantCapPrices, with cbZecGrantPriceUsd's
  // answer missing (cbZecPrice undefined) and the market read's Chainlink ZEC/USD (zecUsd) beside the Aave prices.
  const implied: Partial<Record<string, number>> = {};
  const market = { reserves: { cbBTC: { priceUsd: CBBTC_PRICE }, WETH: { priceUsd: WETH_PRICE } }, zecUsd: CBZEC_PRICE, zecUsdAgreed: CBZEC_PRICE } as never;
  const caps = grantLineCaps(DEBT_USD, grantCapPrices({ implied, market, cbZecPrice: undefined }));
  // sizedAll is false (a position has no known pool), so carryUnlisted = true.
  const r = mergeGrantLines(needed(), liveWithCbZec(SIGNED_CBZEC_LINE), true, caps);
  assert.ok(
    !(r instanceof Error),
    `the renewal before expiry is refused, so the keeper's cbZEC budget for the held position lapses at expiry: ${(r as Error).message}`,
  );
  const z = (r as { token: string; amountPerPeriod: bigint }[]).find((l) => l.token.toLowerCase() === Z.toLowerCase());
  assert.ok(z && z.amountPerPeriod > 0n, "the re-grant keeps a cbZEC line for the held position");
  assert.ok(z!.amountPerPeriod <= SIGNED_CBZEC_LINE * 10n, "and the carried cbZEC line is bounded, not re-signed at whatever the read RPC says");
});
