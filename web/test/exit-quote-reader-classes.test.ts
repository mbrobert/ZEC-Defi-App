/**
 * RT-20261126-8's attack classes, against the reader that replaced the one it attacked (MASTER-PLAN Next up 20).
 * The red team's proof (`redteam/RT-20261126-8` @ c6b5c708) calls `fetchExitQuote`, which item 20 (b) deletes with
 * the `/v1/exit-quote` proxy and its presence-only `isQuote`, so it cannot run unchanged. Each class it named is
 * pinned here through `requestExitQuote` → `readExitQuote`: an expired quote, a zero / non-numeric / negative ZEC
 * payout, a fee larger than what was sent in, a non-numeric fee, and an amount echoed differently. Passing = refused.
 * The network is a fake fetch; nothing leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NEXT_PUBLIC_ZEC_EXIT_ENABLED = "1";

const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const WALLET = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D";
const SIG = "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz";
const DEPOSIT = "0x00000000000000000000000000000000000dead1";

function bridge(tamper: (a: { quote: Record<string, unknown>; quoteRequest: Record<string, unknown> }) => void, now: number) {
  return (async (url: string, init?: { body?: string }) => {
    if (url.includes("/v1/exit-readiness")) return { status: 200, json: async () => ({ ready: true, blockedBy: null, reason: "" }) };
    const body = JSON.parse(init!.body!) as Record<string, unknown>;
    const a = {
      quote: { amountIn: body.amount, amountOut: "99666174", minAmountOut: "98669512", timeEstimate: 152, refundFee: "2400", withdrawFee: "32000" } as Record<string, unknown>,
      quoteRequest: { ...body, depositMode: "SIMPLE" } as Record<string, unknown>,
    };
    if (body.dry === false) {
      a.quote.depositAddress = DEPOSIT;
      a.quote.deadline = new Date(now + 60 * 60 * 1000).toISOString();
    }
    tamper(a);
    return { status: 201, json: async () => ({ ...a, correlationId: "c", timestamp: new Date(now).toISOString(), signature: SIG }) };
  }) as unknown as typeof fetch;
}

const NOW = Date.parse("2026-11-27T12:00:00Z");
const ask = async (tamper: Parameters<typeof bridge>[0], dry = false) => {
  const { requestExitQuote } = await import("../lib/exit");
  return requestExitQuote(
    { origin: "usdcBase", amount: "1000000", recipient: DEST, wallet: WALLET, forbidden: { addresses: [] }, dry },
    // Next up 87(a): a USDC quote is shown only against a fresh Scope ZEC price. This fixture's numbers (1 USDC for
    // ~0.997 ZEC) imply a price near $1, so that is the price (and TWAP) it is checked against, with no heuristic band
    // (RT-20261129-6's checks; the reserve's real band is $400-$2,000): these classes test the reader.
    { fetchImpl: bridge(tamper, NOW), now: () => NOW, zecPrice: async () => ({ priceUsd: 1, unixTimestamp: Math.floor(NOW / 1000), twapUsd: 1, twapUnixTimestamp: Math.floor(NOW / 1000), heuristicLowUsd: 0, heuristicHighUsd: 0, maxTwapDivergenceBps: 1000, maxAgeTwapS: 240 }) }
  );
};

test("control: the honest quote reads; one echoing a different amount string is refused", async () => {
  assert.equal((await ask(() => {})).kind, "quote");
  assert.equal((await ask((a) => (a.quote.amountIn = "01000000"))).kind, "unreadable");
});

test("an expired quote, or one expiring within the deposit window, is refused", async () => {
  assert.equal((await ask((a) => (a.quote.deadline = "1970-01-01T00:00:01Z"))).kind, "unreadable");
  assert.equal((await ask((a) => (a.quote.deadline = new Date(NOW - 1000).toISOString()))).kind, "unreadable");
});

test("a zero, non-numeric or negative ZEC payout is refused", async () => {
  for (const v of ["0", "abc", "-5"]) {
    assert.equal((await ask((a) => ((a.quote.amountOut = v), (a.quote.minAmountOut = v)))).kind, "unreadable", v);
  }
});

test("a refund fee larger than what was sent in, or non-numeric, is refused", async () => {
  for (const v of ["1000001", "999999999", "1000000", "lots"]) assert.equal((await ask((a) => (a.quote.refundFee = v))).kind, "unreadable", v);
});
