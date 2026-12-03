/**
 * RT-20261129-7: the bridge-out offered Send while 10 minutes were left before the deadline, ignoring the bridge's own
 * time estimate for the swap; and once the wallet was asked, nothing bounded how long its prompt could be held (a
 * plain token transfer has no deadline), so a late approval landed after the deposit deadline. Send now needs the
 * least window PLUS the bridge's `timeEstimateS`, at the read and at the click, and the page names the approve-by
 * time beside the button.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_MIN_DEPOSIT_WINDOW_MS, buildExitQuoteRequest, exitApproveByMs, exitSendWindowMs, readExitQuote, type ExitQuote } from "@zyo/shared";
import { exitDeadlineRefusal } from "../lib/exit";

const NOW = Date.parse("2026-11-29T18:08:16Z");
const MIN = 60_000;
const q = (leftMs: number, timeEstimateS: number): ExitQuote =>
  ({
    dry: false, origin: "usdcBase", amountIn: "800000000", zatoshiOut: "106640435", minZatoshiOut: "105574030", timeEstimateS, withdrawFee: "32000", refundFee: "2400",
    depositAddress: "0x00000000000000000000000000000000000dead1", depositDeadline: new Date(NOW + leftMs).toISOString(), requestDeadline: new Date(NOW + 2 * 3600e3).toISOString(),
    refundTo: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", recipient: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", correlationId: "c", signature: "ed25519:x", quoteTimestamp: new Date(NOW).toISOString(), readAtMs: NOW, readAtMonoMs: NaN, verifiedIn: "x",
  }) as ExitQuote;

test("the red team's reading: 10:30 left with the bridge estimating 152 s is no longer offered", () => {
  assert.notEqual(exitDeadlineRefusal(q(10.5 * MIN, 152), NOW), null);
  assert.equal(exitDeadlineRefusal(q(10 * MIN + 152_000, 152), NOW), null, "exactly the window plus the estimate");
  assert.notEqual(exitDeadlineRefusal(q(10 * MIN + 151_000, 152), NOW), null);
  assert.equal(exitDeadlineRefusal(q(13 * MIN, 152), NOW), null);
});

test("an estimate that is not a finite, non-negative number refuses", () => {
  for (const t of [NaN, -1, Infinity]) assert.notEqual(exitDeadlineRefusal(q(60 * MIN, t), NOW), null, String(t));
  assert.ok(Number.isNaN(exitSendWindowMs({ timeEstimateS: NaN })));
});

test("the approve-by time is the earlier deadline less the window and the estimate", () => {
  const x = q(60 * MIN, 152);
  assert.equal(exitApproveByMs(x), NOW + 60 * MIN - EXIT_MIN_DEPOSIT_WINDOW_MS - 152_000);
  assert.equal(exitApproveByMs({ ...x, requestDeadline: new Date(NOW + 30 * MIN).toISOString() }), NOW + 30 * MIN - EXIT_MIN_DEPOSIT_WINDOW_MS - 152_000, "the refund deadline when earlier");
});

test("the quote reader refuses a deposit address with less than the window plus the estimate left", () => {
  const built = buildExitQuoteRequest({ origin: "usdcBase", amount: "800000000", recipient: "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", wallet: "0x2527D02599Ba641c19FEa793cD0F167589a0f10D", dry: false, nowMs: NOW });
  assert.ok(built.ok);
  const sent = built.body;
  const body = (leftMs: number) => ({
    quote: { amountIn: "800000000", amountOut: "106640435", minAmountOut: "105574030", timeEstimate: 152, withdrawFee: "32000", refundFee: "2400", depositAddress: "0x00000000000000000000000000000000000dead1", deadline: new Date(NOW + leftMs).toISOString() },
    quoteRequest: { ...sent, depositMode: "SIMPLE" },
    correlationId: "c",
    timestamp: new Date(NOW).toISOString(),
    signature: "ed25519:4ih4PemySdqoBgMGWqbye1krNcjAyohkz3XpCU8CkK4ALpkVji2QsjwTLbPrdiw9zSaSJ9haa5W7BuPfYpUNmNWz",
  });
  const read = (leftMs: number) => readExitQuote(201, body(leftMs), sent, NOW, { addresses: [] }, NOW);
  assert.equal(read(13 * MIN).kind, "quote", "control");
  assert.equal(read(11 * MIN).kind, "unreadable", "11 minutes left, 152 s estimate: not shown");
});

test("the page names the approve-by time beside Send and while the wallet is asked", () => {
  const src = readFileSync(join(__dirname, "..", "components", "ZecExitStep.tsx"), "utf8");
  assert.match(src, /const approveBy = issued \? exitApproveByMs\(issued\) : NaN;/);
  assert.match(src, /data-testid="zec-exit-approve-by"/);
  assert.match(src, /Approve in your wallet before \$\{/);
});
