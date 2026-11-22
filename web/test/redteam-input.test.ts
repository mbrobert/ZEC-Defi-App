/**
 * Red team 2026-11-21 — inputs: amounts typed or pasted, look-alike token addresses, slippage, and the CoW
 * order the wallet is asked to sign. Passing = the attack fails.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { QuoteResults } from "@cowprotocol/cow-sdk";
import { BASE_TOKENS, CBZEC_ADDRESS, COUNTERFEIT_PREFIX, classifyCbZecAddress } from "@zyo/shared";
import { toAtomic } from "../lib/math";
import { SLIPPAGE_MAX_BPS, effectiveSlippageBps, spotOrderRefusal, spotSlippageRefusal, toSpotQuote } from "../lib/cow";

for (const [label, s] of [
  ["exponent form", "1e3"],
  ["negative", "-1"],
  ["thousands comma", "1,000"],
  ["Arabic-Indic digits", "١٢"],
  ["hex", "0x10"],
  ["two decimal points", "1.2.3"],
  ["embedded space", "1 000"],
  ["Infinity", "Infinity"],
] as const) {
  test(`attack: an amount typed as ${label} (${JSON.stringify(s)}) is read as some other number → refused`, () => {
    assert.throws(() => toAtomic(s, 8), RangeError);
  });
}

test("attack: a fullwidth digit (U+FF11) slips through a \\d check → refused", () => {
  assert.throws(() => toAtomic("１", 6), RangeError);
});

test("attack: a look-alike cbZEC (same prefix, same last four) passes as genuine → counterfeit", () => {
  const fake = (COUNTERFEIT_PREFIX + CBZEC_ADDRESS.slice(COUNTERFEIT_PREFIX.length, -5) + "0" + CBZEC_ADDRESS.slice(-4)).toLowerCase();
  assert.notEqual(fake, CBZEC_ADDRESS.toLowerCase());
  assert.equal(fake.length, 42);
  assert.equal(classifyCbZecAddress(fake), CBZEC_ADDRESS.toLowerCase().startsWith(COUNTERFEIT_PREFIX) ? "counterfeit" : "unrelated");
  assert.notEqual(classifyCbZecAddress(fake), "genuine");
});

test("attack: the genuine cbZEC pasted with a zero-width space or padding passes the paste check as genuine while pointing elsewhere → never 'genuine' unless the 42 characters are exactly the pin", () => {
  assert.equal(classifyCbZecAddress(CBZEC_ADDRESS.toUpperCase().replace("0X", "0x")), "genuine", "case is not identity");
  assert.equal(classifyCbZecAddress(CBZEC_ADDRESS + "​"), "invalid");
  assert.equal(classifyCbZecAddress(" " + CBZEC_ADDRESS), "invalid");
});

test("attack: a Cyrillic homoglyph in a cbZEC address → invalid, never genuine", () => {
  const i = CBZEC_ADDRESS.search(/[a-f]/i);
  const homo = CBZEC_ADDRESS.slice(0, i) + (CBZEC_ADDRESS[i]!.toLowerCase() === "a" ? "а" : "с") + CBZEC_ADDRESS.slice(i + 1);
  assert.equal(classifyCbZecAddress(homo), "invalid");
});

test("attack: the zero address or a non-string is offered as cbZEC → not genuine", () => {
  assert.notEqual(classifyCbZecAddress("0x0000000000000000000000000000000000000000"), "genuine");
  assert.equal(classifyCbZecAddress({ toString: () => CBZEC_ADDRESS }), "invalid");
});

for (const bad of [NaN, Infinity, 12.5, SLIPPAGE_MAX_BPS + 1, 9, 10_000]) {
  test(`attack (RT-3): slippage of ${bad} bps reaches the SDK → refused`, () => {
    assert.notEqual(spotSlippageRefusal(bad), null);
  });
}

// A CoW quote shaped like the SDK's output (sdk-trading getOrderToSign: feeAmount 0, sellAmount = the typed amount).
const OWNER = "0x1111111111111111111111111111111111111111";
const ATTACKER = "0xa77ac4e5a77ac4e5a77ac4e5a77ac4e5a77ac4e5";
const SELL_ATOMIC = 1_000_000_000n; // 1,000 USDC
function quote(order: Record<string, unknown> = {}, amounts: { expected?: bigint; min?: bigint } = {}) {
  const expected = amounts.expected ?? 300_000_000_000_000_000n;
  const min = amounts.min ?? (expected * 995n) / 1000n;
  const raw = {
    amountsAndCosts: {
      afterPartnerFees: { buyAmount: expected, sellAmount: SELL_ATOMIC },
      afterSlippage: { buyAmount: min, sellAmount: SELL_ATOMIC },
      costs: { networkFee: { amountInSellCurrency: 100_000n } },
    },
    suggestedSlippageBps: 50,
    orderToSign: {
      sellToken: BASE_TOKENS.USDC.address,
      buyToken: BASE_TOKENS.WETH.address,
      sellAmount: SELL_ATOMIC.toString(),
      buyAmount: min.toString(),
      receiver: OWNER,
      kind: "sell",
      feeAmount: "0",
      validTo: Math.floor(Date.now() / 1000) + 1800,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
      ...order,
    },
  } as unknown as QuoteResults;
  return toSpotQuote("USDC", "WETH", 1000, raw);
}

test("RT-3 control: an honest CoW order passes the check", () => {
  assert.equal(spotOrderRefusal(quote(), OWNER, SELL_ATOMIC), null);
  assert.equal(effectiveSlippageBps(quote().raw), 50);
});

test("attack (RT-3): a compromised quote API sets the order's receiver to the attacker → refused", () => {
  assert.match(spotOrderRefusal(quote({ receiver: ATTACKER }), OWNER, SELL_ATOMIC)!, /not your wallet/);
});

test("attack (RT-3): the order buys a token other than the one chosen (a counterfeit) → refused", () => {
  assert.match(spotOrderRefusal(quote({ buyToken: ATTACKER }), OWNER, SELL_ATOMIC)!, /pinned WETH/);
  assert.match(spotOrderRefusal(quote({ sellToken: BASE_TOKENS.cbBTC.address }), OWNER, SELL_ATOMIC)!, /pinned USDC/);
});

test("attack (RT-3): the order sells more than was typed (amount or a fee on top) → refused", () => {
  assert.notEqual(spotOrderRefusal(quote({ sellAmount: (SELL_ATOMIC + 1n).toString() }), OWNER, SELL_ATOMIC), null);
  assert.notEqual(spotOrderRefusal(quote({ feeAmount: "1" }), OWNER, SELL_ATOMIC), null);
});

test("attack (RT-3): the signed minimum is below the minimum shown → refused", () => {
  assert.match(spotOrderRefusal(quote({ buyAmount: "1" }), OWNER, SELL_ATOMIC)!, /below the minimum shown/);
});

test("attack (RT-3): the order pulls through Balancer vault allowances instead of the wallet's ERC-20 balance → refused", () => {
  assert.match(spotOrderRefusal(quote({ sellTokenBalance: "external" }), OWNER, SELL_ATOMIC)!, /Balancer vault/);
});

test("attack (RT-3): the quote API 'suggests' 50 % slippage while the page only bounds typed slippage → refused on the order's own amounts", () => {
  const q = quote({}, { expected: 1_000_000n, min: 500_000n });
  assert.equal(effectiveSlippageBps(q.raw), 5000);
  assert.equal(q.slippageBps, 5000, "the label shows the slippage the order carries, not CoW's suggestion");
  assert.match(spotOrderRefusal(q, OWNER, SELL_ATOMIC)!, /slippage/);
});
