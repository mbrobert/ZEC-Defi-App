/**
 * Spot via CoW Protocol (MEV-protected batch auctions). Flow: quote → the
 * user signs an EIP-712 order in their wallet → order posted to the CoW
 * order book → status polled. Oilskin never touches the tokens: the order is
 * settled by a solver against the user's own balance through the
 * GPv2VaultRelayer allowance.
 *
 * The vault-relayer address is PINNED (VERIFIED-BASE-FACTS Addendum 19 §6, shared
 * `COW_PROTOCOL.vaultRelayer`) and cross-checked against settlement.vaultRelayer()
 * before every use; see `readVaultRelayer`.
 */
import type { Address } from "viem";
import { OrderKind, SupportedChainId, TradingSdk, type QuoteResults } from "@cowprotocol/cow-sdk";
import { ViemAdapter } from "@cowprotocol/sdk-viem-adapter";
import { COW_PROTOCOL, type TokenSymbol } from "@zyo/shared";
import { BASE_TOKENS, CHAIN_ID } from "./chain";
import { COW_SETTLEMENT_ABI, ERC20_ABI } from "./abi/aave";
import { fromAtomic } from "./math";
import { ENV } from "./env";
import { collateralPriceUsd, type MarketRead, type ReadClient } from "./reads";

/** Structural client type so wagmi's chain-specialised clients pass to the CoW adapter without casts. */
type AnyClient = object;

/** CoW Protocol's SDK and settlement are Base mainnet only; a Sepolia build shows spot as unavailable (lib/chain.ts, slice 6). */
export const COW_SUPPORTED = (SupportedChainId.BASE as number) === CHAIN_ID;

/** Slippage the user may set in Advanced mode, bps of price. Beyond MAX the page refuses to sign; Simple mode uses CoW's suggestion only. */
export const SLIPPAGE_MIN_BPS = 10;
export const SLIPPAGE_WARN_BPS = 100;
export const SLIPPAGE_MAX_BPS = 300;

export type SpotToken = Extract<TokenSymbol, "USDC" | "WETH" | "cbBTC" | "cbZEC">;
// cbZEC first after USDC (`docs/MASTER-PLAN.md` D14); both spot dropdowns list in this order.
export const SPOT_TOKENS: readonly SpotToken[] = ["USDC", "cbZEC", "cbBTC", "WETH"];

export interface SpotQuote {
  sell: SpotToken;
  buy: SpotToken;
  sellAmount: number;
  /** Expected buy amount after network costs and protocol fees, before slippage. */
  expectedBuy: number;
  /** Minimum buy amount the order guarantees (after the slippage tolerance). */
  minBuy: number;
  /** Solver network cost, in the sell token. */
  networkCostSell: number;
  slippageBps: number;
  /** Seconds until the order expires unfilled (nothing spent). */
  validForSeconds: number;
  quotedAt: string;
  raw: QuoteResults;
}

export function makeTradingSdk(publicClient: AnyClient, walletClient?: AnyClient): TradingSdk {
  if (!COW_SUPPORTED) throw new Error(`CoW Protocol spot is Base mainnet only — this build is on chain ${CHAIN_ID}`);
  const adapter = new ViemAdapter({ provider: publicClient as never, walletClient: walletClient as never });
  return new TradingSdk({ chainId: SupportedChainId.BASE, appCode: ENV.cowAppCode }, { enableLogging: false }, adapter);
}

export function toSpotQuote(sell: SpotToken, buy: SpotToken, sellAmount: number, q: QuoteResults): SpotQuote {
  const buyDec = BASE_TOKENS[buy].decimals;
  const sellDec = BASE_TOKENS[sell].decimals;
  const a = q.amountsAndCosts;
  return {
    sell,
    buy,
    sellAmount,
    expectedBuy: fromAtomic(BigInt(a.afterPartnerFees.buyAmount), buyDec),
    minBuy: fromAtomic(BigInt(a.afterSlippage.buyAmount), buyDec),
    networkCostSell: fromAtomic(BigInt(a.costs.networkFee.amountInSellCurrency), sellDec),
    // What the order carries, not what CoW suggested (they differ once a slippage is typed): RT-3.
    slippageBps: Number.isFinite(effectiveSlippageBps(q)) ? effectiveSlippageBps(q) : q.suggestedSlippageBps,
    validForSeconds: Math.max(0, Number(q.orderToSign.validTo) - Math.floor(Date.now() / 1000)),
    quotedAt: new Date().toISOString(),
    raw: q,
  };
}

