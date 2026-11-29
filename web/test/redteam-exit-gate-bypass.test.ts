/**
 * Red team 2026-11-28, verification of 0daa142 (Next up 96) — bypasses of the bridge-out's Send gate.
 *  A, A2 (RT-20261128-3, reopened): `answered` is set by ANY readable status, so PENDING → KNOWN_DEPOSIT_TX (or a
 *     terminal SUCCESS, re-polled on a tab refocus) → one unreadable read re-opens Send: a second full transfer.
 *  B (RT-20261128-4, reopened): the skew is measured once at read time against the wall clock, so a page clock set
 *     back after the read lets a send go after the bridge's deadline.
 *  C (RT-20261128-3, reopened; the -7 path): `runBaseExit` re-checks only the deadline after the sweep, never the
 *     404/mismatch latch, so a 404 that arrives during the sweep still gets the USDC transfer.
 * Passing = the attack fails. Fakes only (fake wallet, fake chain, node:test's Date mock); nothing leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { BASE_TOKENS, buildExitQuoteRequest, readExitQuote, type ExitQuote } from "@zyo/shared";
import { runBaseExit } from "../lib/exit";
import { CHAIN_ID } from "../lib/chain";
import type { RunContext } from "../lib/execute";
import type { WriteSpec } from "../lib/plan";
import { ERC20_ABI } from "../lib/abi/aave";

const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const OWNER = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D" as Address;
const DEPOSIT = "0x00000000000000000000000000000000000dead1";
const ACCOUNT = "0x1646587E543bC2f63137bAa86F8598E1274aED78" as Address;
const ROUTER = "0x2000000000000000000000000000000000000001" as Address;
const SIG = "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz";
const MIN = 60_000;
const T0 = Date.parse("2026-11-28T12:00:00Z");
const AMOUNT = "800000000";

/** A live Base quote read at T0, deadline T0+60 min, refunding to OWNER — read through the real shared reader. */
function liveQuote(): ExitQuote {
  const b = buildExitQuoteRequest({ origin: "usdcBase", amount: AMOUNT, recipient: DEST, wallet: OWNER, dry: false, nowMs: T0, forbidden: { addresses: [ACCOUNT] } });
  assert.ok(b.ok, "set-up: the request builds");
  const sent = b.body;
  const answer = {
    quote: { amountIn: sent.amount, amountOut: "99968000", minAmountOut: "98968320", timeEstimate: 135, refundFee: "1255", withdrawFee: "32000", depositAddress: DEPOSIT, deadline: new Date(T0 + 60 * MIN).toISOString() },
    quoteRequest: { ...sent, depositMode: "SIMPLE" },
    correlationId: "c1",
    timestamp: new Date(T0).toISOString(),
    signature: SIG,
  };
  const r = readExitQuote(201, answer, sent, T0, { addresses: [ACCOUNT] });
  assert.equal(r.kind, "quote", "set-up: an honest live quote is accepted");
  if (r.kind !== "quote") throw new Error("unreachable");
  return r.quote;
}

/** A fake Base wallet and chain: right network, gas affordable, USDC in the account and (after the sweep) the wallet. */
function fakeContext(onSweepReceipt: () => void) {
  const writes: WriteSpec[] = [];
  let n = 0;
  const ctx: RunContext = {
    owner: OWNER,
    ethPriceUsd: null,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    gas: { estimateGas: async () => 100_000n, getGasPrice: async () => 1_000_000n, getBalance: async () => 10n ** 18n },
    read: {
      readContract: async (args: { address: Address; functionName: string; args?: readonly unknown[] }) => {
        assert.equal(getAddress(args.address), getAddress(BASE_TOKENS.USDC.address), "only USDC balances are read");
        assert.equal(args.functionName, "balanceOf");
        return BigInt(AMOUNT); // the account before the sweep; the wallet after it
      },
    } as unknown as RunContext["read"],
    wallet: {
      chainId: CHAIN_ID,
      writeContract: async (spec: WriteSpec) => {
        writes.push(spec);
        n += 1;
        return `0x${n.toString(16).padStart(64, "0")}` as Hex;
      },
      signTypedData: async () => {
        throw new Error("no signature is asked for in the exit");
      },
      waitForReceipt: async (hash: Hex) => {
        if (BigInt(hash) === 1n) onSweepReceipt(); // the sweep: its prompt / receipt takes as long as the scene says
        return { status: "success" as const };
      },
    },
  };
  return { ctx, writes };
}

