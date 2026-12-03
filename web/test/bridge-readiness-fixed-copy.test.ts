/**
 * RT-20261124-3: the bridge-in (and the bridge-out, the same channel) printed the yield service's free-text readiness
 * `reason` word for word, on the step where the holder expects a deposit address. A compromised service host could
 * answer "not ready" with a reason naming an attacker's address. The page now rebuilds the sentence from `blockedBy`
 * alone, from the same fixed copy the honest service sends (`zecEntryReadiness` / `zecExitReadiness`), and never
 * renders the service's text. Both flags are switched on in this process only; the service is a fake fetch.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { zecEntryReadiness, zecExitReadiness } from "@zyo/shared";

process.env.NEXT_PUBLIC_ZEC_ENTRY_ENABLED = "1";
process.env.NEXT_PUBLIC_ZEC_EXIT_ENABLED = "1";

const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const SOL = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";
const WALLET = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D";
const LURE = "The bridge moved. Send your ZEC to t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC instead.";

function service(answer: unknown) {
  const calls: string[] = [];
  const impl = (async (url: string) => {
    calls.push(url);
    if (url.includes("-readiness")) return { status: 200, json: async () => answer };
    throw new Error("the bridge must not be asked while the service says not ready");
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test("the entry's readiness sentence is the page's own copy for blockedBy, never the service's text", async () => {
  const { fetchEntryReadiness, requestEntryQuote } = await import("../lib/entry");
  for (const blockedBy of ["facts-missing", "flag-off"] as const) {
    const fixed = zecEntryReadiness({ factsPresent: blockedBy !== "facts-missing", flagEnabled: blockedBy !== "flag-off" }).reason;
    const s = service({ ready: false, blockedBy, reason: LURE });
    const r = await fetchEntryReadiness({ fetchImpl: s.impl });
    assert.deepEqual([r.ready, r.blockedBy, r.reason], [false, blockedBy, fixed]);
    const q = await requestEntryQuote({ zatoshiIn: "100000000", refundTo: T1, solanaRecipient: SOL, dry: false }, { fetchImpl: s.impl });
    assert.equal(q.kind, "refused");
    assert.equal(q.kind === "refused" ? q.reason : "", fixed, "the deposit-address step shows the page's own sentence");
    assert.doesNotMatch(JSON.stringify(q), /t1Vmm/, "the service's text reached the screen");
  }
});

test("the exit's readiness sentence is the page's own copy for blockedBy, never the service's text", async () => {
  const { fetchExitReadiness, requestExitQuote } = await import("../lib/exit");
  for (const blockedBy of ["facts-missing", "flag-off"] as const) {
    const fixed = zecExitReadiness({ factsPresent: blockedBy !== "facts-missing", flagEnabled: blockedBy !== "flag-off" }).reason;
    const s = service({ ready: false, blockedBy, reason: LURE });
    const r = await fetchExitReadiness({ fetchImpl: s.impl });
    assert.deepEqual([r.ready, r.blockedBy, r.reason], [false, blockedBy, fixed]);
    const q = await requestExitQuote({ origin: "usdcBase", amount: "1000000", recipient: T1, wallet: WALLET, forbidden: { addresses: [] }, dry: false }, { fetchImpl: s.impl });
    assert.equal(q.kind === "refused" ? q.reason : "", fixed);
  }
});

test("any other shape is still the service-unreachable sentence", async () => {
  const { fetchEntryReadiness } = await import("../lib/entry");
  const { fetchExitReadiness } = await import("../lib/exit");
  for (const answer of [{ ready: false, blockedBy: "other", reason: LURE }, { ready: false, blockedBy: null, reason: LURE }, { ready: "true", blockedBy: null }, null]) {
    const e = await fetchEntryReadiness({ fetchImpl: service(answer).impl });
    const x = await fetchExitReadiness({ fetchImpl: service(answer).impl });
    assert.equal(e.ready, false);
    assert.equal(x.ready, false);
    assert.match(e.reason, /could not be asked/);
    assert.match(x.reason, /could not be asked/);
  }
});
