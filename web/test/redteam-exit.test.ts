/**
 * Red team 2026-11-21 — Door 1 with its flag ON, which only this process sets. Ported 2026-11-27 (Next up 20) from
 * the superseded yield-service proxy to the browser-to-1Click route; every attack is kept. RT-5: a quote used to be
 * accepted whatever destination it named. ZX-3: a paste with whitespace was sent as pasted. Passing = the attack
 * fails. The bridge is a fake fetch; no request leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NEXT_PUBLIC_ZEC_EXIT_ENABLED = "1";

const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const ATTACKER = "t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC";
const WALLET = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";
/** The service's signature format, as recorded 2026-11-23 (`docs/research/near-intents-quotes-2026-11-23.json`). */
const SIG = "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz";

type Tamper = (answer: { quote: Record<string, unknown>; quoteRequest: Record<string, unknown> }) => void;

/** A fake network: Oilskin's readiness says open; 1Click answers the request it was sent, honestly unless tampered. */
function bridge(tamper: Tamper = () => {}) {
  const seen: { url: string; body: Record<string, unknown> | null }[] = [];
  const fetchImpl = (async (url: string, init?: { body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    seen.push({ url, body });
    if (url.includes("/v1/exit-readiness")) return { status: 200, json: async () => ({ ready: true, blockedBy: null, reason: "" }) };
    if (url.endsWith("/v0/quote") && body) {
      const out = { quote: { amountIn: body.amount, amountOut: "99968000", minAmountOut: "98968320", timeEstimate: 135, refundFee: "1255", withdrawFee: "32000" } as Record<string, unknown>, quoteRequest: { ...body, depositMode: "SIMPLE" } as Record<string, unknown> };
      tamper(out);
      return { status: 201, json: async () => ({ ...out, correlationId: "c1", timestamp: new Date().toISOString(), signature: SIG }) };
    }
    throw new Error(`unexpected request ${url}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, seen, quotes: () => seen.filter((s) => s.url.endsWith("/v0/quote")) };
}

const input = (recipient = DEST) => ({ origin: "zecSolana" as const, amount: "100000000", recipient, wallet: WALLET, forbidden: { addresses: [] }, dry: true });

test("attack (RT-5): the bridge answers with the attacker's Zcash address in place of the one typed → refused", async () => {
  const { requestExitQuote } = await import("../lib/exit");
  const b = bridge((a) => (a.quoteRequest.recipient = ATTACKER));
  assert.equal((await requestExitQuote(input(), { fetchImpl: b.fetchImpl })).kind, "unreadable");
});

test("attack (RT-5): the quote is for a different amount, or refunds elsewhere → refused; the honest quote passes", async () => {
  const { requestExitQuote } = await import("../lib/exit");
  assert.equal((await requestExitQuote(input(), { fetchImpl: bridge((a) => (a.quote.amountIn = "1")).fetchImpl })).kind, "unreadable");
  assert.equal((await requestExitQuote(input(), { fetchImpl: bridge((a) => (a.quoteRequest.refundTo = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")).fetchImpl })).kind, "unreadable");
  assert.equal((await requestExitQuote(input(), { fetchImpl: bridge().fetchImpl })).kind, "quote");
});

test("attack: a quote missing what arrives is not a quote", async () => {
  const { requestExitQuote } = await import("../lib/exit");
  assert.equal((await requestExitQuote(input(), { fetchImpl: bridge((a) => delete a.quote.amountOut).fetchImpl })).kind, "unreadable");
});

test("attack: a destination with one character changed, a shielded one or a testnet one is refused before ANY request leaves the browser", async () => {
  const { requestExitQuote } = await import("../lib/exit");
  const b = bridge();
  for (const dest of [
    "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt", // last character changed: checksum fails
    "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z", // the route pays transparent only
    "tm9iMLAuYMzJ6jtFLcA7rzUmfreGuKvr7Ma", // testnet
  ]) {
    assert.equal((await requestExitQuote(input(dest), { fetchImpl: b.fetchImpl })).kind, "refused", dest);
  }
  assert.equal(b.seen.length, 0, "not even Oilskin's readiness was asked for a refused destination");
});

test("attack (ZX-3): a paste carrying whitespace the decoder ignores sends the decoded address, never the paste", async () => {
  const { requestExitQuote } = await import("../lib/exit");
  for (const pasted of [`${DEST}\n`, ` ${DEST} `, `\t${DEST}\r\n`]) {
    const b = bridge();
    const r = await requestExitQuote(input(pasted), { fetchImpl: b.fetchImpl });
    assert.equal(b.quotes()[0]!.body!.recipient, DEST, JSON.stringify(pasted));
    assert.equal(r.kind, "quote", "an honest bridge echoing the decoded address is accepted");
  }
  const b = bridge();
  for (const pasted of [`﻿${DEST}`, ` ${DEST}`, `${DEST}　`, `${DEST} `]) {
    assert.equal((await requestExitQuote(input(pasted), { fetchImpl: b.fetchImpl })).kind, "refused", JSON.stringify(pasted));
  }
  assert.equal(b.seen.length, 0);
});

test("the refund address is always the connected wallet: an account or a mint as the 'wallet' is refused before any request", async () => {
  const { requestExitQuote } = await import("../lib/exit");
  const b = bridge();
  const mint = "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS";
  assert.equal((await requestExitQuote({ ...input(), wallet: mint }, { fetchImpl: b.fetchImpl })).kind, "refused");
  assert.equal((await requestExitQuote({ ...input(), origin: "usdcBase", amount: "800000000", wallet: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }, { fetchImpl: b.fetchImpl })).kind, "refused", "the USDC token is not a wallet");
  assert.equal(b.seen.length, 0);
});
