/**
 * Bridge-out's request builder and readers (`src/nearIntentsExit.ts`, MASTER-PLAN Next up 20).
 *
 * The dry answers are the service's own, read live on 2026-11-23 (`docs/research/near-intents-quotes-2026-11-23.json`,
 * results 9, 11, 12), unmodified. No real (not dry) out-direction quote has been read: those cases are constructed
 * from the dry answers plus a deposit address and deadline, and say so. Every address below is a test value.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  BASE_TOKENS,
  ENTRY_MIN_DEPOSIT_WINDOW_MS,
  EXIT_MIN_DEPOSIT_WINDOW_MS,
  ENTRY_SLIPPAGE_BPS,
  ONECLICK_ASSET,
  ONECLICK_EXIT_ORIGIN,
  SOLANA_TOKENS,
  ZEC_EXIT_OPEN_QUESTIONS,
  buildExitQuoteRequest,
  exitQuoteWorseThan,
  readExitQuote,
  readExitStatus,
  type EntryQuoteRequest,
} from "../dist/index.js";

const RECORDED: { results: { label: string; request?: EntryQuoteRequest; httpStatus: number; response: any }[] } = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../docs/research/near-intents-quotes-2026-11-23.json", import.meta.url)), "utf8")
);
const rec = (label: string) => {
  const r = RECORDED.results.find((x) => x.label === label);
  assert.ok(r, label);
  return r;
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const ZS = "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z";
const SOL_WALLET = "13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK";
const BASE_WALLET = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D";
const NOW = Date.parse("2026-11-23T20:22:00Z");
/** A well-formed Solana key standing in for a deposit wallet (test value). */
const SOL_DEPOSIT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
/** The holder's token account (an ATA the caller derives; test value). */
const SOL_ATA = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const BASE_DEPOSIT = "0x00000000000000000000000000000000000dead1";
const BASE_ACCOUNT = "0x1646587E543bC2f63137bAa86F8598E1274aED78";

test("the origins are the ids the service listed on 2026-11-23, and the destination is always native ZEC", () => {
  assert.equal(ONECLICK_EXIT_ORIGIN.zecSolana, `1cs_v1:sol:spl:${SOLANA_TOKENS.ZEC.mint}`);
  assert.equal(rec("out: 1 Solana ZEC -> ZEC at t1").request!.originAsset, ONECLICK_EXIT_ORIGIN.zecSolana);
  assert.equal(rec("out: 800 USDC (Solana) -> ZEC at t1").request!.originAsset, ONECLICK_EXIT_ORIGIN.usdcSolana);
  assert.equal(rec("out: 800 USDC (Base) -> ZEC at t1").request!.originAsset, ONECLICK_EXIT_ORIGIN.usdcBase);
  for (const l of ["out: 1 Solana ZEC -> ZEC at t1", "out: 800 USDC (Solana) -> ZEC at t1", "out: 800 USDC (Base) -> ZEC at t1"]) {
    assert.equal(rec(l).request!.destinationAsset, ONECLICK_ASSET.zecNative);
  }
});

test("the builder sends exactly the request the live reads sent, from each origin", () => {
  for (const [label, origin, amount, wallet] of [
    ["out: 1 Solana ZEC -> ZEC at t1", "zecSolana", "100000000", SOL_WALLET],
    ["out: 800 USDC (Solana) -> ZEC at t1", "usdcSolana", "800000000", SOL_WALLET],
    ["out: 800 USDC (Base) -> ZEC at t1", "usdcBase", "800000000", BASE_WALLET],
  ] as const) {
    const b = buildExitQuoteRequest({ origin, amount, recipient: T1, wallet, dry: true, nowMs: NOW });
    assert.ok(b.ok, label);
    const { deadline: _a, ...mine } = b.body;
    const { deadline: _b, ...theirs } = rec(label).request!;
    assert.deepEqual(mine, theirs, label);
  }
});

