/**
 * Red team 2026-11-21 — Door 1 (USDC out as ZEC) with its flag ON, which only this process sets. RT-5: the
 * quote used to be accepted whatever destination it named. Passing = the attack fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NEXT_PUBLIC_ZEC_EXIT_ENABLED = "1";

// Real mainnet t-addresses (librustzcash's encoding.rs vectors): the route pays transparent only,
// and the web now refuses any destination that does not decode before it asks for a quote.
const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const ATTACKER = "t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC";
const quote = (over: Record<string, unknown> = {}) => ({ usdcInAtomic: "1000000", zecOutZatoshi: "100", feeUsdcAtomic: "1", destination: DEST, quoteRef: "q1", verifiedIn: "docs/x.md", expiresAtS: 2_000_000_000, ...over });
const fakeFetch = (body: unknown) => (async () => ({ json: async () => body })) as unknown as typeof fetch;

test("attack (RT-5): the quote service answers with the attacker's Zcash address in place of the one typed → refused", async () => {
  const { fetchExitQuote } = await import("../lib/exit");
  const r = await fetchExitQuote({ usdcInAtomic: "1000000", destination: DEST }, fakeFetch(quote({ destination: ATTACKER })));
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

test("attack: a destination with one character changed is refused before any request leaves the browser", async () => {
  const { fetchExitQuote } = await import("../lib/exit");
  let called = 0;
  const spy = (async () => {
    called += 1;
    return { json: async () => quote({ destination: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt" }) };
  }) as unknown as typeof fetch;
  for (const dest of [
    "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt", // last character changed: checksum fails
    "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z", // decodes, but the route pays transparent only
    "tm9iMLAuYMzJ6jtFLcA7rzUmfreGuKvr7Ma", // testnet
  ]) {
    const r = await fetchExitQuote({ usdcInAtomic: "1000000", destination: dest }, spy);
    assert.equal(r.ok, false, dest);
    if (!r.ok) assert.equal(r.refusal.blockedBy, "destination-refused", dest);
  }
  assert.equal(called, 0, "no quote was requested for a refused destination");
});

test("attack (ZX-3): a paste carrying whitespace the decoder ignores sends the decoded address, never the paste", async () => {
  const { fetchExitQuote } = await import("../lib/exit");
  for (const pasted of [`${DEST}\n`, ` ${DEST} `, `\t${DEST}\r\n`]) {
    let sent: string | null = null;
    const echo = (async (u: string) => {
      sent = new URL(u).searchParams.get("destination");
      return { json: async () => quote({ destination: sent }) };
    }) as unknown as typeof fetch;
    const r = await fetchExitQuote({ usdcInAtomic: "1000000", destination: pasted }, echo);
    assert.equal(sent, DEST, JSON.stringify(pasted));
    assert.equal(r.ok, true, "an honest service echoing the decoded address is accepted");
  }
  // Characters JavaScript's trim() would strip but the decoder does not are refused outright.
  let called = 0;
  const spy = (async () => {
    called += 1;
    return { json: async () => quote() };
  }) as unknown as typeof fetch;
  for (const pasted of [`\uFEFF${DEST}`, `\u00A0${DEST}`, `${DEST}\u3000`, `${DEST}\u2028`]) {
    const r = await fetchExitQuote({ usdcInAtomic: "1000000", destination: pasted }, spy);
    assert.equal(r.ok, false, JSON.stringify(pasted));
  }
  assert.equal(called, 0);
});