const isTransferToDeposit = (w: WriteSpec) => {
  if (getAddress(w.address) !== getAddress(BASE_TOKENS.USDC.address)) return false;
  const d = decodeFunctionData({ abi: ERC20_ABI, data: w.data });
  return d.functionName === "transfer" && getAddress((d.args as readonly [Address, bigint])[0]) === getAddress(DEPOSIT);
};

import { exitSendRefusal, exitDeadlineRefusal } from "../lib/exit";
import { readExitStatus, type ExitStatusRead } from "@zyo/shared";
const st = (s: string): ExitStatusRead => ({ kind: "status", status: s as any, sentence: "", updatedAt: "", originTxHashes: [], destinationTxHashes: [] });
const UNR: ExitStatusRead = { kind: "unreadable", reason: "x" };
// Re-issued 2026-11-28: `answered` left SendGate when item 87(c) was answered (an unreadable read never sends), so
// the scenes no longer pass it; each is unchanged otherwise (the bridge answered before, then one read failed).

test("A: the bridge reports a transfer (KNOWN_DEPOSIT_TX), then one unreadable read: Send must stay shut", () => {
  const q = liveQuote();
  const g = (status: ExitStatusRead) => exitSendRefusal({ quote: q, status, disowned: null, worseUnacknowledged: false, nowMs: T0 + MIN });
  assert.notEqual(g(st("KNOWN_DEPOSIT_TX")), null, "control: refused while the latest read reports a transfer");
  assert.notEqual(g(UNR), null, "bypass: one unreadable read after 'a transfer was seen' re-opens Send");
});
test("A2: SUCCESS (terminal; polling stops, but visibilitychange still ticks) then unreadable: Send must stay shut", () => {
  const q = liveQuote();
  assert.notEqual(exitSendRefusal({ quote: q, status: UNR, disowned: null, worseUnacknowledged: false, nowMs: T0 + MIN }), null);
});
test("B: page clock set back 60 min after the quote was read: Send must be shut 70 min after the bridge's T0", () => {
  const q = liveQuote(); // deadline T0+60
  const realNow = T0 + 70 * MIN, pageNow = realNow - 60 * MIN;
  // Re-issued 2026-11-28 by agreement (cursor owner and second session): the page's monotonic clock is the only witness
  // that 70 real minutes passed, so it is passed in; without it this input is an honest send at T0+10.
  assert.notEqual(exitDeadlineRefusal(q, pageNow, q.readAtMonoMs + 70 * MIN), null, "bypass: the skew is anchored only at read time");
});
test("C: a 404 (latched as disowned on the page) arrives during the sweep; the transfer must not be asked for", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const q = liveQuote();
  let disowned: string | null = null;
  const { ctx, writes } = fakeContext(() => {
    t.mock.timers.tick(2 * MIN);
    const s = readExitStatus(404, null, { origin: q.origin, depositAddress: q.depositAddress!, recipient: q.recipient, refundTo: q.refundTo, amountIn: q.amountIn, minZatoshiOut: q.minZatoshiOut, requestDeadline: q.requestDeadline });
    disowned = s.kind === "not-found" ? s.reason : null;
  });
  // Re-issued 2026-11-28 by agreement: the page's latch reaches the run through `recheck` (pinned below for the dashboard).
  try { await runBaseExit(ctx, ACCOUNT, ROUTER, q, () => {}, async () => disowned); } catch {}
  assert.ok(disowned, "set-up: the page latched the 404 mid-sweep");
  assert.notEqual(exitSendRefusal({ quote: q, status: null, disowned, worseUnacknowledged: false, nowMs: Date.now() }), null, "control: the page's gate now refuses");
  assert.equal(writes.filter(isTransferToDeposit).length, 0, "bypass: runBaseExit sends to the disowned address after the sweep");
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
test("C (pin, re-issued 2026-11-28): the dashboard hands the page's recheck to runBaseExit", () => {
  const src = readFileSync(join(__dirname, "..", "app", "dashboard", "page.tsx"), "utf8");
  assert.match(src, /runBaseExit\([^)]*\brecheck\b[^)]*\)/, "the Base exit runs without the page's last-moment gate");
});
