/**
 * The in-app ZEC entry with its flag ON, which only this process sets (docs/MASTER-PLAN.md D16,
 * stage 1 item 3). The second lock (the facts file, answered by the yield service) and the bridge
 * are both played by a fake fetch. Passing = the attack fails.
 *
 * The bridge's honest answer is its own, recorded live on 2026-11-23
 * (docs/research/near-intents-quotes-2026-11-23.json).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ENTRY_SLIPPAGE_BPS, ONECLICK_ASSET } from "@zyo/shared";

process.env.NEXT_PUBLIC_ZEC_ENTRY_ENABLED = "1";

const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const T3 = "t3JZcvsuaXE6ygokL4XUiZSTrQBUoPYFnXJ";
const ATTACKER_T = "t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC";
const SOL = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";
const NOW = Date.parse("2026-11-23T20:22:00Z");
const RECORDED = JSON.parse(readFileSync(join(__dirname, "..", "..", "docs", "research", "near-intents-quotes-2026-11-23.json"), "utf8"));
const LIVE = RECORDED.results.find((r: { label: string }) => r.label === "in: 1 ZEC -> Solana ZEC");
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const INPUT = { zatoshiIn: "100000000", refundTo: T1, solanaRecipient: SOL };
const ISSUED = { depositAddress: T3, recipient: SOL, refundTo: T1, zatoshiIn: "100000000", minZecOut: "1000", requestDeadline: "2026-11-23T22:22:00.000Z" };
const READY = { ready: true, blockedBy: null, reason: "" };

type Call = { url: string; init?: RequestInit };
/** A fetch that answers the readiness question with `readiness` (HTTP `readinessStatus`) and the bridge with `bridge(body)`. */
function fakeFetch(readiness: unknown, bridge: (sent: Record<string, unknown> | null, url: string) => { status: number; body: unknown }, readinessStatus = 200) {
  const calls: Call[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.includes("/v1/entry-readiness")) return { status: readinessStatus, json: async () => readiness };
    const r = bridge(init?.body ? JSON.parse(String(init.body)) : null, url);
    return { status: r.status, json: async () => r.body };
  }) as unknown as typeof fetch;
  return { impl, calls };
}
/** The bridge's recorded answer, re-addressed to whatever was actually sent (as the live service echoes). */
const honest = (extra: Record<string, unknown> = {}) => (sent: Record<string, unknown> | null) => {
  const body = clone(LIVE.response);
  Object.assign(body.quoteRequest, sent);
  Object.assign(body.quote, extra);
  return { status: 201, body };
};
const deps = (f: { impl: typeof fetch }) => ({ fetchImpl: f.impl, now: () => NOW });

test("the facts lock: while the yield service does not say exactly ready, the bridge is never asked for a quote", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const answers: unknown[] = [
    { ready: false, blockedBy: "facts-missing", reason: "Not read yet." },
    { ready: false, blockedBy: "flag-off", reason: "Switched off." },
    { ready: "true", blockedBy: null },
    { ready: 1 },
    { ready: true },
    { ready: true, blockedBy: "facts-missing" },
    { error: "not found" },
    null,
    "ready",
    [],
  ];
  for (const a of answers) {
    const f = fakeFetch(a, () => assert.fail("the bridge was asked while the facts lock was shut"));
    const q = await requestEntryQuote({ ...INPUT, dry: false }, deps(f));
    assert.notEqual(q.kind, "quote", JSON.stringify(a));
    assert.ok(f.calls.length === 1 && f.calls[0].url.includes("/v1/entry-readiness"), JSON.stringify(a));
  }
  // A ready-looking body under anything but HTTP 200 (an error page, a proxy) is shut too.
  for (const code of [500, 404, 503, 302]) {
    const f = fakeFetch(READY, () => assert.fail(`the bridge was asked under readiness HTTP ${code}`), code);
    assert.equal((await requestEntryQuote({ ...INPUT, dry: true }, deps(f))).kind, "refused", `${code}`);
    assert.equal(f.calls.length, 1);
  }
  // The service being down is also shut.
  const down = (async (url: string) => {
    if (url.includes("/v1/entry-readiness")) throw new Error("ECONNREFUSED");
    assert.fail("the bridge was asked while Oilskin's service was down");
  }) as unknown as typeof fetch;
  assert.equal((await requestEntryQuote({ ...INPUT, dry: true }, { fetchImpl: down, now: () => NOW })).kind, "refused");
});

