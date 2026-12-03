/**
 * Door 1 (the bridge-out, MASTER-PLAN Next up 20) with its flag OFF, which is how it ships: nothing renders and no
 * request leaves the browser. Plus the send builders, which are pure: one transfer from the wallet, for exactly the
 * quote's amountIn, to the deposit address — and nothing is built for a preview, an expired or refused address, or
 * a worse quote not yet acknowledged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { decodeFunctionData, getAddress, type Address } from "viem";
import { BASE_TOKENS, type ExitQuote } from "@zyo/shared";
import { ENV } from "../lib/env";
import { baseExitTransfer, encodeSweepUsdcToWallet, exitDeadlineRefusal, exitSendRefusal, fetchExitStatus, parseCoinAmount, requestExitQuote, zecExitClosedReason, zecExitOffered } from "../lib/exit";
import { solanaDepositRefusal, solanaExitForbidden, solanaExitIxs } from "../lib/solana/exit";
import { PK, ata } from "../lib/solana/addresses";
import { ACCOUNT_ABI, ROUTER_ABI } from "../lib/abi/oilskin";

const ROOT = join(__dirname, "..");
const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const OWNER = new PublicKey("13QkxhNMrTPxoCkRdYdJ65tFuwXPhL5gLS2Z5Nr6gjRK");
const DEPOSIT = new PublicKey("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
const NOW = Date.parse("2026-11-27T12:00:00Z");

const spy = () => {
  const s = { called: 0, fetch: (async () => {
    s.called += 1;
    throw new Error("fetch must not be called while Door 1 is off");
  }) as unknown as typeof fetch };
  return s;
};

test("Door 1 is off in this build, and being off means no request leaves the browser", async () => {
  assert.equal(zecExitOffered(), false);
  assert.ok(zecExitClosedReason().length > 20);
  const s = spy();
  const r = await requestExitQuote({ origin: "zecSolana", amount: "100000000", recipient: T1, wallet: OWNER.toBase58(), forbidden: { addresses: [] }, dry: true }, { fetchImpl: s.fetch });
  assert.equal(r.kind, "refused");
  const st = await fetchExitStatus(realQuote("zecSolana", DEPOSIT.toBase58()), { fetchImpl: s.fetch });
  assert.equal(st.kind, "unreadable");
  assert.equal(s.called, 0, "a dark feature that still pings an endpoint is not dark");
});

test("the dark step renders nothing at all — not a disabled control", () => {
  const src = readFileSync(join(ROOT, "components", "ZecExitStep.tsx"), "utf8");
  const guard = src.indexOf("if (!zecExitOffered()) return null;");
  assert.ok(guard > 0, "the guard is gone");
  assert.ok(guard < src.indexOf("<section"), "the guard must come before any markup");
});

test("the web's exit library names no endpoint of its own and types no number for the route", () => {
  const src = readFileSync(join(ROOT, "lib", "exit.ts"), "utf8");
  assert.doesNotMatch(src, /https?:\/\//, "the only bridge origin is lib/entry.ts's ONECLICK_ORIGIN");
  assert.match(src, /\/v1\/exit-readiness/);
  assert.doesNotMatch(src, /\/v1\/exit-quote/, "the superseded proxy is gone");
  assert.doesNotMatch(src, /(fee|rate|slippage|bps)[A-Za-z]*\s*[:=]\s*\d/i, "a number was typed for something nobody read");
});

test("amounts parse without a float, to each coin's decimals", () => {
  assert.equal(parseCoinAmount("1", 8), "100000000");
  assert.equal(parseCoinAmount("800.5", 6), "800500000");
  assert.equal(parseCoinAmount(".000001", 6), "1");
  for (const bad of ["", "0", "1.0000001", "-1", "1e3", "abc"]) assert.equal(parseCoinAmount(bad, 6), null, bad);
});

function realQuote(origin: ExitQuote["origin"], depositAddress: string, over: Partial<ExitQuote> = {}): ExitQuote {
  return {
    dry: false,
    origin,
    amountIn: origin === "zecSolana" ? "100000000" : "800000000",
    zatoshiOut: "99968000",
    minZatoshiOut: "98968320",
    timeEstimateS: 135,
    withdrawFee: "32000",
    refundFee: "1255",
    depositAddress,
    depositDeadline: new Date(NOW + 60 * 60 * 1000).toISOString(),
    requestDeadline: new Date(NOW + 2 * 60 * 60 * 1000).toISOString(),
    refundTo: origin === "usdcBase" ? "0x2527D02599Ba641c19FEa793cD0F167589a0f10D" : OWNER.toBase58(),
    recipient: T1,
    correlationId: "c",
    signature: "ed25519:x",
    quoteTimestamp: new Date(NOW).toISOString(),
    readAtMs: NOW,
    readAtMonoMs: NaN,
    verifiedIn: "x",
    ...over,
  };
}

/** A quote read at the wall clock (for the runners, which read Date.now()). */
function readNow(): Partial<ExitQuote> {
  const t = Date.now();
  return { quoteTimestamp: new Date(t).toISOString(), readAtMs: t, requestDeadline: new Date(t + 2 * 60 * 60 * 1000).toISOString() };
}

