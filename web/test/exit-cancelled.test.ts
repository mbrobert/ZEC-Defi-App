/**
 * Review of Next up 152: a Base exit transfer the wallet cancelled (or replaced) at its nonce after it was submitted
 * never ran. viem resolves it with the replacement's receipt and says so only through onReplaced; guardedWrite now
 * reports it as failed with `notRun`, and runBaseExit throws `exitCancelled` — so ZecExitStep stops showing
 * "Sent: <hash>" beside "did nothing", while keeping Send shut for this address. Fakes only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, type Hex } from "viem";
import { buildExitQuoteRequest, readExitQuote, type ExitQuote } from "@zyo/shared";
import * as exit from "../lib/exit";
import { CHAIN_ID } from "../lib/chain";
import type { RunContext } from "../lib/execute";

const DEST = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
const OWNER = "0x2527D02599Ba641c19FEa793cD0F167589a0f10D" as Address;
const DEPOSIT = "0x00000000000000000000000000000000000dead1";
const ROUTER = "0x2000000000000000000000000000000000000001" as Address;
const SIG = "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz";
const AMOUNT = "800000000";

function liveQuote(): ExitQuote {
  const now = Date.now();
  const b = buildExitQuoteRequest({ origin: "usdcBase", amount: AMOUNT, recipient: DEST, wallet: OWNER, dry: false, nowMs: now });
  assert.ok(b.ok);
  const answer = {
    quote: { amountIn: AMOUNT, amountOut: "99968000", minAmountOut: "98968320", timeEstimate: 135, refundFee: "1255", withdrawFee: "32000", depositAddress: DEPOSIT, deadline: new Date(now + 90 * 60_000).toISOString() },
    quoteRequest: { ...b.body, depositMode: "SIMPLE" },
    correlationId: "c1",
    timestamp: new Date(now).toISOString(),
    signature: SIG,
  };
  const r = readExitQuote(201, answer, b.body, now, { addresses: [] });
  assert.equal(r.kind, "quote");
  if (r.kind !== "quote") throw new Error("unreachable");
  return r.quote;
}

const HASH = ("0x" + "33".repeat(32)) as Hex;

function context(replaced?: "cancelled" | "replaced" | "repriced") {
  const ctx: RunContext = {
    owner: OWNER,
    ethPriceUsd: null,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    gas: { estimateGas: async () => 100_000n, getGasPrice: async () => 1_000_000n, getBalance: async () => 10n ** 18n },
    read: { readContract: async () => BigInt(AMOUNT) } as unknown as RunContext["read"],
    wallet: {
      chainId: CHAIN_ID,
      writeContract: async () => HASH,
      signTypedData: async () => {
        throw new Error("no signature is asked for in the exit");
      },
      waitForReceipt: async () => (replaced ? { status: "success" as const, replaced } : { status: "success" as const }),
    },
  };
  return ctx;
}

test("review of 152: a cancelled exit transfer is reported as never run (exitCancelled), not as maybe-sent", async () => {
  for (const r of ["cancelled", "replaced"] as const) {
    const submitted: string[] = [];
    let err: unknown;
    await exit.runBaseExit(context(r), null, ROUTER, liveQuote(), (h) => submitted.push(h)).catch((e: unknown) => (err = e));
    assert.deepEqual(submitted, [HASH], "it was submitted first");
    assert.equal(exit.exitSendCancelled(err), r);
    assert.equal(exit.exitSendMayHaveGone(err), false);
    // Only a cancel (a 0-value self-send) proves nothing went out; viem's "replaced" is any other transaction there.
    if (r === "cancelled") assert.match((err as Error).message, /Your wallet cancelled this transaction.*Nothing went to the bridge/);
    else {
      assert.match((err as Error).message, /Your wallet replaced this transaction.*cannot tell what that transaction did/);
      assert.doesNotMatch((err as Error).message, /Nothing went to the bridge|in your own wallet/);
    }
  }
});

test("review of 152 control: a sped-up (repriced) transfer is the transfer — it resolves with its hash", async () => {
  assert.equal(await exit.runBaseExit(context("repriced"), null, ROUTER, liveQuote(), () => {}), HASH);
  assert.equal(await exit.runBaseExit(context(), null, ROUTER, liveQuote(), () => {}), HASH);
});

test("review of 152: ZecExitStep drops 'Sent' for a cancelled transfer and keeps Send shut", () => {
  const src = readFileSync(join(__dirname, "..", "components", "ZecExitStep.tsx"), "utf8");
  const branch = src.slice(src.indexOf("const notRun = exitSendCancelled(e);"), src.indexOf("if (exitSendMayHaveGone(e))"));
  assert.equal((branch.match(/fateUnknown = true;/g) ?? []).length, 2, "the latch stays shut in both cases");
  assert.match(branch, /if \(notRun === "cancelled"\) \{[\s\S]*setMaybeSent\("Your wallet cancelled the transfer, so nothing went to the bridge\./);
  assert.match(branch, /else if \(notRun === "replaced"\) \{[\s\S]*setMaybeSent\("Another transaction from your wallet took this transfer's place, and this page cannot tell what it did\./);
});