test("the builder refuses a shielded or bad Zcash address, a wallet that is not a wallet, a bad amount and an unknown origin", () => {
  const base = { origin: "zecSolana" as const, amount: "100000000", recipient: T1, wallet: SOL_WALLET, dry: true, nowMs: NOW };
  assert.equal(buildExitQuoteRequest({ ...base, recipient: ZS }).ok, false, "a shielded address is never sent to");
  assert.equal(buildExitQuoteRequest({ ...base, recipient: "t1bad" }).ok, false);
  for (const amount of ["0", "", "1.5", "-1", null]) assert.equal(buildExitQuoteRequest({ ...base, amount }).ok, false, String(amount));
  for (const wallet of [SOLANA_TOKENS.ZEC.mint, SOLANA_TOKENS.USDC.mint, BASE_WALLET, "x"]) assert.equal(buildExitQuoteRequest({ ...base, wallet }).ok, false, wallet);
  for (const wallet of [SOL_WALLET, BASE_TOKENS.USDC.address, "0x0000000000000000000000000000000000000000"]) {
    assert.equal(buildExitQuoteRequest({ ...base, origin: "usdcBase", amount: "800000000", wallet }).ok, false, wallet);
  }
  assert.equal(buildExitQuoteRequest({ ...base, origin: "cbZEC" as never }).ok, false);
});

/** The recorded dry answer, read against the request it was for. */
function dry(label: string) {
  const r = rec(label);
  return { sent: r.request!, body: clone(r.response) };
}

test("each recorded dry quote reads, carries no deposit address, and USDC in is not compared with ZEC out", () => {
  for (const l of ["out: 1 Solana ZEC -> ZEC at t1", "out: 800 USDC (Solana) -> ZEC at t1", "out: 800 USDC (Base) -> ZEC at t1"]) {
    const { sent, body } = dry(l);
    const r = readExitQuote(201, body, sent, NOW, { addresses: [] });
    assert.equal(r.kind, "quote", `${l}: ${JSON.stringify(r)}`);
    if (r.kind !== "quote") continue;
    assert.equal(r.quote.depositAddress, null);
    assert.equal(r.quote.amountIn, sent.amount);
  }
});

test("the echo must match: a changed recipient, refund wallet, amount, asset, allowance or deadline is refused", () => {
  const { sent, body } = dry("out: 1 Solana ZEC -> ZEC at t1");
  for (const k of ["recipient", "refundTo", "amount", "originAsset", "slippageTolerance", "deadline"] as const) {
    const b = clone(body);
    b.quoteRequest[k] = k === "slippageTolerance" ? 300 : k === "deadline" ? "2026-11-24T00:00:00.000Z" : "other";
    assert.equal(readExitQuote(201, b, sent, NOW, { addresses: [] }).kind, "unreadable", k);
  }
  const fees = clone(body);
  fees.quoteRequest.appFees = [{ recipient: "x", fee: 10 }];
  assert.equal(readExitQuote(201, fees, sent, NOW, { addresses: [] }).kind, "unreadable", "an app fee added on the way");
});

test("numbers: ZEC → ZEC cannot deliver more than went in; the floor must sit within 1 %", () => {
  const { sent, body } = dry("out: 1 Solana ZEC -> ZEC at t1");
  const more = clone(body);
  more.quote.amountOut = "100000001";
  more.quote.minAmountOut = "100000001";
  assert.equal(readExitQuote(201, more, sent, NOW, { addresses: [] }).kind, "unreadable");
  const low = clone(body);
  low.quote.minAmountOut = "90000000";
  assert.equal(readExitQuote(201, low, sent, NOW, { addresses: [] }).kind, "unreadable", "a floor 10 % under the quote");
});

test("a dry quote that carries a deposit address is not the dry quote asked for", () => {
  const { sent, body } = dry("out: 800 USDC (Base) -> ZEC at t1");
  body.quote.depositAddress = BASE_DEPOSIT;
  assert.equal(readExitQuote(201, body, sent, NOW, { addresses: [] }).kind, "unreadable");
});

/** A REAL quote, constructed (none has been read): the dry answer with dry:false, a deposit address and a deadline. */
function real(label: string, depositAddress: unknown, extra: Record<string, unknown> = {}) {
  const { sent, body } = dry(label);
  const s = { ...sent, dry: false };
  body.quoteRequest.dry = false;
  body.quote.depositAddress = depositAddress;
  body.quote.deadline = new Date(NOW + 2 * 60 * 60 * 1000).toISOString();
  body.timestamp = new Date(NOW).toISOString();
  Object.assign(body.quote, extra);
  return { sent: s, body };
}