test("Oilskin's own service learns nothing: the readiness request carries no amount and no address", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const f = fakeFetch(READY, honest());
  const q = await requestEntryQuote({ ...INPUT, dry: true }, deps(f));
  assert.equal(q.kind, "quote");
  const [first, second] = f.calls;
  assert.match(first.url, /\/v1\/entry-readiness$/);
  assert.equal(first.init?.body, undefined, "a GET with no body");
  assert.equal(first.init?.method, undefined, "and no method other than GET");
  for (const secret of [T1, SOL, "100000000"]) assert.ok(!first.url.includes(secret));
  // And the bridge is asked directly, with exactly the request the live reads sent.
  assert.equal(second.url, "https://1click.chaindefuser.com/v0/quote");
  assert.equal(second.init?.redirect, "error", "the bridge's answer is not followed elsewhere");
  assert.ok(second.init?.signal, "and a hung bridge times out");
  const sent = JSON.parse(String(second.init?.body));
  const { deadline: _d, ...theirs } = LIVE.request;
  const { deadline, ...mine } = sent;
  assert.deepEqual(mine, theirs);
  assert.equal(deadline, "2026-11-23T22:22:00.000Z");
  assert.equal(f.calls.length, 2);
});

test("the honest recorded answer reads as a preview with the bridge's own numbers", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const q = await requestEntryQuote({ ...INPUT, dry: true }, deps(fakeFetch(READY, honest())));
  assert.ok(q.kind === "quote");
  assert.deepEqual([q.quote.zatoshiIn, q.quote.zecOut, q.quote.minZecOut, q.quote.withdrawFee, q.quote.depositAddress], ["100000000", "99998745", "98998757", "1255", null]);
});

test("attack: the answer names another recipient, another refund address or another amount → not used", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const swaps: [string, (b: any) => void][] = [
    ["recipient", (b) => (b.quoteRequest.recipient = "11111111111111111111111111111111")],
    ["refund address", (b) => (b.quoteRequest.refundTo = ATTACKER_T)],
    ["amount", (b) => ((b.quoteRequest.amount = "1"), (b.quote.amountIn = "1"))],
    ["asset", (b) => (b.quoteRequest.destinationAsset = "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near")],
  ];
  for (const [name, mutate] of swaps) {
    const f = fakeFetch(READY, (sent) => {
      const r = honest({ depositAddress: T3, deadline: "2026-11-23T22:22:00.000Z" })(sent);
      mutate(r.body);
      return r;
    });
    assert.equal((await requestEntryQuote({ ...INPUT, dry: false }, deps(f))).kind, "unreadable", name);
  }
});

test("attack: the deposit address is not a valid mainnet transparent Zcash address → never shown", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const AHEAD = "2026-11-23T22:22:00.000Z";
  const real = (depositAddress: unknown, extra: Record<string, unknown> = { deadline: AHEAD }) => requestEntryQuote({ ...INPUT, dry: false }, deps(fakeFetch(READY, honest({ depositAddress, ...extra }))));
  const ok = await real(T3);
  assert.ok(ok.kind === "quote" && ok.quote.depositAddress === T3 && ok.quote.depositDeadline === "2026-11-23T22:22:00.000Z");
  for (const bad of ["t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt", "tmEZhbWHTpdKMw5it8YDspUXSMGQyFwovpU", "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", SOL, `${T3} `, "", null, undefined, 7]) {
    assert.equal((await real(bad)).kind, "unreadable", String(bad));
  }
  assert.equal((await real(T3, { deadline: "2026-11-23T20:00:00.000Z" })).kind, "unreadable", "a deadline already past");
  assert.equal((await real(T3, {})).kind, "unreadable", "no deadline");
  assert.equal((await real(T3, { deadline: AHEAD, depositMemo: "1" })).kind, "unreadable", "a memo this page cannot handle");
});

test("attack: a preview is asked for and an address comes back anyway → not used", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const q = await requestEntryQuote({ ...INPUT, dry: true }, deps(fakeFetch(READY, honest({ depositAddress: ATTACKER_T }))));
  assert.equal(q.kind, "unreadable");
});