const PENDING = { kind: "status" as const, status: "PENDING_DEPOSIT" as const, sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] };

test("the send gate: nothing is built for a preview, a worse quote not acknowledged again, an expired address, a 404 or mismatch, or one already used", () => {
  const q = realQuote("zecSolana", DEPOSIT.toBase58());
  assert.equal(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: NOW }), null);
  // review M1: nothing before the bridge has answered about this address; the LATEST answer decides
  assert.match(exitSendRefusal({ quote: q, status: null, worseUnacknowledged: false, nowMs: NOW })!, /Checking this address/);
  // review M2: too close to the deadline is refused, not just past it
  assert.match(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: NOW + 59 * 60 * 1000 })!, /too close to its deadline/);
  assert.match(exitSendRefusal({ quote: { ...q, dry: true, depositAddress: null }, status: null, worseUnacknowledged: false, nowMs: NOW })!, /preview/);
  assert.match(exitSendRefusal({ quote: q, status: null, worseUnacknowledged: true, nowMs: NOW })!, /worse than the preview/);
  assert.match(exitSendRefusal({ quote: q, status: null, worseUnacknowledged: false, nowMs: NOW + 2 * 60 * 60 * 1000 })!, /past the bridge's deadline/);
  assert.match(exitSendRefusal({ quote: q, status: { kind: "not-found", reason: "Do not send Solana ZEC to it." }, worseUnacknowledged: false, nowMs: NOW })!, /Do not send/);
  assert.match(exitSendRefusal({ quote: q, status: { kind: "mismatch", reason: "Do not send" }, worseUnacknowledged: false, nowMs: NOW })!, /Do not send/);
  const seen = { kind: "status" as const, status: "KNOWN_DEPOSIT_TX" as const, sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] };
  assert.match(exitSendRefusal({ quote: q, status: seen, worseUnacknowledged: false, nowMs: NOW })!, /Do not send again/);
});