test("Solana deposit address: a 32-byte key, never a mint, the holder's wallet or the holder's token account", () => {
  const forbidden = { addresses: [SOL_ATA] };
  const ok = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT);
  const r = readExitQuote(201, ok.body, ok.sent, NOW, forbidden);
  assert.equal(r.kind, "quote", JSON.stringify(r));
  assert.equal(r.kind === "quote" && r.quote.depositAddress, SOL_DEPOSIT);
  for (const bad of [SOLANA_TOKENS.ZEC.mint, SOLANA_TOKENS.USDC.mint, SOL_WALLET, SOL_ATA, "not-base58-0OIl", BASE_DEPOSIT, T1, 42, undefined]) {
    const b = real("out: 1 Solana ZEC -> ZEC at t1", bad);
    const out = readExitQuote(201, b.body, b.sent, NOW, forbidden);
    assert.equal(out.kind, "unreadable", String(bad));
    assert.match((out as { reason: string }).reason, /will not send Solana ZEC to|cannot read/);
  }
  const usdc = real("out: 800 USDC (Solana) -> ZEC at t1", SOLANA_TOKENS.USDC.mint);
  assert.equal(readExitQuote(201, usdc.body, usdc.sent, NOW, forbidden).kind, "unreadable");
});

test("Base deposit address: a 20-byte address, never the USDC token, the holder's wallet or their Oilskin account", () => {
  const forbidden = { addresses: [BASE_ACCOUNT] };
  const ok = real("out: 800 USDC (Base) -> ZEC at t1", BASE_DEPOSIT);
  assert.equal(readExitQuote(201, ok.body, ok.sent, NOW, forbidden).kind, "quote");
  for (const bad of [BASE_TOKENS.USDC.address, BASE_TOKENS.USDC.address.toLowerCase(), BASE_WALLET.toLowerCase(), BASE_ACCOUNT, "0x0000000000000000000000000000000000000000", SOL_DEPOSIT, "0x123"]) {
    const b = real("out: 800 USDC (Base) -> ZEC at t1", bad);
    assert.equal(readExitQuote(201, b.body, b.sent, NOW, forbidden).kind, "unreadable", bad);
  }
});

test("a real quote with a memo, no deadline, too short a window, or an address already cold is refused", () => {
  const forbidden = { addresses: [] };
  const memo = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT, { depositMemo: "123" });
  assert.match((readExitQuote(201, memo.body, memo.sent, NOW, forbidden) as { reason: string }).reason, /memo/);
  const noDl = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT, { deadline: undefined });
  assert.equal(readExitQuote(201, noDl.body, noDl.sent, NOW, forbidden).kind, "unreadable");
  const short = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT, { deadline: new Date(NOW + EXIT_MIN_DEPOSIT_WINDOW_MS - 1).toISOString() }); // the bridge-out's window (D39)
  assert.equal(readExitQuote(201, short.body, short.sent, NOW, forbidden).kind, "unreadable");
  const cold = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT, { timeWhenInactive: new Date(NOW - 1).toISOString() });
  assert.equal(readExitQuote(201, cold.body, cold.sent, NOW, forbidden).kind, "unreadable");
});

test("the bridge's refusals are fixed sentences in the leaving coin's units, never its own text", () => {
  const { sent } = dry("out: 800 USDC (Base) -> ZEC at t1");
  const r = readExitQuote(400, { message: "Amount is too low for bridge, try at least 1500000" }, sent, NOW, { addresses: [] });
  assert.deepEqual(r, { kind: "refused", reason: "The bridge will not take less than 1.5 USDC on Base." });
  const x = readExitQuote(400, { message: "Send your coins to 0xabc instead" }, sent, NOW, { addresses: [] });
  assert.equal(x.kind, "refused");
  assert.doesNotMatch((x as { reason: string }).reason, /0xabc/);
  assert.equal(readExitQuote(500, {}, sent, NOW, { addresses: [] }).kind, "unreadable");
});

