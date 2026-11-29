import { test } from "node:test";
import assert from "node:assert/strict";
import {
  KAMINO_ZCASH_MARKET,
  KAMINO_ZCASH_SNAPSHOT_2026_09_12,
  KLEND_SEEDS,
  SOLANA_PROGRAMS,
  SOLANA_TOKENS,
  isSolanaAddress,
  ZEC_MINT_AUTHORITY_SEEDS,
  kaminoCurveAprBps,
  maxOfferedLtvBps,
  maxOfferedLtvStopBps,
  entryHfForLtv,
  rungDropPct,
  liquidationDropPct,
} from "../dist/index.js";

test("every Solana address in shared decodes to exactly 32 bytes of base58", () => {
  const all: string[] = [
    ...Object.values(SOLANA_PROGRAMS),
    ...Object.values(SOLANA_TOKENS).flatMap((t) => [t.mint, t.mintAuthority, t.freezeAuthority ?? t.mint]),
    KAMINO_ZCASH_MARKET.lendingMarket,
    KAMINO_ZCASH_MARKET.lendingMarketOwner,
    KAMINO_ZCASH_MARKET.scopeOraclePrices,
    KAMINO_ZCASH_MARKET.scopeOracleMappings,
    ...Object.values(KAMINO_ZCASH_MARKET.reserves).flatMap((r) => [
      r.address,
      r.mint,
      r.liquiditySupplyVault,
      r.liquidityFeeVault,
      r.collateralMint,
      r.collateralSupplyVault,
    ]),
  ];
  for (const a of all) assert.ok(isSolanaAddress(a), `${a} is not a 32-byte base58 key`);
  assert.ok(!isSolanaAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), "an EVM address must not pass");
});

test("the reserves point at the mints and the Scope indices the facts file recorded (2026-09-12)", () => {
  const { ZEC, USDC } = KAMINO_ZCASH_MARKET.reserves;
  assert.equal(ZEC.mint, SOLANA_TOKENS.ZEC.mint);
  assert.equal(USDC.mint, SOLANA_TOKENS.USDC.mint);
  assert.deepEqual(ZEC.scopePriceChain, [430]);
  assert.deepEqual(ZEC.scopeTwapChain, [429]);
  assert.deepEqual(USDC.scopePriceChain, [13]);
  assert.deepEqual(USDC.scopeTwapChain, [456]);
  assert.equal(KAMINO_ZCASH_SNAPSHOT_2026_09_12.scope.zecEntry, ZEC.scopePriceChain[0]);
  assert.deepEqual(KAMINO_ZCASH_SNAPSHOT_2026_09_12.scope.zecSources, [407, 428]);
});

test("the bridged ZEC mint has no freeze authority; USDC does; the mint authority seeds are recorded", () => {
  assert.equal(SOLANA_TOKENS.ZEC.freezeAuthority, null);
  assert.equal(SOLANA_TOKENS.ZEC.kind, "bridged");
  assert.equal(SOLANA_TOKENS.ZEC.decimals, 8);
  assert.equal(typeof SOLANA_TOKENS.USDC.freezeAuthority, "string");
  assert.equal(SOLANA_TOKENS.USDC.decimals, 6);
  assert.deepEqual([...ZEC_MINT_AUTHORITY_SEEDS], ["authority"]);
  assert.equal(KLEND_SEEDS.lendingMarketAuthority, "lma");
  assert.equal(KLEND_SEEDS.userMetadata, "user_meta");
});

test("shared carries no LTV, LT or rate for Solana outside the dated snapshot object", () => {
  const keys = Object.keys(KAMINO_ZCASH_MARKET.reserves.ZEC);
  for (const k of keys) assert.ok(!/ltv|threshold|rate|apr|apy/i.test(k), `reserve ref must not carry ${k}`);
});

test("the entry rule on Kamino's numbers: the 1.13 floor says 57.52 % (57 % at the stop), Kamino's own cap is 40 %, the offer is 40 % at HF 1.625", () => {
  const lt = KAMINO_ZCASH_SNAPSHOT_2026_09_12.zec.liquidationThresholdPct * 100;
  const venueLtv = KAMINO_ZCASH_SNAPSHOT_2026_09_12.zec.loanToValuePct * 100;
  assert.equal(maxOfferedLtvBps(lt), 5752);
  assert.equal(maxOfferedLtvStopBps(lt), 5700);
  assert.equal(maxOfferedLtvBps(lt, 1.25), 5200, "the 1.25 floor's 52 % (before Next up 89)");
  const offered = Math.min(maxOfferedLtvStopBps(lt), venueLtv);
  assert.equal(offered, 4000);
  assert.equal(entryHfForLtv(lt, offered), 1.625);
  const drop = (id: "warn" | "repay" | "derisk" | "emergency") => Math.round(rungDropPct(id, lt, offered) * 10) / 10;
  // the floor's ladder (1.12 / 1.09 / 1.07 / 1.05 since Next up 89) on a 1.625 entry
  assert.equal(drop("warn"), 31.1);
  assert.equal(drop("repay"), 32.9);
  assert.equal(drop("derisk"), 34.2);
  assert.equal(drop("emergency"), 35.4);
  assert.equal(Math.round(liquidationDropPct(lt, offered) * 10) / 10, 38.5);
});

test("kaminoCurveAprBps reproduces the projection table in VERIFIED-SOLANA-FACTS.md", () => {
  const curve = KAMINO_ZCASH_SNAPSHOT_2026_09_12.usdc.borrowRateCurve;
  assert.equal(kaminoCurveAprBps(curve, 0), 119);
  assert.equal(kaminoCurveAprBps(curve, 5000), 279);
  assert.equal(kaminoCurveAprBps(curve, 9000), 725);
  assert.equal(kaminoCurveAprBps(curve, 10000), 3860);
  // 55.27 % utilisation → 3.378 %; 65.76 % → 4.547 % (crosses Base's 4.5469 %); 92.73 % → 11.674 %
  assert.equal(Math.round(kaminoCurveAprBps(curve, 5527) * 10) / 10, 337.8);
  assert.equal(Math.round(kaminoCurveAprBps(curve, 6576) * 10) / 10, 454.7);
  assert.equal(Math.round(kaminoCurveAprBps(curve, 9273) * 10) / 10, 1167.4);
  // padded terminal points (Kamino stores 11) are tolerated
  const padded = [...curve, [10000, 3860], [10000, 3860]] as const;
  assert.equal(kaminoCurveAprBps(padded, 9999), kaminoCurveAprBps(curve, 9999));
  assert.throws(() => kaminoCurveAprBps(curve, 10001), RangeError);
  assert.throws(() => kaminoCurveAprBps(curve, -1), RangeError);
  assert.throws(() => kaminoCurveAprBps(curve, 1.5), RangeError);
  assert.throws(() => kaminoCurveAprBps([], 0), RangeError);
});