test("bad inputs are refused before the bridge is asked; the bridge's own refusal is shown in ZEC", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const never = () => assert.fail("the bridge was asked with inputs that do not check out");
  for (const input of [
    { ...INPUT, refundTo: "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z" },
    { ...INPUT, refundTo: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt" },
    { ...INPUT, solanaRecipient: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS" },
    { ...INPUT, solanaRecipient: "" },
    { ...INPUT, zatoshiIn: "0" },
    { ...INPUT, zatoshiIn: "1.5" },
  ]) {
    assert.equal((await requestEntryQuote({ ...input, dry: true }, deps(fakeFetch(READY, never)))).kind, "refused", JSON.stringify(input));
  }
  const low = RECORDED.results.find((r: { label: string }) => r.label === "in: 0.001 ZEC -> Solana ZEC");
  const q = await requestEntryQuote({ ...INPUT, zatoshiIn: "100000", dry: true }, deps(fakeFetch(READY, () => ({ status: low.httpStatus, body: low.response }))));
  assert.deepEqual(q, { kind: "refused", reason: "The bridge will not take less than 0.00132 ZEC." });
  // A bridge that is down, or answers with something that is not JSON, is not a quote.
  const down = (async (url: string) => {
    if (url.includes("/v1/entry-readiness")) return { status: 200, json: async () => READY };
    throw new Error("network");
  }) as unknown as typeof fetch;
  assert.equal((await requestEntryQuote({ ...INPUT, dry: true }, { fetchImpl: down, now: () => NOW })).kind, "unreadable");
  const html = fakeFetch(READY, () => ({ status: 502, body: null }));
  assert.equal((await requestEntryQuote({ ...INPUT, dry: true }, deps(html))).kind, "unreadable");
});

test("status: asked of the bridge directly, never of Oilskin's service; an answer about another transfer is flagged, not shown", async () => {
  const { fetchEntryStatus } = await import("../lib/entry");
  // Item 88 (2026-11-28): a record must carry the whole request this page sent and its stored quote, so the honest
  // answer here is the full one; `req` overrides a field of it.
  const fullRequest = { dry: false, swapType: "EXACT_INPUT", slippageTolerance: ENTRY_SLIPPAGE_BPS, originAsset: ONECLICK_ASSET.zecNative, depositType: "ORIGIN_CHAIN", destinationAsset: ONECLICK_ASSET.zecSolana, amount: "100000000", refundTo: T1, refundType: "ORIGIN_CHAIN", recipient: SOL, recipientType: "DESTINATION_CHAIN", deadline: ISSUED.requestDeadline };
  const answer = (depositAddress: string, req: Record<string, unknown> = {}) => ({
    status: 200,
    body: {
      correlationId: "c",
      status: "PROCESSING",
      updatedAt: "2026-11-23T20:40:00.000Z",
      quoteResponse: { quote: { depositAddress, amountIn: "100000000", minAmountOut: "1000" }, quoteRequest: { ...fullRequest, ...req } },
      swapDetails: {},
    },
  });
  // Even with the facts lock shut, a transfer already issued can be followed: the service is not asked.
  const f = fakeFetch({ ready: false, blockedBy: "facts-missing", reason: "x" }, () => answer(T3));
  const s = await fetchEntryStatus(ISSUED, deps(f));
  assert.ok(s.kind === "status" && s.status === "PROCESSING");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, `https://1click.chaindefuser.com/v0/status?depositAddress=${T3}`);
  assert.equal(f.calls[0].init?.redirect, "error");
  assert.equal((await fetchEntryStatus(ISSUED, deps(fakeFetch(READY, () => answer(ATTACKER_T))))).kind, "mismatch");
  assert.equal((await fetchEntryStatus(ISSUED, deps(fakeFetch(READY, () => answer(T3, { recipient: "11111111111111111111111111111111" }))))).kind, "mismatch");
  const miss = RECORDED.results.find((r: { label: string }) => r.label.startsWith("status:"));
  const nf = await fetchEntryStatus({ ...ISSUED, depositAddress: T1 }, deps(fakeFetch(READY, () => ({ status: miss.httpStatus, body: miss.response }))));
  assert.ok(nf.kind === "not-found" && /Do not send/.test(nf.reason));
  // A bridge that cannot be reached is reported without claiming anything about the transfer.
  const down = (async () => {
    throw new Error("network");
  }) as unknown as typeof fetch;
  const d = await fetchEntryStatus(ISSUED, { fetchImpl: down, now: () => NOW });
  assert.ok(d.kind === "unreadable" && !/Nothing has been sent/.test(d.reason));
});