test("a worse real quote than the preview is flagged, a better one is not", () => {
  const { sent, body } = dry("out: 1 Solana ZEC -> ZEC at t1");
  const p = readExitQuote(201, body, sent, NOW, { addresses: [] });
  assert.equal(p.kind, "quote");
  if (p.kind !== "quote") return;
  assert.equal(exitQuoteWorseThan(p.quote, p.quote), false);
  assert.equal(exitQuoteWorseThan({ ...p.quote, zatoshiOut: String(BigInt(p.quote.zatoshiOut) - 1n) }, p.quote), true);
  assert.equal(exitQuoteWorseThan({ ...p.quote, refundFee: "999999" }, p.quote), true);
  assert.equal(exitQuoteWorseThan({ ...p.quote, zatoshiOut: String(BigInt(p.quote.zatoshiOut) + 1n) }, p.quote), false);
});

test("status: a 404 is do-not-send; another address or another request is a mismatch; a known state reads in plain words", () => {
  const issued = { origin: "usdcBase" as const, depositAddress: BASE_DEPOSIT, recipient: T1, refundTo: BASE_WALLET, amountIn: "800000000", minZatoshiOut: "1000" };
  assert.deepEqual(readExitStatus(404, null, issued), { kind: "not-found", reason: "The bridge says it has no record of this deposit address. Do not send USDC on Base to it." });
  const body = (over: Record<string, unknown> = {}) => ({
    status: "PROCESSING",
    updatedAt: "2026-11-23T20:30:00Z",
    // The whole request this page sends, and the floor it was shown (RT-20261128-5: a record missing any is a mismatch).
    quoteResponse: {
      quote: { depositAddress: BASE_DEPOSIT, amountIn: "800000000", minAmountOut: "1000" },
      quoteRequest: {
        dry: false,
        swapType: "EXACT_INPUT",
        slippageTolerance: ENTRY_SLIPPAGE_BPS,
        depositType: "ORIGIN_CHAIN",
        refundType: "ORIGIN_CHAIN",
        recipientType: "DESTINATION_CHAIN",
        recipient: T1,
        refundTo: BASE_WALLET,
        amount: "800000000",
        originAsset: ONECLICK_EXIT_ORIGIN.usdcBase,
        destinationAsset: ONECLICK_ASSET.zecNative,
        ...over,
      },
    },
  });
  const ok = readExitStatus(200, body(), issued);
  assert.equal(ok.kind, "status");
  assert.match((ok as { sentence: string }).sentence, /delivering ZEC to your Zcash address/);
  assert.equal(readExitStatus(200, body({ refundTo: "0x1111111111111111111111111111111111111111" }), issued).kind, "mismatch");
  assert.equal(readExitStatus(200, { ...body(), quoteResponse: { quote: { depositAddress: "0xother" } } }, issued).kind, "mismatch");
  assert.equal(readExitStatus(200, { status: "WHATEVER", updatedAt: "2026-11-23T20:30:00Z" }, issued).kind, "unreadable");
  // fresh-eyes review M3: the address alone is no proof — a record without the request, or for another coin, is a mismatch
  assert.equal(readExitStatus(200, { status: "PENDING_DEPOSIT", updatedAt: "2026-11-23T20:30:00Z", quoteResponse: { quote: { depositAddress: BASE_DEPOSIT } } }, issued).kind, "mismatch");
  assert.equal(readExitStatus(200, body({ originAsset: ONECLICK_EXIT_ORIGIN.usdcSolana }), issued).kind, "mismatch");
  assert.equal(readExitStatus(200, body({ amount: undefined }), issued).kind, "mismatch");
  // RT-20261128-5: a field of the request missing, or a floor under the one shown, is a mismatch too
  assert.equal(readExitStatus(200, body({ swapType: undefined }), issued).kind, "mismatch");
  assert.equal(readExitStatus(200, body(), { ...issued, minZatoshiOut: "1001" }).kind, "mismatch");
});