test("Solana send: the deposit wallet's token account is created if missing, then ONE transfer of exactly amountIn from the holder's own token account", () => {
  for (const origin of ["zecSolana", "usdcSolana"] as const) {
    const q = realQuote(origin, DEPOSIT.toBase58());
    const mint = origin === "zecSolana" ? PK.zecMint : PK.usdcMint;
    const [create, transfer] = solanaExitIxs(OWNER, q);
    assert.ok(create!.programId.equals(PK.associatedToken));
    assert.ok(create!.keys[1]!.pubkey.equals(ata(DEPOSIT, mint)), "the deposit wallet's own token account");
    assert.ok(create!.keys[2]!.pubkey.equals(DEPOSIT));
    assert.ok(transfer!.programId.equals(PK.tokenProgram));
    assert.equal(transfer!.data[0], 3, "SPL Transfer");
    assert.equal(Buffer.from(transfer!.data.subarray(1, 9)).readBigUInt64LE(), BigInt(q.amountIn), "exactly amountIn");
    assert.ok(transfer!.keys[0]!.pubkey.equals(ata(OWNER, mint)), "from the holder's own token account");
    assert.ok(transfer!.keys[1]!.pubkey.equals(ata(DEPOSIT, mint)));
    assert.ok(transfer!.keys[2]!.pubkey.equals(OWNER) && transfer!.keys[2]!.isSigner, "the holder's wallet signs");
  }
  assert.throws(() => solanaExitIxs(OWNER, realQuote("zecSolana", DEPOSIT.toBase58(), { dry: true, depositAddress: null })));
  assert.throws(() => solanaExitIxs(OWNER, realQuote("zecSolana", DEPOSIT.toBase58(), { refundTo: DEPOSIT.toBase58() })), "a quote that refunds elsewhere is never sent from this wallet");
  assert.throws(() => solanaExitIxs(OWNER, realQuote("usdcBase", "0x00000000000000000000000000000000000dead1")));
  const forbidden = solanaExitForbidden(OWNER).addresses;
  assert.deepEqual(forbidden, [ata(OWNER, PK.zecMint).toBase58(), ata(OWNER, PK.usdcMint).toBase58()]);
});

test("Base send: one USDC transfer of exactly amountIn to the deposit address; the sweep goes to the router's sweep, which pays only the owner", () => {
  const dep = "0x00000000000000000000000000000000000dead1";
  const q = realQuote("usdcBase", dep);
  const t = baseExitTransfer(q);
  assert.equal(getAddress(t.to), getAddress(BASE_TOKENS.USDC.address));
  assert.equal(t.value, 0n);
  const d = decodeFunctionData({ abi: [{ type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] }] as const, data: t.data });
  assert.deepEqual(d.args, [getAddress(dep), 800000000n]);
  assert.throws(() => baseExitTransfer(realQuote("zecSolana", DEPOSIT.toBase58())));
  const account = "0x1646587E543bC2f63137bAa86F8598E1274aED78" as Address;
  const router = "0x2000000000000000000000000000000000000001" as Address;
  const w = encodeSweepUsdcToWallet(account, router);
  assert.equal(w.address, account);
  const outer = decodeFunctionData({ abi: ACCOUNT_ABI, data: w.data });
  assert.equal(outer.functionName, "execBatch");
  const [calls] = outer.args as unknown as [{ target: Address; data: `0x${string}`; callback: boolean }[]];
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.target, router);
  const inner = decodeFunctionData({ abi: ROUTER_ABI, data: calls[0]!.data });
  assert.equal(inner.functionName, "sweep");
  assert.deepEqual(inner.args, [[getAddress(BASE_TOKENS.USDC.address)]]);
});

test("the Solana deposit address is read on chain first: a program address, a token account or a program-owned account is refused; an unseen or empty wallet is fine", async () => {
  const conn = (info: unknown, fail = false) => ({ getAccountInfo: async () => { if (fail) throw new Error("rpc down"); return info; } }) as unknown as Connection;
  assert.ok(PublicKey.isOnCurve(DEPOSIT.toBytes()), "set-up: the test deposit key is a wallet key");
  assert.equal(await solanaDepositRefusal(conn(null), DEPOSIT.toBase58()), null, "a wallet the chain has not seen");
  assert.equal(await solanaDepositRefusal(conn({ owner: SystemProgram.programId, data: Buffer.alloc(0), executable: false }), DEPOSIT.toBase58()), null);
  assert.match((await solanaDepositRefusal(conn(null), ata(OWNER, PK.zecMint).toBase58()))!, /not a plain Solana wallet/, "an associated token account is off the curve");
  assert.match((await solanaDepositRefusal(conn({ owner: PK.tokenProgram, data: Buffer.alloc(165), executable: false }), DEPOSIT.toBase58()))!, /not a plain Solana wallet/);
  assert.match((await solanaDepositRefusal(conn({ owner: SystemProgram.programId, data: Buffer.alloc(8), executable: false }), DEPOSIT.toBase58()))!, /not a plain Solana wallet/);
  assert.match((await solanaDepositRefusal(conn(null, true), DEPOSIT.toBase58()))!, /could not read the deposit address/);
});

