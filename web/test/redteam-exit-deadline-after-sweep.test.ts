/**
 * Red team RT-20261128-7 (Low) — Door 1's Base send checks the deposit deadline once, before an unbounded wait.
 *
 * `runBaseExit` (web/lib/exit.ts) runs `exitDeadlineRefusal` once (before step 1), then — when USDC sits in the
 * holder's OilskinAccount — sweeps it to the wallet through `guardedWrite`, which waits on the wallet prompt and on
 * the receipt with no time limit, and then sends the USDC transfer to the deposit address (step 2) without measuring
 * the deadline again. A holder who leaves the sweep prompt open (or a slow receipt) for longer than the quote's
 * window has their USDC transferred to an address the bridge no longer watches.
 * What this proves: with a fake wallet whose sweep receipt arrives 61 minutes after a quote with a 60-minute deadline,
 * today's code still asks the wallet for the transfer. Passing = the attack fails: only the sweep is written, and
 * `runBaseExit` rejects. The clock is node:test's mock of Date; the wallet and chain are fakes; Door 1's flag is not
 * read by `runBaseExit`, so nothing here needs it, and nothing leaves the process.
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

test("control: a sweep that confirms in a minute is followed by the one transfer of exactly amountIn to the deposit address", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const q = liveQuote();
  const { ctx, writes } = fakeContext(() => t.mock.timers.tick(1 * MIN));
  const submitted: string[] = [];
  const hash = await runBaseExit(ctx, ACCOUNT, ROUTER, q, (id) => submitted.push(id));
  assert.equal(writes.length, 2, "sweep, then transfer");
  assert.equal(getAddress(writes[0]!.address), getAddress(ACCOUNT), "step 1 is the account's sweep");
  assert.ok(isTransferToDeposit(writes[1]!), "step 2 is the USDC transfer to the deposit address");
  assert.deepEqual(submitted, [hash]);
});

test("attack (RT-20261128-7): the sweep's prompt and receipt take 61 minutes; the deadline passes in the wait, and the transfer is still sent", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const q = liveQuote();
  assert.equal(Date.parse(q.depositDeadline!), T0 + 60 * MIN, "set-up: the address is watched until T0+60 min");
  const { ctx, writes } = fakeContext(() => t.mock.timers.tick(61 * MIN));
  const submitted: string[] = [];
  let outcome: "resolved" | "rejected" = "resolved";
  try {
    await runBaseExit(ctx, ACCOUNT, ROUTER, q, (id) => submitted.push(id));
  } catch {
    outcome = "rejected";
  }
  assert.equal(writes.filter(isTransferToDeposit).length, 0, "no USDC may go to a deposit address the bridge stopped watching");
  assert.equal(writes.length, 1, "only the sweep (to the holder's own wallet) is written");
  assert.deepEqual(submitted, []);
  assert.equal(outcome, "rejected", "runBaseExit must stop with a sentence, not report a send");
});