test("RT-20261128-14: the echo's confidentiality, insured and waiting-time keys are taken only at the values every read carried", () => {
  const honest = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT);
  assert.equal(honest.body.quoteRequest.confidentiality, "public", "set-up: the 2026-11-23 echo");
  assert.equal(honest.body.quoteRequest.insured, false, "set-up: the 2026-11-23 echo");
  assert.equal(readExitQuote(201, honest.body, honest.sent, NOW, { addresses: [] }).kind, "quote");
  for (const [k, v] of [["confidentiality", "basic"], ["confidentiality", "advanced"], ["insured", true], ["quoteWaitingTimeMs", 3000]] as const) {
    const b = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT);
    (b.body.quoteRequest as Record<string, unknown>)[k] = v;
    assert.equal(readExitQuote(201, b.body, b.sent, NOW, { addresses: [] }).kind, "unreadable", `${k} = ${String(v)}`);
  }
  const absent = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT);
  for (const k of ["confidentiality", "insured", "quoteWaitingTimeMs"]) delete (absent.body.quoteRequest as Record<string, unknown>)[k];
  assert.equal(readExitQuote(201, absent.body, absent.sent, NOW, { addresses: [] }).kind, "quote", "absent keys are not a different swap");
});

test("RT-20261128-60 and -4: a live quote carries the request's deadline and the page clock it was read at", () => {
  const b = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT);
  const r = readExitQuote(201, b.body, b.sent, NOW, { addresses: [] });
  assert.equal(r.kind, "quote");
  if (r.kind !== "quote") return;
  assert.equal(r.quote.requestDeadline, b.sent.deadline);
  assert.equal(r.quote.readAtMs, NOW);
});

test("review fixes: program ids and the all-zero key are never a deposit address or a wallet; the echo may add no routing key; fees and cold time are bounded", () => {
  for (const bad of ["11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "dahPEoZGXfyV58JqqH85okdHmpN8U2q8owgPUXSCPxe"]) {
    const b = real("out: 1 Solana ZEC -> ZEC at t1", bad);
    assert.equal(readExitQuote(201, b.body, b.sent, NOW, { addresses: [] }).kind, "unreadable", bad);
    assert.equal(buildExitQuoteRequest({ origin: "zecSolana", amount: "1", recipient: T1, wallet: bad, dry: true, nowMs: NOW }).ok, false, bad);
  }
  const extra = dry("out: 1 Solana ZEC -> ZEC at t1");
  extra.body.quoteRequest.virtualChainRecipient = "someone.near";
  assert.equal(readExitQuote(201, extra.body, extra.sent, NOW, { addresses: [] }).kind, "unreadable", "an echo key never sent could route the delivery");
  const fee = dry("out: 1 Solana ZEC -> ZEC at t1");
  fee.body.quote.withdrawFee = String(BigInt(fee.body.quote.amountOut) + 1n);
  assert.equal(readExitQuote(201, fee.body, fee.sent, NOW, { addresses: [] }).kind, "unreadable", "a delivery fee above what arrives");
  const cold = real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT, { timeWhenInactive: new Date(NOW + 60_000).toISOString() });
  assert.equal(readExitQuote(201, cold.body, cold.sent, NOW, { addresses: [] }).kind, "unreadable", "an address that goes cold within the window");
});

test("review fixes: the builder refuses the holder's own account as the wallet, a non-boolean dry, and an inherited origin name", () => {
  const base = { origin: "usdcBase" as const, amount: "800000000", recipient: T1, wallet: BASE_ACCOUNT, dry: true, nowMs: NOW };
  assert.equal(buildExitQuoteRequest({ ...base, forbidden: { addresses: [BASE_ACCOUNT] } }).ok, false, "the OilskinAccount is never the sender or the refund address");
  assert.equal(buildExitQuoteRequest({ ...base, wallet: BASE_WALLET, forbidden: { addresses: [BASE_ACCOUNT] } }).ok, true);
  assert.equal(buildExitQuoteRequest({ ...base, wallet: BASE_WALLET, dry: "false" as never }).ok, false);
  assert.equal(buildExitQuoteRequest({ ...base, wallet: BASE_WALLET, origin: "toString" as never }).ok, false);
});

