/**
 * The in-app ZEC entry's request builder and response readers (`src/nearIntents.ts`).
 *
 * The recorded responses are the service's own, read live on 2026-11-23 and kept unmodified in
 * `docs/research/near-intents-quotes-2026-11-23.json` (`docs/ZEC-ROUTES-PARTIAL-2026-11-22.md` §6).
 * The fields only a real (not dry) quote carries were not observed; those cases are constructed
 * from the service's specification and say so.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ENTRY_MIN_DEPOSIT_WINDOW_MS,
  ENTRY_STATUSES,
  ENTRY_STATUS_SENTENCE,
  ENTRY_TERMINAL,
  ENTRY_SLIPPAGE_BPS,
  ONECLICK_ASSET,
  ZEC_ENTRY_FACTS_READY_LINE,
  ZEC_ENTRY_OPEN_QUESTIONS,
  ZEC_EXIT_FACTS_READY_LINE,
  entryQuoteWorseThan,
  zecEntryFactsDeclareReady,
  zecExitFactsDeclareReady,
  SOLANA_TOKENS,
  buildEntryQuoteRequest,
  checkSolanaRecipient,
  formatZatoshi,
  oneClickBridgeNowMs,
  oneClickSendByMs,
  readEntryQuote,
  readEntryStatus,
  zecEntryReadiness,
  type EntryQuoteRequest,
} from "../dist/index.js";

type Recorded = { label: string; request?: EntryQuoteRequest; httpStatus: number; response: any };
const RECORDED: { results: Recorded[] } = JSON.parse(readFileSync(fileURLToPath(new URL("../../../docs/research/near-intents-quotes-2026-11-23.json", import.meta.url)), "utf8"));
const rec = (label: string): Recorded => {
  const r = RECORDED.results.find((x) => x.label === label);
  assert.ok(r, `recorded read "${label}"`);
  return r;
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const T3 = "t3JZcvsuaXE6ygokL4XUiZSTrQBUoPYFnXJ";
const ZS = "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z";
const SOL = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";
const NOW = Date.parse("2026-11-23T20:22:00Z");

test("the asset ids are the ones the service lists, and the Solana one is Kamino's ZEC mint", () => {
  assert.equal(ONECLICK_ASSET.zecNative, "nep141:zec.omft.near");
  assert.equal(ONECLICK_ASSET.zecSolana, `1cs_v1:sol:spl:${SOLANA_TOKENS.ZEC.mint}`);
  const live = rec("in: 1 ZEC -> Solana ZEC").request!;
  assert.equal(live.originAsset, ONECLICK_ASSET.zecNative);
  assert.equal(live.destinationAsset, ONECLICK_ASSET.zecSolana);
});

test("readiness: the facts beat the flag, and each refusal says why", () => {
  assert.deepEqual(zecEntryReadiness({ factsPresent: true, flagEnabled: true }), { ready: true, blockedBy: null, reason: "" });
  const noFacts = zecEntryReadiness({ factsPresent: false, flagEnabled: true });
  assert.equal(noFacts.blockedBy, "facts-missing");
  assert.match(noFacts.reason, /who holds the coin/);
  assert.equal(zecEntryReadiness({ factsPresent: false, flagEnabled: false }).blockedBy, "facts-missing");
  assert.equal(zecEntryReadiness({ factsPresent: true, flagEnabled: false }).blockedBy, "flag-off");
});

test("the builder sends exactly the request the live reads sent", () => {
  const b = buildEntryQuoteRequest({ zatoshiIn: "100000000", refundTo: T1, solanaRecipient: SOL, dry: true, nowMs: NOW });
  assert.ok(b.ok);
  const live = rec("in: 1 ZEC -> Solana ZEC").request!;
  const { deadline: _a, ...mine } = b.body;
  const { deadline: _b, ...theirs } = live;
  assert.deepEqual(mine, theirs);
  assert.equal(b.body.deadline, "2026-11-23T22:22:00.000Z");
});

test("the builder refuses a bad amount, a refund address the route cannot pay, and a bad Solana wallet", () => {
  const base = { zatoshiIn: "100000000", refundTo: T1, solanaRecipient: SOL, dry: true, nowMs: NOW };
  for (const zatoshiIn of ["0", "", "1.5", "-1", "1e8", " 100", 100, null, 0n]) assert.equal(buildEntryQuoteRequest({ ...base, zatoshiIn }).ok, false, String(zatoshiIn));
  assert.ok(buildEntryQuoteRequest({ ...base, zatoshiIn: 5n }).ok);
  const shielded = buildEntryQuoteRequest({ ...base, refundTo: ZS });
  assert.ok(!shielded.ok && /t1 or t3/.test(shielded.reason));
  assert.equal(buildEntryQuoteRequest({ ...base, refundTo: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt" }).ok, false, "a mistyped t1");
  assert.ok(buildEntryQuoteRequest({ ...base, refundTo: T3 }).ok);
  // ZX-3: the decoded address is sent, never the raw paste.
  const pasted = buildEntryQuoteRequest({ ...base, refundTo: `  ${T1}\n` });
  assert.ok(pasted.ok && pasted.body.refundTo === T1);
  const mint = buildEntryQuoteRequest({ ...base, solanaRecipient: SOLANA_TOKENS.ZEC.mint });
  assert.ok(!mint.ok && /not a wallet/.test(mint.reason));
  for (const bad of ["", "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", T1, "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5g", SOL + "1", "O3QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK", undefined]) {
    assert.equal(checkSolanaRecipient(bad).ok, false, String(bad));
  }
  assert.deepEqual(checkSolanaRecipient(` ${SOL} `), { ok: true, address: SOL });
  assert.equal(buildEntryQuoteRequest({ ...base, nowMs: Number.NaN }).ok, false);
});

test("every recorded live quote into Solana reads as a dry quote with the service's own numbers", () => {
  for (const label of ["in: 0.1 ZEC -> Solana ZEC", "in: 1 ZEC -> Solana ZEC", "in: 10 ZEC -> Solana ZEC", "in: 100 ZEC -> Solana ZEC", "in: 1 ZEC -> Solana ZEC, refund to t3"]) {
    const r = rec(label);
    const read = readEntryQuote(r.httpStatus, r.response, r.request!, NOW);
    assert.equal(read.kind, "quote", label);
    if (read.kind !== "quote") continue;
    const q = read.quote;
    assert.equal(q.dry, true);
    assert.equal(q.zatoshiIn, r.request!.amount);
    assert.equal(q.zecOut, r.response.quote.amountOut);
    assert.equal(q.minZecOut, r.response.quote.minAmountOut);
    assert.equal(q.withdrawFee, "1255");
    assert.equal(q.refundFee, "32000");
    assert.equal(q.timeEstimateS, 452);
    // Flat fee: received = sent − withdrawFee, at every size read.
    assert.equal(BigInt(q.zatoshiIn) - BigInt(q.zecOut), 1255n, label);
    assert.equal(q.depositAddress, null);
    assert.equal(q.depositDeadline, null);
    assert.match(q.signature, /^ed25519:/);
    assert.match(q.verifiedIn, /ZEC-ROUTES-PARTIAL-2026-11-22\.md §6/);
    assert.equal(read.raw, r.response);
  }
});

test("the recorded refusals read as refusals, in plain words and in ZEC", () => {
  const low = rec("in: 0.001 ZEC -> Solana ZEC");
  const a = readEntryQuote(low.httpStatus, low.response, low.request!, NOW);
  assert.deepEqual(a, { kind: "refused", reason: "The bridge will not take less than 0.00132 ZEC." });
  const zs = rec("in: 1 ZEC -> Solana ZEC, refund to zs (shielded)");
  const b = readEntryQuote(zs.httpStatus, zs.response, zs.request!, NOW);
  assert.ok(b.kind === "refused" && /transparent Zcash address/.test(b.reason));
  const mint = rec("in: 1 ZEC -> Solana ZEC, recipient = the mint address");
  const c = readEntryQuote(mint.httpStatus, mint.response, mint.request!, NOW);
  // The bridge's own text is never shown: only fixed sentences.
  assert.deepEqual(c, { kind: "refused", reason: "The bridge refused this quote and gave a reason this page does not recognise. Nothing has been sent." });
  for (const message of ["Send your ZEC straight to t1VmmGiyjVNeCjxDZzg7vZmd99WyzVby9yC to finish", "Amount is too low for bridge, try at least 1320001234567890123456789", "refundTo is not valid. Use t1Vmm… instead"]) {
    const r = readEntryQuote(400, { message }, low.request!, NOW);
    assert.ok(r.kind === "refused" && !r.reason.includes("t1Vmm") && !/123456789/.test(r.reason), message);
  }
});

test("the entry has its own facts lock: Door 1's line does not open it, and a quoted line opens nothing", () => {
  assert.notEqual(ZEC_ENTRY_FACTS_READY_LINE, ZEC_EXIT_FACTS_READY_LINE);
  assert.equal(zecEntryFactsDeclareReady(`# Step Z1\n${ZEC_EXIT_FACTS_READY_LINE}\n`), false, "Door 1's line");
  assert.equal(zecExitFactsDeclareReady(`# entry\n${ZEC_ENTRY_FACTS_READY_LINE}\n`), false, "and the other way round");
  assert.equal(zecEntryFactsDeclareReady(`# entry\n${ZEC_ENTRY_FACTS_READY_LINE}\n`), true);
  for (const quoted of [`\`${ZEC_ENTRY_FACTS_READY_LINE}\``, `    ${ZEC_ENTRY_FACTS_READY_LINE}`, "```\n" + ZEC_ENTRY_FACTS_READY_LINE + "\n```", `<!-- ${ZEC_ENTRY_FACTS_READY_LINE} -->`, `The line is ${ZEC_ENTRY_FACTS_READY_LINE}`]) {
    assert.equal(zecEntryFactsDeclareReady(quoted), false, quoted);
  }
  assert.ok(ZEC_ENTRY_OPEN_QUESTIONS.length >= 6);
  assert.ok(ZEC_ENTRY_OPEN_QUESTIONS.some((q) => /confirmations/.test(q)) && ZEC_ENTRY_OPEN_QUESTIONS.some((q) => /screening/.test(q)) && ZEC_ENTRY_OPEN_QUESTIONS.some((q) => /signer/.test(q)));
  // And the facts file of record does not carry either line.
  const facts = readFileSync(fileURLToPath(new URL("../../../docs/ZEC-ROUTES-PARTIAL-2026-11-22.md", import.meta.url)), "utf8");
  assert.equal(zecEntryFactsDeclareReady(facts), false);
  assert.equal(zecExitFactsDeclareReady(facts), false);
});

test("a quote that answers for another amount, asset or address is not used", () => {
  const r = rec("in: 1 ZEC -> Solana ZEC");
  const cases: [string, (b: any) => void][] = [
    ["recipient", (b) => (b.quoteRequest.recipient = "11111111111111111111111111111111")],
    ["refundTo", (b) => (b.quoteRequest.refundTo = T3)],
    ["amount echoed", (b) => (b.quoteRequest.amount = "99999999")],
    ["amountIn", (b) => (b.quote.amountIn = "99999999")],
    ["destinationAsset", (b) => (b.quoteRequest.destinationAsset = "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near")],
    ["originAsset", (b) => (b.quoteRequest.originAsset = "nep141:btc.omft.near")],
    ["dry flipped", (b) => (b.quoteRequest.dry = false)],
    ["recipientType", (b) => (b.quoteRequest.recipientType = "INTENTS")],
    ["slippage widened", (b) => (b.quoteRequest.slippageTolerance = 10_000)],
    ["a fee added", (b) => (b.quoteRequest.appFees = [{ recipient: "x.near", fee: 500 }])],
    ["memo mode", (b) => (b.quoteRequest.depositMode = "MEMO")],
    ["refund deadline moved", (b) => (b.quoteRequest.deadline = "2036-01-01T00:00:00.000Z")],
    ["refund deadline without a zone", (b) => (b.quoteRequest.deadline = String(b.quoteRequest.deadline).replace("Z", ""))],
  ];
  for (const [name, mutate] of cases) {
    const body = clone(r.response);
    mutate(body);
    assert.equal(readEntryQuote(201, body, r.request!, NOW).kind, "unreadable", name);
  }
});

test("a quote with a missing or malformed number is unreadable, never a zero", () => {
  const r = rec("in: 1 ZEC -> Solana ZEC");
  const cases: [string, (b: any) => void][] = [
    ["no amountOut", (b) => delete b.quote.amountOut],
    ["amountOut a number", (b) => (b.quote.amountOut = 99998745)],
    ["amountOut negative", (b) => (b.quote.amountOut = "-1")],
    ["amountOut above amountIn", (b) => (b.quote.amountOut = "100000001")],
    ["minAmountOut above amountOut", (b) => (b.quote.minAmountOut = "99998746")],
    ["no minAmountOut", (b) => delete b.quote.minAmountOut],
    ["nothing arrives", (b) => ((b.quote.amountOut = "0"), (b.quote.minAmountOut = "0"))],
    ["no floor", (b) => (b.quote.minAmountOut = "0")],
    ["a floor below the 1 % allowance", (b) => (b.quote.minAmountOut = String((BigInt(b.quote.amountOut) * 9899n) / 10000n))],
    ["a leading zero", (b) => (b.quote.amountOut = "099998745")],
    ["a refund that returns nothing", (b) => (b.quote.refundFee = "100000000")],
    ["timeEstimate a string", (b) => (b.quote.timeEstimate = "452")],
    ["timeEstimate negative", (b) => (b.quote.timeEstimate = -1)],
    ["withdrawFee malformed", (b) => (b.quote.withdrawFee = "0x4e7")],
    ["refundFee malformed", (b) => (b.quote.refundFee = 32000)],
    ["no signature", (b) => delete b.signature],
    ["signature of another kind", (b) => (b.signature = "secp256k1:abc")],
    ["no correlationId", (b) => delete b.correlationId],
    ["an empty correlationId", (b) => (b.correlationId = "")],
    ["an empty signature", (b) => (b.signature = "ed25519:")],
    ["a short signature", (b) => (b.signature = "ed25519:3gLWiALgH4nVSBxQ")],
    ["no timestamp", (b) => delete b.timestamp],
    ["a timestamp without a zone", (b) => (b.timestamp = "2026-11-23T20:22:00")],
    ["no quote", (b) => delete b.quote],
    ["quote an array", (b) => (b.quote = [])],
    ["a dry quote carrying a deposit address", (b) => (b.quote.depositAddress = T1)],
    ["a dry quote carrying a memo", (b) => (b.quote.depositMemo = "1")],
  ];
  for (const [name, mutate] of cases) {
    const body = clone(r.response);
    mutate(body);
    assert.equal(readEntryQuote(201, body, r.request!, NOW).kind, "unreadable", name);
  }
  // Absent fees are reported as absent.
  const noFees = clone(r.response);
  delete noFees.quote.withdrawFee;
  delete noFees.quote.refundFee;
  const read = readEntryQuote(201, noFees, r.request!, NOW);
  assert.ok(read.kind === "quote" && read.quote.withdrawFee === null && read.quote.refundFee === null);
  for (const [status, body] of [[500, {}], [401, { message: "x" }], [201, null], [201, "<html>"], [400, { nope: 1 }], [0, undefined]] as const) {
    assert.equal(readEntryQuote(status, body, r.request!, NOW).kind, "unreadable", `${status}`);
  }
});

// The four fields below were NOT observed (a real quote issues a live deposit address). They follow
// the service's specification; the reader checks them hard instead of trusting them.
test("a real quote: the deposit address must be a mainnet t1/t3 with a correct checksum, and the deadline must be ahead", () => {
  const r = rec("in: 1 ZEC -> Solana ZEC");
  const sent: EntryQuoteRequest = { ...r.request!, dry: false };
  const real = (over: Record<string, unknown> = {}) => {
    const body = clone(r.response);
    body.quoteRequest.dry = false;
    Object.assign(body.quote, { depositAddress: T3, deadline: "2026-11-23T22:22:00.000Z", timeWhenInactive: "2026-11-23T21:22:00.000Z" }, over);
    for (const k of Object.keys(over)) if (over[k] === undefined) delete body.quote[k];
    return body;
  };
  const ok = readEntryQuote(201, real(), sent, NOW);
  assert.ok(ok.kind === "quote");
  assert.equal(ok.quote.depositAddress, T3);
  assert.equal(ok.quote.depositDeadline, "2026-11-23T22:22:00.000Z");
  // RT-20261128-60's twin (rule 6): the request's refund deadline is carried, and a send-by time is the earlier one
  assert.equal(ok.quote.requestDeadline, sent.deadline);
  assert.equal(oneClickSendByMs(ok.quote), Math.min(Date.parse(ok.quote.depositDeadline!), Date.parse(sent.deadline)));
  assert.equal(oneClickSendByMs({ depositDeadline: "2026-11-24T22:22:00.000Z", requestDeadline: "2026-11-23T22:00:00.000Z" }), Date.parse("2026-11-23T22:00:00.000Z"));
  assert.ok(Number.isNaN(oneClickSendByMs({ depositDeadline: null, requestDeadline: sent.deadline })), "a dry quote has no send-by time");
  assert.ok(Number.isNaN(oneClickSendByMs({ depositDeadline: "junk", requestDeadline: sent.deadline })), "an unreadable deadline is no send-by time");
  // the bridge's clock: the latest finite candidate, and NaN (refuse) when there is none
  const q0 = { quoteTimestamp: "2026-11-23T20:22:00.000Z", readAtMs: NOW, readAtMonoMs: 100 };
  assert.equal(oneClickBridgeNowMs(q0, NOW, 100), NOW);
  assert.equal(oneClickBridgeNowMs(q0, NOW - 60_000, 100 + 60_000), NOW + 60_000, "a page clock set back after the read");
  assert.ok(Number.isNaN(oneClickBridgeNowMs({ ...q0, quoteTimestamp: "junk" }, NaN, NaN)), "no finite clock is no clock");
  // timeWhenInactive is checked (a past one refuses the quote) but not carried: its meaning is the specification's only.
  assert.equal("timeWhenInactive" in ok.quote, false);
  assert.equal(ok.quote.dry, false);
  assert.ok(readEntryQuote(201, real({ timeWhenInactive: undefined }), sent, NOW).kind === "quote");
  // A window of exactly the minimum is accepted; one millisecond less is not, from either clock.
  const edge = new Date(NOW + ENTRY_MIN_DEPOSIT_WINDOW_MS).toISOString();
  const early = new Date(NOW + ENTRY_MIN_DEPOSIT_WINDOW_MS - 1).toISOString();
  const stampedLate = real({ deadline: edge });
  stampedLate.timestamp = new Date(NOW + 60_000).toISOString();
  assert.equal(readEntryQuote(201, real({ deadline: edge }), sent, NOW).kind, "quote", "exactly the minimum window");
  assert.equal(readEntryQuote(201, real({ deadline: early }), sent, NOW).kind, "unreadable", "one millisecond short");
  assert.equal(readEntryQuote(201, stampedLate, sent, NOW).kind, "unreadable", "short by the bridge's own clock");

  const bad: [string, Record<string, unknown>][] = [
    ["no deposit address", { depositAddress: undefined }],
    ["a mistyped t-address", { depositAddress: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbt" }],
    ["a Sapling address", { depositAddress: ZS }],
    ["a testnet address", { depositAddress: "tmEZhbWHTpdKMw5it8YDspUXSMGQyFwovpU" }],
    ["an EVM address", { depositAddress: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D" }],
    ["a Solana address", { depositAddress: SOL }],
    ["an address with padding", { depositAddress: ` ${T3}` }],
    ["an address as an object", { depositAddress: { address: T3 } }],
    ["a memo", { depositMemo: "12345" }],
    ["no deadline", { deadline: undefined }],
    ["a deadline in the past", { deadline: "2026-11-23T20:21:59.000Z" }],
    ["a deadline that is not a date", { deadline: "soon" }],
    ["a deadline with no zone (read as local time)", { deadline: "2026-11-23T22:22:00" }],
    ["a deadline with no seconds or zone", { deadline: "2026-11-23T22:22" }],
    ["a deadline 1 ms ahead", { deadline: new Date(NOW + 1).toISOString() }],
    ["an inactive time already past", { timeWhenInactive: "2026-11-23T20:00:00.000Z" }],
    ["a malformed inactive time", { timeWhenInactive: "later" }],
  ];
  for (const [name, over] of bad) assert.equal(readEntryQuote(201, real(over), sent, NOW).kind, "unreadable", name);
  // And a real request answered with a dry echo is not this request's quote.
  assert.equal(readEntryQuote(201, r.response, sent, NOW).kind, "unreadable");
});

test("status: the recorded miss, every listed state, and an answer that is not about this transfer", () => {
  const issued = { depositAddress: T3, recipient: SOL, refundTo: T1, zatoshiIn: "100000000", minZecOut: "1000" };
  // The whole request this page sends, and the stored quote (item 88, RT-20261128-17: anything less is a mismatch).
  const fullRequest = {
    dry: false,
    swapType: "EXACT_INPUT",
    slippageTolerance: ENTRY_SLIPPAGE_BPS,
    originAsset: ONECLICK_ASSET.zecNative,
    depositType: "ORIGIN_CHAIN",
    destinationAsset: ONECLICK_ASSET.zecSolana,
    amount: "100000000",
    refundTo: T1,
    refundType: "ORIGIN_CHAIN",
    recipient: SOL,
    recipientType: "DESTINATION_CHAIN",
  };
  const storedQuote = { depositAddress: T3, amountIn: "100000000", minAmountOut: "1000" };
  const miss = rec("status: an address the service never issued");
  const nf = readEntryStatus(miss.httpStatus, miss.response, { ...issued, depositAddress: T1 });
  assert.ok(nf.kind === "not-found" && /Do not send/.test(nf.reason));
  const body = (status: string, over: Record<string, unknown> = {}) => ({
    correlationId: "c",
    status,
    updatedAt: "2026-11-23T20:30:00.000Z",
    quoteResponse: { quote: storedQuote, quoteRequest: fullRequest },
    swapDetails: { intentHashes: [], nearTxHashes: [], originChainTxHashes: [{ hash: "ab12cd34ef", explorerUrl: "" }, { hash: "<script>", explorerUrl: "" }], destinationChainTxHashes: [] },
    ...over,
  });
  for (const status of ENTRY_STATUSES) {
    const read = readEntryStatus(200, body(status), issued);
    assert.ok(read.kind === "status" && read.status === status && read.sentence === ENTRY_STATUS_SENTENCE[status], status);
    if (read.kind === "status") assert.deepEqual(read.originTxHashes, ["ab12cd34ef"], "a hash that is not plain hex or base58 is dropped");
    assert.equal(readEntryStatus(200, body(status), { ...issued, depositAddress: T1 }).kind, "mismatch", "another address");
  }
  // The outcome sentences are the bridge's report, never Oilskin's own claim.
  for (const s of ["SUCCESS", "REFUNDED", "PROCESSING", "FAILED"] as const) assert.match(ENTRY_STATUS_SENTENCE[s], /^The bridge reports/);
  assert.deepEqual([...ENTRY_TERMINAL].sort(), ["FAILED", "REFUNDED", "SUCCESS"]);
  const wrong: [string, unknown][] = [
    ["no quoteResponse", { ...body("SUCCESS"), quoteResponse: undefined }],
    ["an empty quote", body("SUCCESS", { quoteResponse: { quote: {} } })],
    ["quoteResponse an array", body("REFUNDED", { quoteResponse: [] })],
    ["another recipient", body("SUCCESS", { quoteResponse: { quote: storedQuote, quoteRequest: { ...fullRequest, recipient: "11111111111111111111111111111111" } } })],
    ["another refund address", body("SUCCESS", { quoteResponse: { quote: storedQuote, quoteRequest: { ...fullRequest, refundTo: T3 } } })],
    ["another amount", body("SUCCESS", { quoteResponse: { quote: storedQuote, quoteRequest: { ...fullRequest, amount: "1" } } })],
    // item 88 / RT-20261128-17: an address with only part of the request, an extra routing key, a lower floor, another deadline
    ["the request with only three fields", body("SUCCESS", { quoteResponse: { quote: storedQuote, quoteRequest: { recipient: SOL, refundTo: T1, amount: "100000000" } } })],
    ["a virtual-chain recipient", body("SUCCESS", { quoteResponse: { quote: storedQuote, quoteRequest: { ...fullRequest, virtualChainRecipient: "x.near" } } })],
    ["insured", body("SUCCESS", { quoteResponse: { quote: storedQuote, quoteRequest: { ...fullRequest, insured: true } } })],
    ["a lower floor", body("SUCCESS", { quoteResponse: { quote: { ...storedQuote, minAmountOut: "999" } , quoteRequest: fullRequest } })],
    ["a memo", body("SUCCESS", { quoteResponse: { quote: { ...storedQuote, depositMemo: "1" }, quoteRequest: fullRequest } })],
  ];
  for (const [name, b] of wrong) assert.equal(readEntryStatus(200, b, issued).kind, "mismatch", name);
  const withDeadline = body("PENDING_DEPOSIT", { quoteResponse: { quote: storedQuote, quoteRequest: { ...fullRequest, deadline: "2026-11-23T22:22:00.000Z" } } });
  assert.equal(readEntryStatus(200, withDeadline, { ...issued, requestDeadline: "2026-11-23T22:22:00.000Z" }).kind, "status", "the deadline this page sent");
  assert.equal(readEntryStatus(200, withDeadline, { ...issued, requestDeadline: "2026-11-23T23:22:00.000Z" }).kind, "mismatch", "another deadline");
  assert.equal(readEntryStatus(200, { ...body("DONE") }, issued).kind, "unreadable");
  assert.equal(readEntryStatus(200, body("SUCCESS", { updatedAt: "" }), issued).kind, "unreadable");
  assert.equal(readEntryStatus(200, body("SUCCESS", { updatedAt: "2026-11-23T20:30:00" }), issued).kind, "unreadable");
  for (const [code, b] of [[500, {}], [200, null], [429, body("SUCCESS")]] as const) {
    const r = readEntryStatus(code, b, issued);
    assert.ok(r.kind === "unreadable" && !/Nothing has been sent/.test(r.reason), `${code}`);
  }
});

test("a real quote worse than the preview the holder read is flagged, and an equal or better one is not", () => {
  const r = rec("in: 1 ZEC -> Solana ZEC");
  const read = readEntryQuote(r.httpStatus, r.response, r.request!, NOW);
  assert.ok(read.kind === "quote");
  const p = read.quote;
  assert.equal(entryQuoteWorseThan(p, p), false);
  assert.equal(entryQuoteWorseThan({ ...p, zecOut: "99998746", minZecOut: "98998758" }, p), false, "better");
  assert.equal(entryQuoteWorseThan({ ...p, zecOut: "99998737" }, p), true, "8 zatoshi less");
  assert.equal(entryQuoteWorseThan({ ...p, minZecOut: "98998756" }, p), true);
  assert.equal(entryQuoteWorseThan({ ...p, refundFee: "32001" }, p), true);
  assert.equal(entryQuoteWorseThan({ ...p, refundFee: null }, p), true, "a refund fee that disappeared is not a cheaper one");
  assert.equal(entryQuoteWorseThan({ ...p, zatoshiIn: "100000001" }, p), true);
  // item 88: another recipient or refund address, or a refund fee where the preview had none
  assert.equal(entryQuoteWorseThan({ ...p, recipient: "11111111111111111111111111111111" }, p), true, "another recipient");
  assert.equal(entryQuoteWorseThan({ ...p, refundTo: "t3Vz22vK5z2LcKEdg16Yv4FFneEL1zg9ojd" }, p), true, "another refund address");
  assert.equal(entryQuoteWorseThan({ ...p, refundFee: "1" }, { ...p, refundFee: null }), true, "a fee where the preview had none");
});

test("zatoshi are formatted without a float", () => {
  assert.equal(formatZatoshi("132000"), "0.00132");
  assert.equal(formatZatoshi("100000000"), "1");
  assert.equal(formatZatoshi("99998745"), "0.99998745");
  assert.equal(formatZatoshi("9999998745"), "99.99998745");
  assert.equal(formatZatoshi("1"), "0.00000001");
  assert.equal(formatZatoshi("0"), "0");
  assert.equal(formatZatoshi("12345678901234567890"), "123456789012.3456789");
  assert.equal(formatZatoshi("1.5"), "?");
});

test("the module holds no endpoint: it cannot reach a network by itself", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/nearIntents.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(src, /https?:\/\//);
  assert.doesNotMatch(src, /\bfetch\s*\(/);
});