export async function getSpotQuote(sdk: TradingSdk, owner: Address, sell: SpotToken, buy: SpotToken, sellAmountAtomic: bigint, slippageBps?: number) {
  const { quoteResults, postSwapOrderFromQuote } = await sdk.getQuote({
    kind: OrderKind.SELL,
    owner,
    sellToken: BASE_TOKENS[sell].address,
    sellTokenDecimals: BASE_TOKENS[sell].decimals,
    buyToken: BASE_TOKENS[buy].address,
    buyTokenDecimals: BASE_TOKENS[buy].decimals,
    amount: sellAmountAtomic.toString(),
    ...(slippageBps !== undefined ? { slippageBps } : {}),
  });
  return { quote: toSpotQuote(sell, buy, fromAtomic(sellAmountAtomic, BASE_TOKENS[sell].decimals), quoteResults), post: postSwapOrderFromQuote };
}

/**
 * The spender CoW orders need an allowance for: the PINNED relayer, and only when the chain agrees with it.
 * The live read is a cross-check, not the source — a spender taken from the RPC is a spender the RPC chooses
 * (AUDIT-2026-11-22 RT-6). Null when the read fails or names anything else, and the page then offers no approve.
 */
export async function readVaultRelayer(client: ReadClient): Promise<Address | null> {
  try {
    const live = (await client.readContract({ address: COW_PROTOCOL.settlement, abi: COW_SETTLEMENT_ABI, functionName: "vaultRelayer" })) as Address;
    return typeof live === "string" && live.toLowerCase() === COW_PROTOCOL.vaultRelayer.toLowerCase() ? (COW_PROTOCOL.vaultRelayer as Address) : null;
  } catch {
    return null;
  }
}

export async function readAllowance(client: ReadClient, token: SpotToken, owner: Address, spender: Address): Promise<bigint> {
  return (await client.readContract({ address: BASE_TOKENS[token].address, abi: ERC20_ABI, functionName: "allowance", args: [owner, spender] })) as bigint;
}

export type SpotOrderStatus = "open" | "fulfilled" | "cancelled" | "expired" | "presignaturePending" | "unknown";

export async function readOrderStatus(sdk: TradingSdk, orderUid: string): Promise<{ status: SpotOrderStatus; executedBuy?: string }> {
  const o = await sdk.getOrder({ orderUid });
  return { status: (o.status as SpotOrderStatus) ?? "unknown", executedBuy: o.executedBuyAmount };
}

/**
 * The slippage the user typed, judged before it reaches the SDK (red-team 2026-11-21, RT-3). `null` = CoW's own
 * suggestion, judged on the quote instead (`spotOrderRefusal`). Anything that is not a finite whole number of
 * basis points inside [MIN, MAX] is refused — "1.2.3" used to become NaN, and NaN passed both bounds.
 */