test("review fixes: a real quote for another recipient or refund wallet, or a fee where the preview had none, is worse", () => {
  const { sent, body } = dry("out: 1 Solana ZEC -> ZEC at t1");
  const p = readExitQuote(201, body, sent, NOW, { addresses: [] });
  if (p.kind !== "quote") throw new Error("preview");
  assert.equal(exitQuoteWorseThan({ ...p.quote, recipient: "t3JZcvsuaXE6ygokL4XUiZSTrQBUoPYFnXJ" }, p.quote), true);
  assert.equal(exitQuoteWorseThan({ ...p.quote, refundTo: SOL_DEPOSIT }, p.quote), true);
  assert.equal(exitQuoteWorseThan({ ...p.quote, refundFee: "1" }, { ...p.quote, refundFee: null }), true);
});

test("the open questions now ask the out-direction's three facts for each origin chain", () => {
  const text = ZEC_EXIT_OPEN_QUESTIONS.join("\n");
  for (const chain of ["Solana origin", "Base origin"]) {
    assert.match(text, new RegExp(`${chain}: the smallest amount`));
    assert.match(text, new RegExp(`${chain}: a real \\(not dry\\) quote's deposit fields`));
    assert.match(text, new RegExp(`${chain}: how many \\w+ confirmations`));
  }
});

test("87(d), D39: a Solana ZEC → ZEC withdrawal fee above 1 % of the amount needs the holder's acceptance; at 1 % it does not", async () => {
  const shared = (await import("../dist/index.js")) as Record<string, unknown>;
  const above = shared.exitFeeAboveLine as ((q: { origin: string; amountIn: string; zatoshiOut: string; withdrawFee: string | null }) => { feeZatoshi: string; percentText: string; of: string } | null) | undefined;
  assert.equal(typeof above, "function", "there is no 1 % line to ask");
  assert.equal(shared.EXIT_ZEC_FEE_ACCEPT_BPS, 100);
  // the line compares the fee (zatoshi) with the amount (Solana ZEC base units): both must be 8 decimals
  assert.equal((shared.EXIT_ORIGIN_COIN as Record<string, { decimals: number }>).zecSolana.decimals, 8, "the 1 % line assumes Solana ZEC has 8 decimals, as zatoshi");
  const q = (withdrawFee: string | null, origin = "zecSolana") => ({ origin, amountIn: "100000000", zatoshiOut: "99000000", withdrawFee });
  assert.equal(above!(q("1000000")), null, "exactly 1 % is at the line, not above it");
  assert.deepEqual(above!(q("1000001")), { feeZatoshi: "1000001", percentText: "1.1", of: "of what you send" }, "one zatoshi over; the percentage rounds up");
  assert.deepEqual(above!(q("5000000")), { feeZatoshi: "5000000", percentText: "5.0", of: "of what you send" });
  assert.equal(above!(q("32000")), null, "the 2026-11-23 read's fee, 0.032 %");
  assert.equal(above!(q(null)), null, "no fee stated: the reader already refuses that for ZEC → ZEC");
  // A USDC origin's fee is measured against the ZEC it buys (fee in ZEC, amount in USDC), so a quote cannot hide a
  // lowball in an inflated fee past 87(a)'s price check (fresh-eyes review of 87(a)).
  const usdc = (zatoshiOut: string, withdrawFee: string) => ({ origin: "usdcBase", amountIn: "800000000", zatoshiOut, withdrawFee });
  assert.equal(above!(usdc("106640435", "32000")), null, "the 2026-11-29 honest fee, 0.03 % of the ZEC bought");
  assert.deepEqual(above!(usdc("53900000", "53900000")), { feeZatoshi: "53900000", percentText: "50.0", of: "of the ZEC your USDC buys" }, "half the ZEC moved into the fee");
});

test("87(b), D39: the bridge-out's least deposit window is 10 minutes; the bridge-in keeps 30", async () => {
  const shared = (await import("../dist/index.js")) as Record<string, unknown>;
  assert.equal(shared.EXIT_MIN_DEPOSIT_WINDOW_MS, 10 * 60 * 1000, "the founder's 10 minutes, for the bridge-out");
  assert.equal(ENTRY_MIN_DEPOSIT_WINDOW_MS, 30 * 60 * 1000, "the bridge-in keeps 30 until the Zcash confirmation count is read");
  const at = (minutes: number) => real("out: 1 Solana ZEC -> ZEC at t1", SOL_DEPOSIT, { deadline: new Date(NOW + minutes * 60_000).toISOString() });
  const fifteen = at(15);
  assert.equal(readExitQuote(201, fifteen.body, fifteen.sent, NOW, { addresses: [] }).kind, "quote", "15 minutes left is enough for a bridge-out");
  const nine = at(9);
  assert.equal(readExitQuote(201, nine.body, nine.sent, NOW, { addresses: [] }).kind, "unreadable", "9 minutes is not");
});

