/**
 * Red team 2026-11-21 — Door 1 (USDC out as ZEC) with its flag ON, which only this process sets. RT-5: the
 * quote used to be accepted whatever destination it named. Passing = the attack fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NEXT_PUBLIC_ZEC_EXIT_ENABLED = "1";

const DEST = "u1testdestinationownedbytheuser";
const quote = (over: Record<string, unknown> = {}) => ({ usdcInAtomic: "1000000", zecOutZatoshi: "100", feeUsdcAtomic: "1", destination: DEST, quoteRef: "q1", verifiedIn: "docs/x.md", expiresAtS: 2_000_000_000, ...over });
const fakeFetch = (body: unknown) => (async () => ({ json: async () => body })) as unknown as typeof fetch;

test("attack (RT-5): the quote service answers with the attacker's Zcash address in place of the one typed → refused", async () => {
  const { fetchExitQuote } = await import("../lib/exit");
  const r = await fetchExitQuote({ usdcInAtomic: "1000000", destination: DEST }, fakeFetch(quote({ destination: "u1attacker" })));
  assert.equal(r.ok, false);
});

test("attack (RT-5): the quote is for a different amount than asked → refused; the honest quote passes", async () => {
  const { fetchExitQuote } = await import("../lib/exit");
  assert.equal((await fetchExitQuote({ usdcInAtomic: "1000000", destination: DEST }, fakeFetch(quote({ usdcInAtomic: "1" })))).ok, false);
  assert.equal((await fetchExitQuote({ usdcInAtomic: "1000000", destination: DEST }, fakeFetch(quote()))).ok, true);
});

test("attack: a quote missing its fee reads as a zero fee → not a quote", async () => {
  const { fetchExitQuote } = await import("../lib/exit");
  const q = quote();
  delete (q as Record<string, unknown>).feeUsdcAtomic;
  assert.equal((await fetchExitQuote({ usdcInAtomic: "1000000", destination: DEST }, fakeFetch(q))).ok, false);
});