test("review H1: a Solana exit reports its signature the moment it is broadcast, so a lost confirmation cannot re-enable Send", async () => {
  const { runSolanaExit } = await import("../lib/solana/exit");
  const q = realQuote("zecSolana", DEPOSIT.toBase58(), { ...readNow(), depositDeadline: new Date(Date.now() + 60 * 60 * 1000).toISOString() });
  const conn = {
    getAccountInfo: async () => null,
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }),
    confirmTransaction: async () => {
      throw new Error("block height exceeded");
    },
  } as unknown as Connection;
  const wallet = { publicKey: OWNER, sendTransaction: async () => "SIG-broadcast" };
  const seen: string[] = [];
  await assert.rejects(runSolanaExit(conn, wallet, q, () => {}, (id) => seen.push(id)));
  assert.deepEqual(seen, ["SIG-broadcast"], "the broadcast is reported even though the confirmation failed");
  // and the runner refuses on its own when the address is too close to its deadline
  const late = realQuote("zecSolana", DEPOSIT.toBase58(), { ...readNow(), depositDeadline: new Date(Date.now() + 60_000).toISOString() });
  let sent = 0;
  await assert.rejects(runSolanaExit(conn, { publicKey: OWNER, sendTransaction: async () => (sent++, "x") }, late, () => {}), /too close to its deadline/);
  assert.equal(sent, 0);
});

test("item 96: an unreadable read never sends (item 87(c), answered 2026-11-28), a latched stop holds, and the request's refund deadline counts", () => {
  const q = realQuote("zecSolana", DEPOSIT.toBase58());
  const unreadable = { kind: "unreadable" as const, reason: "cannot read" };
  // RT-20261128-3, round two: whatever came before, an unreadable read refuses; the next readable PENDING_DEPOSIT sends
  assert.match(exitSendRefusal({ quote: q, status: unreadable, worseUnacknowledged: false, nowMs: NOW })!, /cannot be read/);
  assert.equal(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: NOW }), null);
  // a stop latched since the quote was issued (a 404, or a transfer the bridge reported) holds, whatever the latest read says
  assert.match(exitSendRefusal({ quote: q, status: PENDING, disowned: "Do not send Solana ZEC to it.", worseUnacknowledged: false, nowMs: NOW })!, /Do not send/);
  // RT-20261128-60: a deposit window that outlives the request is measured to the request's deadline
  const long = realQuote("zecSolana", DEPOSIT.toBase58(), { depositDeadline: new Date(NOW + 24 * 60 * 60 * 1000).toISOString() });
  assert.equal(exitSendRefusal({ quote: long, status: PENDING, worseUnacknowledged: false, nowMs: NOW + 60 * 60 * 1000 }), null);
  assert.match(exitSendRefusal({ quote: long, status: PENDING, worseUnacknowledged: false, nowMs: NOW + 125 * 60 * 1000 })!, /past the bridge's deadline/);
  // RT-20261128-4: a bridge clock BEHIND the page's never holds Send open longer
  const behind = realQuote("zecSolana", DEPOSIT.toBase58(), { quoteTimestamp: new Date(NOW - 30 * 60 * 1000).toISOString() });
  assert.match(exitSendRefusal({ quote: behind, status: PENDING, worseUnacknowledged: false, nowMs: NOW + 61 * 60 * 1000 })!, /past the bridge's deadline/);
  // and a bridge clock AHEAD of it shuts Send when the bridge's deadline passes, not the page's (skew applied)
  const ahead = realQuote("zecSolana", DEPOSIT.toBase58(), { quoteTimestamp: new Date(NOW + 30 * 60 * 1000).toISOString() });
  assert.notEqual(exitSendRefusal({ quote: ahead, status: PENDING, worseUnacknowledged: false, nowMs: NOW + 35 * 60 * 1000 }), null);
  assert.equal(exitSendRefusal({ quote: realQuote("zecSolana", DEPOSIT.toBase58()), status: PENDING, worseUnacknowledged: false, nowMs: NOW + 5 * 60 * 1000 }), null, "control: no skew, the same moment sends");
  // RT-20261128-4, round two: a page clock set back after the read; the monotonic clock says 70 minutes passed
  const mono = realQuote("zecSolana", DEPOSIT.toBase58(), { readAtMonoMs: 1_000 });
  assert.equal(exitDeadlineRefusal(mono, NOW + 10 * 60 * 1000, 1_000 + 10 * 60 * 1000), null, "control: ten honest minutes");
  assert.notEqual(exitDeadlineRefusal(mono, NOW + 10 * 60 * 1000, 1_000 + 70 * 60 * 1000), null, "seventy real minutes, ten on the page clock");
  assert.equal(exitDeadlineRefusal({ ...mono, readAtMonoMs: NaN }, NOW + 10 * 60 * 1000, NaN), null, "no monotonic clock: the page's own still stands");
});