export function spotSlippageRefusal(userBps: number | null): string | null {
  if (userBps === null) return null;
  if (!Number.isFinite(userBps) || !Number.isInteger(userBps)) return "That slippage is not a number this page can use. Type a percentage such as 0.5.";
  if (userBps < SLIPPAGE_MIN_BPS) return `Slippage under ${SLIPPAGE_MIN_BPS / 100}% will usually leave the order unfilled.`;
  if (userBps > SLIPPAGE_MAX_BPS) return `Slippage above ${SLIPPAGE_MAX_BPS / 100}% is refused here.`;
  return null;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * The order the wallet is about to sign, checked against what the page shows (red-team 2026-11-21, RT-3). The
 * quote comes from a third party (the CoW API through its SDK); the page re-derives nothing from it without
 * checking: the tokens are the pinned ones, the proceeds go to the signer, the order sells no more than was
 * typed, its minimum is not below the minimum shown, the slippage CoW suggested is inside the same ceiling a
 * typed one is held to, and balances move as plain ERC-20 (not through Balancer vault allowances). Returns
 * the reason to refuse, or null.
 */
export function spotOrderRefusal(q: SpotQuote, owner: string, sellAtomic: bigint): string | null {
  const o = (q.raw as { orderToSign?: Record<string, unknown> } | undefined)?.orderToSign;
  if (!o) return "The quote carries no order to sign.";
  const eq = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
  if (!eq(o.sellToken, BASE_TOKENS[q.sell].address)) return `The order sells a token that is not the pinned ${q.sell}. Nothing was signed.`;
  if (!eq(o.buyToken, BASE_TOKENS[q.buy].address)) return `The order buys a token that is not the pinned ${q.buy}. Nothing was signed.`;
  if (!(o.receiver === undefined || o.receiver === null || eq(o.receiver, owner) || eq(o.receiver, ZERO_ADDRESS))) return "The order would send the proceeds to an address that is not your wallet. Nothing was signed.";
  if (o.kind !== undefined && o.kind !== "sell") return "The order is not a sell order. Nothing was signed.";
  for (const k of ["sellTokenBalance", "buyTokenBalance"] as const) {
    if (o[k] !== undefined && o[k] !== "erc20") return "The order would move balances through the Balancer vault rather than your wallet's own balance. Nothing was signed.";
  }
  let sell: bigint, fee: bigint, buy: bigint, shownMin: bigint;
  try {
    sell = BigInt(String(o.sellAmount));
    fee = o.feeAmount === undefined ? 0n : BigInt(String(o.feeAmount));
    buy = BigInt(String(o.buyAmount));
    shownMin = BigInt(String(q.raw.amountsAndCosts.afterSlippage.buyAmount));
  } catch {
    return "The order's amounts cannot be read. Nothing was signed.";
  }
  if (sell <= 0n || fee < 0n || sell + fee > sellAtomic) return "The order would sell more than the amount you typed. Nothing was signed.";
  if (buy < shownMin) return "The order's minimum is below the minimum shown. Nothing was signed.";
  const slip = effectiveSlippageBps(q.raw);
  if (!Number.isFinite(slip) || slip > SLIPPAGE_MAX_BPS) return `The order's slippage is above ${SLIPPAGE_MAX_BPS / 100}%, which this page refuses. Set one yourself in Advanced mode.`;
  return null;
}

/**
 * The page's own USD price for a spot token, independent of CoW (RT-20261124-20): Aave's oracle for USDC, WETH and
 * cbBTC, and Chainlink ZEC/USD for cbZEC (the dashboard's `collateralPriceUsd`; it prices ZEC, not cbZEC). NaN when
 * the market was not read live from the chain (a snapshot or demo price checks nothing) or the token is unpriced.
 */
export function spotReferenceUsd(market: MarketRead, t: SpotToken): number {
  if (market.source !== "live") return NaN;
  const p = t === "USDC" ? market.reserves.USDC?.priceUsd : collateralPriceUsd(market, t);
  return typeof p === "number" && Number.isFinite(p) && p > 0 ? p : NaN;
}

/**
 * The order's signed minimum checked against the page's own prices, not the CoW quote it came with (RT-20261124-20):
 * the typed sell amount valued at `spotReferenceUsd` buys `fair` of the buy token, and the signed `buyAmount` may be at
 * most `SLIPPAGE_MAX_BPS` (the ceiling a typed slippage is held to) below it, network cost and fees included. A token
 * the page cannot price refuses. Returns the reason to refuse, or null.
 */
export function spotPriceRefusal(q: SpotQuote, market: MarketRead, sellAtomic: bigint): string | null {
  const sellUsd = spotReferenceUsd(market, q.sell);
  const buyUsd = spotReferenceUsd(market, q.buy);
  if (!Number.isFinite(sellUsd) || !Number.isFinite(buyUsd)) {
    return `This page could not read its own price for ${q.sell} and ${q.buy} just now, so CoW's quote cannot be checked against the market. Nothing was signed. Try again in a minute.`;
  }
  const o = (q.raw as { orderToSign?: Record<string, unknown> } | undefined)?.orderToSign;
  let buy: bigint;
  try {
    buy = BigInt(String(o?.buyAmount));
  } catch {
    return "The order's amounts cannot be read. Nothing was signed.";
  }
  const fair = (fromAtomic(sellAtomic, BASE_TOKENS[q.sell].decimals) * sellUsd) / buyUsd;
  const min = fromAtomic(buy, BASE_TOKENS[q.buy].decimals);
  if (!(fair > 0) || !Number.isFinite(min)) return "The order's amounts cannot be read. Nothing was signed.";
  const underBps = (1 - min / fair) * 10_000;
  if (underBps > SLIPPAGE_MAX_BPS) {
    return `The order's minimum is ${(underBps / 100).toFixed(2)} % below the market price this page reads (${q.buy} at ${spotUsdText(buyUsd)}), and this page refuses more than ${SLIPPAGE_MAX_BPS / 100} % with costs included. Nothing was signed. Try a lower slippage in Advanced mode, a larger amount, or ask again in a minute.`;
  }
  return null;
}

function spotUsdText(usd: number): string {
  return `$${usd.toLocaleString("en-US", { maximumFractionDigits: usd < 10 ? 4 : 2 })}`;
}

/**
 * The slippage the order actually carries, read off its own amounts (expected buy after fees against the
 * signed minimum), rounded up. The SDK's `suggestedSlippageBps` is CoW's suggestion, not necessarily what was
 * applied — a typed slippage replaces it — so the label and the check both use this. NaN when unreadable.
 */
export function effectiveSlippageBps(raw: QuoteResults): number {
  try {
    const before = BigInt(String(raw.amountsAndCosts.afterPartnerFees.buyAmount));
    const after = BigInt(String(raw.amountsAndCosts.afterSlippage.buyAmount));
    if (before <= 0n || after < 0n || after > before) return NaN;
    return Number(((before - after) * 10_000n + before - 1n) / before);
  } catch {
    return NaN;
  }
}
