/**
 * RT-20261129-6: the bridge-out trusted any fresh positive Scope ZEC price. Kamino's own checks on that price — the ZEC
 * reserve's heuristic band and its TWAP limits — were not applied, so a price 10 % high let a 9 % lowball through and a
 * u64-max price passed any quote. The page now reads the price, its TWAP and the reserve's own limits from the chain
 * (`readZecScopeCheckedPrice`), applies klend's checks (`exitReferenceUsd`), and measures a quote against the LOWER of
 * the price and its TWAP. The reserve and price bytes are mainnet's, captured 2026-09-12 (slot 446,506,191).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PublicKey } from "@solana/web3.js";
import type { ExitQuote } from "@zyo/shared";
import { PK } from "../lib/solana/addresses";
import { readZecScopeCheckedPrice, reserveTokenChecksAt, scopeSourceAt, type ScopeCheckedPrice } from "../lib/solana/reads";
import { exitPriceRefusal, exitReferenceUsd } from "../lib/exit";

const fixture = JSON.parse(readFileSync(join(__dirname, "../../services/yield/test/fixtures/solana-mainnet-2026-09-12.json"), "utf8")) as { blockTime: number; accounts: Record<string, { dataBase64: string }> };
const bytes = (k: string) => Uint8Array.from(Buffer.from(fixture.accounts[k]!.dataBase64, "base64"));
const RESERVE = bytes("zecReserve");
const SCOPE = bytes("scopePrices");
const T = fixture.blockTime;

test("the ZEC reserve's own checks decode from mainnet's bytes: $400-$2,000, 1,000 bps from TWAP index 429, 240 s", () => {
  assert.deepEqual(reserveTokenChecksAt(RESERVE), { twapIndex: 429, heuristicLowUsd: 400, heuristicHighUsd: 2000, maxTwapDivergenceBps: 1000, maxAgeTwapS: 240 });
  assert.equal(reserveTokenChecksAt(new Uint8Array(100)), null);
  const noTwap = RESERVE.slice();
  new DataView(noTwap.buffer).setUint16(5152, 0xffff, true);
  assert.equal(reserveTokenChecksAt(noTwap), null, "no TWAP chain: nothing to check against");
});

test("readZecScopeCheckedPrice reads the price, its TWAP and the limits from the feed the reserve names", async () => {
  const feed = scopeSourceAt(RESERVE)!.feed;
  const conn = {
    getAccountInfo: async (key: PublicKey) => (key.equals(PK.zecReserve) ? { owner: PK.klend, data: RESERVE } : key.equals(feed) ? { owner: PK.scope, data: SCOPE } : null),
  };
  const p = await readZecScopeCheckedPrice(conn as never);
  assert.ok(p);
  assert.equal(p!.priceUsd, 1126.80425);
  assert.ok(Math.abs(p!.twapUsd - 1129.85528923564199) < 1e-9);
  assert.deepEqual([p!.heuristicLowUsd, p!.heuristicHighUsd, p!.maxTwapDivergenceBps, p!.maxAgeTwapS], [400, 2000, 1000, 240]);
  // the reference is the lower of the two at the capture's own time
  assert.deepEqual(exitReferenceUsd(p, T * 1000), { usd: 1126.80425 });
  // a feed not owned by Scope is not read
  const forged = { getAccountInfo: async (key: PublicKey) => (key.equals(PK.zecReserve) ? { owner: PK.klend, data: RESERVE } : { owner: PK.klend, data: SCOPE }) };
  assert.equal(await readZecScopeCheckedPrice(forged as never), null);
});

const P = 746.004;
const NOW = Date.parse("2026-11-29T18:08:16Z");
const S = Math.floor(NOW / 1000);
const price = (over: Partial<ScopeCheckedPrice> = {}): ScopeCheckedPrice => ({
  priceUsd: P,
  unixTimestamp: S - 5,
  twapUsd: P,
  twapUnixTimestamp: S - 30,
  heuristicLowUsd: 400,
  heuristicHighUsd: 2000,
  maxTwapDivergenceBps: 1000,
  maxAgeTwapS: 240,
  ...over,
});
const fair = (800 / P) * 1e8;
const q = (zatoshiOut: number): ExitQuote =>
  ({
    dry: false, origin: "usdcBase", amountIn: "800000000", zatoshiOut: String(zatoshiOut), minZatoshiOut: String(Math.floor(zatoshiOut * 0.99)), timeEstimateS: 100, withdrawFee: null, refundFee: "2400",
    depositAddress: "0x00000000000000000000000000000000000dead1", depositDeadline: new Date(NOW + 2 * 3600e3).toISOString(), requestDeadline: new Date(NOW + 2 * 3600e3).toISOString(),
    refundTo: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", recipient: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", correlationId: "c", signature: "ed25519:x", quoteTimestamp: new Date(NOW).toISOString(), readAtMs: NOW, readAtMonoMs: NaN, verifiedIn: "x",
  }) as ExitQuote;

test("control: an honest quote 0.5 % under a price at its TWAP is shown", () => {
  assert.equal(exitPriceRefusal(q(Math.floor(fair * 0.995)), price(), NOW), null);
});

test("attack: a price 10 % above its TWAP (inside Kamino's 1,000 bps) no longer lets a 9 % lowball through", () => {
  const spike = price({ priceUsd: P * 1.1 });
  assert.deepEqual(exitReferenceUsd(spike, NOW), { usd: P }, "Kamino's band admits it; the reference is the TWAP");
  assert.match(exitPriceRefusal(q(Math.floor(fair * 0.91)), spike, NOW) ?? "", /worse than ZEC's market price/);
});

test("attack: a u64-max price, a price under the band, a price 11 % off its TWAP, a stale TWAP, no TWAP configured: all refused", () => {
  const any = q(1);
  for (const [label, p] of [
    ["u64 max", price({ priceUsd: 1.8446744073709552e19 })],
    ["under $400", price({ priceUsd: 399, twapUsd: 399 })],
    ["above $2,000", price({ priceUsd: 2001, twapUsd: 2001 })],
    ["11 % above TWAP", price({ priceUsd: P * 1.11 })],
    ["10 % below TWAP (klend measures against the price)", price({ priceUsd: P * 0.9 })],
    ["TWAP 241 s old", price({ twapUnixTimestamp: S - 241 })],
    ["no TWAP configured", price({ maxTwapDivergenceBps: 0 })],
    ["a NaN TWAP", price({ twapUsd: NaN })],
  ] as const) {
    assert.notEqual(exitPriceRefusal(any, p, NOW), null, label);
  }
  assert.notEqual(exitPriceRefusal(any, null, NOW), null, "no price");
});

test("a heuristic bound of 0 is no bound, as in klend", () => {
  assert.deepEqual(exitReferenceUsd(price({ heuristicLowUsd: 0, heuristicHighUsd: 0, priceUsd: 5, twapUsd: 5 }), NOW), { usd: 5 });
});
