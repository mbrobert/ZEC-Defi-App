/**
 * RT-20261129-5: the bridge-out's 1 % band was measured with the withdraw fee added back, and a fee up to 1 % of the ZEC
 * bought passed with no tick, so a quote 0.999 % worse than Scope plus a 1 % fee delivered about 2 % under Scope with
 * nobody asked. What ARRIVES is now measured too: more than the band under ZEC's reference price needs the holder's
 * tick (D39: a holder may pay a larger fee if they say so). The bridge's own price is still refused above the band.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExitQuote } from "@zyo/shared";
import { ENV } from "../lib/env";
import { exitPriceRefusal, exitShortfallAboveLine, requestExitQuote } from "../lib/exit";
import type { ScopeCheckedPrice } from "../lib/solana/reads";

const P = 746.004;
const NOW = Date.parse("2026-11-29T18:08:16Z");
const S = Math.floor(NOW / 1000);
const fair = (800 / P) * 1e8;
const price = (ts = S - 5): ScopeCheckedPrice => ({ priceUsd: P, unixTimestamp: ts, twapUsd: P, twapUnixTimestamp: ts, heuristicLowUsd: 400, heuristicHighUsd: 2000, maxTwapDivergenceBps: 1000, maxAgeTwapS: 240 });
const quote = (zatoshiOut: number, withdrawFee: number): ExitQuote =>
  ({
    dry: false, origin: "usdcBase", amountIn: "800000000", zatoshiOut: String(zatoshiOut), minZatoshiOut: String(Math.floor(zatoshiOut * 0.99)), timeEstimateS: 152, withdrawFee: String(withdrawFee), refundFee: "2400",
    depositAddress: "0x00000000000000000000000000000000000dead1", depositDeadline: new Date(NOW + 2 * 3600e3).toISOString(), requestDeadline: new Date(NOW + 2 * 3600e3).toISOString(),
    refundTo: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", recipient: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", correlationId: "c", signature: "ed25519:x", quoteTimestamp: new Date(NOW).toISOString(), readAtMs: NOW, readAtMonoMs: NaN, verifiedIn: "x",
  }) as ExitQuote;
// the red team's scene: the bridge's price 0.999 % worse, then a fee of exactly 1 % of the ZEC bought
const bought = Math.ceil(fair / 1.00999);
const SCENE = quote(bought - Math.floor(bought / 100), Math.floor(bought / 100));
// a recorded honest row (docs/research/near-intents-exit-vs-scope-2026-11-29.json): 0.53 % before a 32,000 zatoshi fee
const HONEST = quote(106640435, 32000);

test("attack: 0.999 % spread plus a 1 % fee is not sent unless the holder ticks; with the tick it may go (D39)", () => {
  const r = exitPriceRefusal(SCENE, price(), NOW);
  assert.ok(r && /2\.1 % less/.test(r) && /Tick the box/.test(r), `the holder is asked: ${r}`);
  assert.equal(exitPriceRefusal(SCENE, price(), NOW, true), null);
});

test("control: an honest quote and its 32,000 zatoshi fee need no tick", () => {
  assert.equal(exitPriceRefusal(HONEST, price(), NOW), null);
  assert.equal(exitShortfallAboveLine(HONEST, price()), null);
});

test("the bridge's own price over the band is refused even with the tick", () => {
  const low = quote(Math.floor(fair * 0.985) - 32000, 32000);
  assert.match(exitPriceRefusal(low, price(), NOW, true)!, /worse than ZEC's market price/);
});

test("the screen's tick shows on the last price read, however old; Send decides on a fresh one", () => {
  const old = price(S - 3600);
  assert.match(exitShortfallAboveLine(SCENE, old)!.sentence, /fee of .* ZEC, the ZEC that arrives is 2\.1 % less/);
  assert.notEqual(exitPriceRefusal(SCENE, old, NOW, true), null, "an hour-old price never lets a send go");
});

test("the quote is shown with the shortfall (the holder reads it and may tick), and the page passes the tick to Send", async () => {
  (ENV as unknown as { zecExitEnabled: boolean }).zecExitEnabled = true;
  try {
    const fetchImpl = (async (url: string, init?: { body?: string }) => {
      if (url.includes("/v1/exit-readiness")) return new Response(JSON.stringify({ ready: true, blockedBy: null, reason: "" }), { status: 200 });
      const sent = JSON.parse(init!.body!);
      return new Response(
        JSON.stringify({
          quote: { amountIn: sent.amount, amountOut: SCENE.zatoshiOut, minAmountOut: SCENE.minZatoshiOut, timeEstimate: 152, withdrawFee: SCENE.withdrawFee, refundFee: "2400" },
          quoteRequest: { ...sent, depositMode: "SIMPLE" },
          correlationId: "c",
          timestamp: new Date(NOW).toISOString(),
          signature: "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz",
        }),
        { status: 201 }
      );
    }) as unknown as typeof fetch;
    const r = await requestExitQuote(
      { origin: "usdcBase", amount: "800000000", recipient: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", wallet: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", forbidden: { addresses: [] }, dry: true },
      { fetchImpl, now: () => NOW, zecPrice: async () => price() }
    );
    assert.equal(r.kind, "quote");
  } finally {
    (ENV as unknown as { zecExitEnabled: boolean }).zecExitEnabled = false;
  }
  const src = readFileSync(join(__dirname, "..", "components", "ZecExitStep.tsx"), "utf8");
  const recheck = src.slice(src.indexOf("const recheckNow"), src.indexOf("const gate = submitted"));
  assert.match(recheck, /exitPriceRefusal\(issued, fresh, Date\.now\(\), feeAccepted\)/);
  assert.match(src, /\{\(feeAbove \|\| shortfall\) && !sent && !submitted && \(/, "the tick shows for the shortfall too");
});