test("attack: a real quote with a deadline too close, or with no time zone, is not shown", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  for (const deadline of [new Date(NOW + 60_000).toISOString(), "2026-11-23T22:22:00", new Date(NOW + 29 * 60_000).toISOString()]) {
    const q = await requestEntryQuote({ ...INPUT, dry: false }, deps(fakeFetch(READY, honest({ depositAddress: T3, deadline }))));
    assert.equal(q.kind, "unreadable", deadline);
  }
});

test("attack: a real quote that pays less than the preview, or nothing, is caught", async () => {
  const { requestEntryQuote } = await import("../lib/entry");
  const { entryQuoteWorseThan } = await import("@zyo/shared");
  const preview = await requestEntryQuote({ ...INPUT, dry: true }, deps(fakeFetch(READY, honest())));
  assert.ok(preview.kind === "quote");
  // Half the amount, with the floor dropped to match: readable, but worse, so the page holds the address back.
  const half = await requestEntryQuote({ ...INPUT, dry: false }, deps(fakeFetch(READY, honest({ depositAddress: T3, deadline: "2026-11-23T22:22:00.000Z", amountOut: "50000000", minAmountOut: "49500000" }))));
  assert.ok(half.kind === "quote" && entryQuoteWorseThan(half.quote, preview.quote));
  // Nothing arriving, or no floor at all, is not a quote.
  for (const over of [{ amountOut: "0", minAmountOut: "0" }, { minAmountOut: "0" }, { amountOut: "1", minAmountOut: "0" }]) {
    const q = await requestEntryQuote({ ...INPUT, dry: false }, deps(fakeFetch(READY, honest({ depositAddress: T3, deadline: "2026-11-23T22:22:00.000Z", ...over }))));
    assert.equal(q.kind, "unreadable", JSON.stringify(over));
  }
});

test("the component holds a worse real quote's address back, and withdraws the send prompt when it should", () => {
  // Pinned by reading the source: these are the conditions under which the page tells someone to send real ZEC.
  const src = readFileSync(join(__dirname, "..", "components", "ZecBridgeIn.tsx"), "utf8");
  assert.match(src, /const revealed = issued !== null && \(!worse \|\| acknowledgedReal\);/);
  // RT-20261128-62 (2026-11-29): the prompt's conditions live in `entryPromptRefusal` (lib/entry.ts), proved by
  // redteam-entry-prompt.test.ts; the component asks it, with the latched stop, and nothing else.
  assert.match(src, /entryPromptRefusal\(\{ quote: issued, status, stopped, nowMs: now \}\)/);
  assert.match(src, /const sendPrompt = revealed && promptRefusal === null;/);
  // the latch is wired: set from every status read, cleared only when the quote is discarded (fresh-eyes review of item 101)
  assert.match(src, /const stop = entryStopReason\(s\);\s*if \(stop\) setStopped\(stop\);/);
  const discardBody = src.slice(src.indexOf("const discard = () => {"), src.indexOf("};", src.indexOf("const discard = () => {")));
  assert.match(discardBody, /setStopped\(null\);/);
  // and the bridge-out's Send latch asks the one shared test, which knows the Base transfer's marker (RT-20261128-61)
  const exitSrc = readFileSync(join(__dirname, "..", "components", "ZecExitStep.tsx"), "utf8");
  assert.match(exitSrc, /if \(exitSendMayHaveGone\(e\)\) \{/);
  assert.match(src, /\{revealed && \(/, "the address is inside the revealed block");
  assert.ok(src.indexOf('data-testid="zec-in-deposit-address"') > src.indexOf("{revealed && ("));
  assert.match(src, /<Figures q=\{issued\} testId="zec-in-real-figures" \/>/, "the binding quote's own numbers are always shown");
  assert.match(src, /if \(!depositAddress\) discard\(\);/, "a wallet switch cannot throw an issued quote away");
});