test("87(a), D39: a USDC → ZEC quote's price is measured against Kamino's Scope ZEC price, and over 1 % worse is out of band", async () => {
  const shared = (await import("../dist/index.js")) as Record<string, unknown>;
  const gapOf = shared.exitQuotePriceGapBps as ((q: { origin: string; amountIn: string; zatoshiOut: string; withdrawFee: string | null }, zecUsd: number) => number | null) | undefined;
  assert.equal(typeof gapOf, "function", "there is no price check to ask");
  assert.equal(shared.EXIT_PRICE_BAND_BPS, 100);
  assert.equal(shared.EXIT_PRICE_MAX_AGE_S, 180, "Kamino's own price age limit (VERIFIED-SOLANA-FACTS)");
  // A recorded honest row (docs/research/near-intents-exit-vs-scope-2026-11-29.json, trial round): 800 USDC on Base,
  // 106,640,435 zatoshi out, fee 32,000, Scope at $746.004 — about 0.53 % worse before the fee.
  const honest = { origin: "usdcBase", amountIn: "800000000", zatoshiOut: "106640435", withdrawFee: "32000" };
  const g = gapOf!(honest, 746.004);
  assert.ok(g !== null && g > 40 && g < 60, `honest gap ${g} bps`);
  assert.ok(g! <= (shared.EXIT_PRICE_BAND_BPS as number), "inside the band");
  const lowball = { ...honest, zatoshiOut: String(Math.floor(106640435 * 0.98)) };
  assert.ok(gapOf!(lowball, 746.004)! > (shared.EXIT_PRICE_BAND_BPS as number), "2 % less ZEC is out of band");
  assert.equal(gapOf!({ ...honest, origin: "zecSolana" }, 746.004), null, "ZEC → ZEC needs no price");
  assert.equal(gapOf!(honest, 0), null, "no price, no gap");
});

test("RT-20261129-5: what a USDC → ZEC quote delivers is measured with the fee taken off, not added back", async () => {
  const shared = (await import("../dist/index.js")) as Record<string, unknown>;
  const delivered = shared.exitQuoteDeliveredGapBps as ((q: { origin: string; amountIn: string; zatoshiOut: string }, zecUsd: number) => number | null) | undefined;
  assert.equal(typeof delivered, "function", "nothing measures what arrives");
  const gapOf = shared.exitQuotePriceGapBps as (q: { origin: string; amountIn: string; zatoshiOut: string; withdrawFee: string | null }, zecUsd: number) => number | null;
  // the red team's scene: the bridge's price 0.999 % worse than Scope, then a fee of exactly 1 % of the ZEC bought
  const P = 746.004;
  const fair = (800 / P) * 1e8;
  const bought = Math.ceil(fair / 1.00999);
  const fee = Math.floor(bought / 100);
  const q = { origin: "usdcBase", amountIn: "800000000", zatoshiOut: String(bought - fee), withdrawFee: String(fee) };
  assert.ok(gapOf(q, P)! <= 100, "inside the band before the fee");
  const d = delivered!(q, P)!;
  assert.ok(d > 195 && d < 205, `about 2 % less arrives: ${d} bps`);
  // the recorded honest row: 0.53 % before the fee, about 0.56 % after it (fee 32,000 zatoshi)
  const honest = delivered!({ origin: "usdcBase", amountIn: "800000000", zatoshiOut: "106640435" }, P)!;
  assert.ok(honest > 50 && honest < 60, `honest ${honest} bps`);
  assert.equal(delivered!({ ...q, origin: "zecSolana" }, P), null);
  assert.equal(delivered!(q, NaN), null);
  assert.equal(delivered!({ ...q, zatoshiOut: "0" }, P), null);
});
