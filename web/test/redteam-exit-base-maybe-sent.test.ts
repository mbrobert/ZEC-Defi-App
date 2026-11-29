/**
 * Red team RT-20261128-61 (Suspected → proved here) — the Base half of the bridge-out has no "maybe sent" latch.
 *
 * `runBaseExit` sends the USDC transfer through `guardedWrite` → `ctx.wallet.writeContract`. A wallet call that throws
 * AFTER the wallet broadcast (a WalletConnect request timing out while the phone wallet sends) reaches ZecExitStep
 * with nothing to say the transfer may be out, so Send is released and a second click sends a second full transfer.
 * Passing = the attack fails: such an error is recognised as "may have gone" (`exitSendMayHaveGone`), while a
 * wallet refusal (4001) is not. Fakes only; nothing leaves the process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { type Address, type Hex } from "viem";
import { buildExitQuoteRequest, readExitQuote, type ExitQuote } from "@zyo/shared";
import * as exit from "../lib/exit";
import { CHAIN_ID } from "../lib/chain";
import type { RunContext } from "../lib/execute";
import type { WriteSpec } from "../lib/plan";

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

/** The wallet's transfer call throws `thrown` after recording it (the request went out; its answer did not come back). */
function context(thrown: unknown) {
  const writes: WriteSpec[] = [];
  const ctx: RunContext = {
    owner: OWNER,
    ethPriceUsd: null,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    gas: { estimateGas: async () => 100_000n, getGasPrice: async () => 1_000_000n, getBalance: async () => 10n ** 18n },
    read: { readContract: async () => BigInt(AMOUNT) } as unknown as RunContext["read"],
    wallet: {
      chainId: CHAIN_ID,
      writeContract: async (spec: WriteSpec) => {
        writes.push(spec);
        throw thrown;
      },
      signTypedData: async () => {
        throw new Error("no signature is asked for in the exit");
      },
      waitForReceipt: async () => ({ status: "success" as const }),
    },
  };
  return { ctx, writes };
}

const mayHaveGone = (e: unknown): boolean => {
  const f = (exit as Record<string, unknown>).exitSendMayHaveGone;
  return typeof f === "function" ? Boolean((f as (e: unknown) => boolean)(e)) : false;
};

test("attack (RT-20261128-61): the wallet's transfer call times out after broadcasting — the error must say it may be out", async () => {
  const { ctx, writes } = context(new Error("Request expired. Please try again."));
  let err: unknown = null;
  await exit.runBaseExit(ctx, null, ROUTER, liveQuote()).catch((e: unknown) => (err = e));
  assert.equal(writes.length, 1, "set-up: the transfer was handed to the wallet");
  assert.ok(err, "set-up: the run rejected");
  assert.equal(mayHaveGone(err), true, "Send would be released for a transfer that may already be out");
});

test("control: a wallet refusal (EIP-1193 4001, as viem wraps it) is not 'may have gone'", async () => {
  const refusal = Object.assign(new Error("User rejected the request."), { name: "UserRejectedRequestError", code: 4001 });
  const wrapped = Object.assign(new Error("The user rejected the request."), { name: "ContractFunctionExecutionError", cause: refusal });
  for (const thrown of [refusal, wrapped]) {
    const { ctx } = context(thrown);
    let err: unknown = null;
    await exit.runBaseExit(ctx, null, ROUTER, liveQuote()).catch((e: unknown) => (err = e));
    assert.ok(err);
    assert.equal(mayHaveGone(err), false, "a refusal sent nothing; Send may come back");
  }
});