test("87(d), D39: a fee above 1 % shuts Send until the holder ticks that they accept it; at or under 1 % it does not", async () => {
  const fivePct = realQuote("zecSolana", DEPOSIT.toBase58(), { withdrawFee: "5000000", zatoshiOut: "95000000", minZatoshiOut: "94050000" });
  const refused = exitSendRefusal({ quote: fivePct, status: PENDING, worseUnacknowledged: false, nowMs: NOW });
  assert.ok(refused && /0\.05 ZEC/.test(refused) && /5\.0 %/.test(refused), `the refusal names the fee and its percentage: ${refused}`);
  assert.equal(exitSendRefusal({ quote: fivePct, status: PENDING, worseUnacknowledged: false, nowMs: NOW, feeAccepted: true }), null, "accepted: Send works");
  const onePct = realQuote("zecSolana", DEPOSIT.toBase58(), { withdrawFee: "1000000", zatoshiOut: "99000000", minZatoshiOut: "98010000" });
  assert.equal(exitSendRefusal({ quote: onePct, status: PENDING, worseUnacknowledged: false, nowMs: NOW }), null, "at the line: no acceptance needed");
  // the tick is reset by every new quote and by discard, and reaches the gate
  const src = readFileSync(join(__dirname, "..", "components", "ZecExitStep.tsx"), "utf8");
  const ask = src.slice(src.indexOf("const ask = async"), src.indexOf("const failure ="));
  assert.match(ask, /setFeeAccepted\(false\)/, "a new quote request unticks the acceptance");
  const discard = src.slice(src.indexOf("const discard = () => {"), src.indexOf("};", src.indexOf("const discard = () => {")));
  assert.match(discard, /setFeeAccepted\(false\)/);
  assert.match(src.slice(src.indexOf("const gateAt"), src.indexOf("const recheckNow")), /feeAccepted/);
});

test("87(b), D39: Send works with 15 minutes left on the bridge-out and refuses inside 10", () => {
  const q = realQuote("zecSolana", DEPOSIT.toBase58());
  assert.equal(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: NOW + 45 * 60 * 1000 }), null, "15 minutes left");
  assert.match(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: NOW + 51 * 60 * 1000 })!, /too close to its deadline/, "9 minutes left");
});

test("87(a), D39: a USDC quote more than 1 % worse than Scope's ZEC price, or with no fresh price, is refused before it is shown", async () => {
  (ENV as unknown as { zecExitEnabled: boolean }).zecExitEnabled = true;
  const now = Date.parse("2026-11-29T18:08:16Z");
  const answer = (zatoshiOut: string) => async (url: string, init?: { body?: string }) => {
    if (url.includes("/v1/exit-readiness")) return new Response(JSON.stringify({ ready: true, blockedBy: null, reason: "" }), { status: 200 });
    const sent = JSON.parse(init!.body!);
    return new Response(
      JSON.stringify({
        quote: { amountIn: sent.amount, amountOut: zatoshiOut, minAmountOut: String(Math.floor(Number(zatoshiOut) * 0.99)), timeEstimate: 152, withdrawFee: "32000", refundFee: "2400" },
        quoteRequest: { ...sent, depositMode: "SIMPLE" },
        correlationId: "c",
        timestamp: new Date(now).toISOString(),
        signature: "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz",
      }),
      { status: 201 }
    );
  };
  const input = { origin: "usdcBase" as const, amount: "800000000", recipient: T1, wallet: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", forbidden: { addresses: [] }, dry: true };
  // the ZEC reserve's own limits (VERIFIED-SOLANA-FACTS: $400-$2,000, 1,000 bps, 240 s) and a TWAP at the price
  const limits = { heuristicLowUsd: 400, heuristicHighUsd: 2000, maxTwapDivergenceBps: 1000, maxAgeTwapS: 240 };
  const at = (ageS: number) => ({ priceUsd: 746.004, unixTimestamp: Math.floor(now / 1000) - ageS, twapUsd: 746.004, twapUnixTimestamp: Math.floor(now / 1000) - 30, ...limits });
  const fresh = async () => at(7);
  const deps = (zatoshiOut: string, zecPrice: unknown) => ({ fetchImpl: answer(zatoshiOut) as unknown as typeof fetch, now: () => now, zecPrice } as Parameters<typeof requestExitQuote>[1]);
  try {
    assert.equal((await requestExitQuote(input, deps("106640435", fresh))).kind, "quote", "an honest quote, 0.53 % under Scope");
    const low = await requestExitQuote(input, deps(String(Math.floor(106640435 * 0.98)), fresh));
    assert.ok(low.kind === "refused" && /worse than ZEC's market price/.test(low.reason) && /1 %/.test(low.reason), JSON.stringify(low));
    const stale = async () => at(181);
    assert.equal((await requestExitQuote(input, deps("106640435", stale))).kind, "refused", "a price older than 180 s");
    assert.equal((await requestExitQuote(input, deps("106640435", async () => null))).kind, "refused", "an unreadable price");
    assert.equal((await requestExitQuote(input, deps("106640435", undefined))).kind, "refused", "no price reader at all");
    assert.equal((await requestExitQuote(input, deps("106640435", async () => ({ ...at(0), priceUsd: NaN })))).kind, "refused", "a NaN price");
    const thrown = async () => {
      throw new Error("rpc down");
    };
    assert.equal((await requestExitQuote(input, deps("106640435", thrown))).kind, "refused", "a price read that throws");
  } finally {
    (ENV as unknown as { zecExitEnabled: boolean }).zecExitEnabled = false;
  }
});

test("87(a) review: a USDC quote that hides a lowball in its stated fee passes the price check, but not the fee line", () => {
  // half the ZEC moved into withdrawFee: the price before the fee looks fair, the fee is 50 % of the ZEC bought
  const q = realQuote("usdcBase", "0x00000000000000000000000000000000000dead1", { amountIn: "800000000", zatoshiOut: "53900000", minZatoshiOut: "53361000", withdrawFee: "53900000" });
  const refused = exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: NOW });
  assert.ok(refused && /50\.0 %/.test(refused), `the fee line names the fee: ${refused}`);
  assert.equal(exitSendRefusal({ quote: q, status: PENDING, worseUnacknowledged: false, nowMs: NOW, feeAccepted: true }), null, "the holder may still accept it (D39)");
});
