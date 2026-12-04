/**
 * Door 1 in the web app — the bridge-out (MASTER-PLAN Next up 20, scoped by item 4): a coin the holder holds in
 * their OWN wallet goes out as native ZEC to a transparent Zcash address they control, through NEAR Intents' 1Click.
 * From Solana, after the close: Solana ZEC (the holder's own coin leaving) or Solana USDC. From Base, after a
 * finished unwind and a sweep to the wallet: USDC on Base, which BUYS ZEC (a sale of USDC). SHIPPED DARK.
 *
 * Two locks, as for the entry (`lib/entry.ts`), and no quote is asked of the bridge until both are open:
 *
 * 1. `NEXT_PUBLIC_ZEC_EXIT_ENABLED` — the operator's switch, checked here. While it is off nothing renders and no
 *    request leaves the browser, not even to Oilskin's own service.
 * 2. A `docs/VERIFIED-ZEC-ROUTES-<date>.md` carrying Door 1's readiness line — the precondition, checked by the
 *    yield service (`/v1/exit-readiness`). Anything but an HTTP 200 with an exact `ready: true` is a refusal.
 *
 * THE BROWSER ASKS THE BRIDGE ITSELF (the founder's choice, 2026-11-23): Oilskin's service never sees the holder's
 * addresses together and never hands out a deposit address. The answer is read by `readExitQuote` (`@zyo/shared`),
 * which refuses a quote for another amount or address and a deposit address that is a token, the holder's own
 * wallet or token account, or their Oilskin account.
 *
 * Oilskin never holds the coin and never signs (`CLAUDE.md` rule 1): the holder's own wallet sends exactly the
 * quote's `amountIn`, in one transfer, to a deposit address shown in full — and 1Click's terms (§4.1(h)) need the
 * holder's wallet to be the sender, which is why the refund address is always that wallet.
 */
import {
  BASE_TOKENS,
  exitSendWindowMs,
  EXIT_PRICE_BAND_BPS,
  EXIT_PRICE_MAX_AGE_S,
  buildExitQuoteRequest,
  exitQuoteDeliveredGapBps,
  exitQuotePriceGapBps,
  exitFeeAboveLine,
  formatZatoshi,
  oneClickBridgeNowMs,
  oneClickSendByMs,
  readExitQuote,
  readExitStatus,
  zecExitReadiness,
  type ExitDepositForbidden,
  type ExitOrigin,
  type ExitQuote,
  type ExitQuoteRead,
  type ExitStatusRead,
  type ZecExitReadiness,
} from "@zyo/shared";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { ENV } from "@/lib/env";
import { ENTRY_FETCH_TIMEOUT_MS, ONECLICK_ORIGIN } from "@/lib/entry";
import { ACCOUNT_ABI, ROUTER_ABI } from "@/lib/abi/oilskin";
import { peripheralCall, type WriteSpec } from "@/lib/plan";
import { ERC20_ABI } from "@/lib/abi/aave";
import { guardedWrite, type Emit, type RunContext } from "@/lib/execute";
import type { ScopeCheckedPrice } from "@/lib/solana/reads";

/**
 * Kamino's Scope ZEC price, its TWAP and the ZEC reserve's own price limits, as the page reads them from the chain
 * (`readZecScopeCheckedPrice`, web/lib/solana/reads.ts), or null when unreadable. RT-20261129-6: the price alone is not
 * trusted; `exitReferenceUsd` applies Kamino's checks to it first.
 */
export type ZecPriceRead = ScopeCheckedPrice | null;
type Deps = { fetchImpl?: typeof fetch; now?: () => number; zecPrice?: () => Promise<ZecPriceRead> };
const timeout = (): AbortSignal | undefined => (typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(ENTRY_FETCH_TIMEOUT_MS) : undefined);

/** Whether this build offers Door 1 at all: the flag, which is all a browser can know by itself. */
export function zecExitOffered(): boolean {
  return zecExitReadiness({ factsPresent: true, flagEnabled: ENV.zecExitEnabled }).ready;
}

/** The sentence to show when Door 1 is not offered. Never blank; never softened. */
export function zecExitClosedReason(): string {
  const r = zecExitReadiness({ factsPresent: true, flagEnabled: ENV.zecExitEnabled });
  return r.ready ? "" : r.reason;
}

const SERVICE_UNREACHABLE: ZecExitReadiness = {
  ready: false,
  blockedBy: "facts-missing",
  reason: "Oilskin's service could not be asked whether this route has been checked, so it is not offered. Nothing has been sent.",
};

/**
 * Both locks, in order. With the flag off this touches no network. With it on, the yield service is asked, and
 * only an exact `ready: true` opens Door 1.
 */
export async function fetchExitReadiness(deps: Deps = {}): Promise<ZecExitReadiness> {
  const local = zecExitReadiness({ factsPresent: true, flagEnabled: ENV.zecExitEnabled });
  if (!local.ready) return local;
  try {
    const res = await (deps.fetchImpl ?? fetch)(new URL("/v1/exit-readiness", ENV.yieldUrl).toString(), { signal: timeout() });
    if (res.status !== 200) return SERVICE_UNREACHABLE;
    const body = (await res.json()) as Record<string, unknown> | null;
    if (body && body.ready === true && body.blockedBy === null) return { ready: true, blockedBy: null, reason: "" };
    // RT-20261124-3: the sentence is rebuilt here from `blockedBy` alone, from the same fixed copy the honest service
    // sends; the service's own `reason` text is never shown, so a compromised service cannot put words (an address) on
    // the step where the holder expects a deposit address.
    if (body && body.ready === false && (body.blockedBy === "facts-missing" || body.blockedBy === "flag-off")) {
      return zecExitReadiness({ factsPresent: body.blockedBy !== "facts-missing", flagEnabled: body.blockedBy !== "flag-off" });
    }
    return SERVICE_UNREACHABLE;
  } catch {
    return SERVICE_UNREACHABLE;
  }
}

/** A typed amount ("0.5", "800", ".25") in base units of `decimals`, or null. No float on the way. */
export function parseCoinAmount(text: string, decimals: number): string | null {
  const t = text.trim();
  if (!new RegExp(`^(\\d{1,12}(\\.\\d{0,${decimals}})?|\\.\\d{1,${decimals}})$`).test(t)) return null;
  const [whole = "", frac = ""] = t.split(".");
  const v = BigInt((whole || "0") + frac.padEnd(decimals, "0"));
  return v > 0n ? v.toString() : null;
}

export type ExitQuoteInput = {
  origin: ExitOrigin;
  /** Base units of the origin coin. */
  amount: string;
  /** The holder's transparent Zcash address (t1/t3): where ZEC is delivered. */
  recipient: string;
  /** The connected wallet the coin is in, which is also where a refund lands. Never typed. */
  wallet: string;
  /** Who the deposit address may never be besides the tokens and the wallet: the holder's token accounts (Solana), their Oilskin account (Base). */
  forbidden: ExitDepositForbidden;
  /** true = a preview that issues no deposit address; false = the real quote, which issues one. */
  dry: boolean;
};

/** Ask the bridge for a quote. Refused locally, with no request to the bridge, while either lock is shut or the inputs do not check out. */
export async function requestExitQuote(input: ExitQuoteInput, deps: Deps = {}): Promise<ExitQuoteRead> {
  // The inputs are checked before anything leaves the browser: a refused address never reaches even Oilskin's service.
  const built = buildExitQuoteRequest({ origin: input.origin, amount: input.amount, recipient: input.recipient, wallet: input.wallet, dry: input.dry, nowMs: (deps.now ?? Date.now)(), forbidden: input.forbidden });
  if (!ENV.zecExitEnabled) return { kind: "refused", reason: zecExitClosedReason() };
  if (!built.ok) return { kind: "refused", reason: built.reason };
  const readiness = await fetchExitReadiness(deps);
  if (!readiness.ready) return { kind: "refused", reason: readiness.reason };
  let status: number;
  let body: unknown;
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${ONECLICK_ORIGIN}/v0/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(built.body),
      redirect: "error",
      signal: timeout(),
    });
    status = res.status;
    body = await res.json().catch(() => null);
  } catch {
    return { kind: "unreadable", reason: "The bridge could not be reached, so there is no quote to show you. Nothing has been sent." };
  }
  const read = readExitQuote(status, body, built.body, (deps.now ?? Date.now)(), input.forbidden);
  if (read.kind !== "quote" || read.quote.origin === "zecSolana") return read;
  // Next up 87(a), D39: a USDC quote is checked against Kamino's Scope ZEC price before it is shown, preview and real.
  let price: ZecPriceRead = null;
  try {
    price = deps.zecPrice ? await deps.zecPrice() : null;
  } catch {
    price = null;
  }
  // Only the bridge's price is refused here; what arrives after its fee is the holder's to accept at Send (RT-20261129-5).
  const refused = exitPriceRefusal(read.quote, price, (deps.now ?? Date.now)(), true);
  return refused ? { kind: "refused", reason: refused } : read;
}

/**
 * The ZEC price a USDC → ZEC quote is measured against (RT-20261129-6), or why there is none. The price must pass the
 * checks Kamino itself applies before it lends against it (klend `get_validated_price`, read 2026-12-02,
 * VERIFIED-SOLANA-FACTS): at most `EXIT_PRICE_MAX_AGE_S` old; inside the reserve's heuristic band (a bound of 0 is
 * none); a TWAP configured (`maxTwapDivergenceBps` > 0), at most `maxAgeTwapS` old, and within `maxTwapDivergenceBps`
 * of the price as klend measures it (|price − TWAP| · 10,000 < price · bps). Every limit is the reserve's own, read
 * from the chain. Then the reference is the LOWER of the price and its TWAP: Kamino's band still admits a price
 * about 11 % above its TWAP, and a higher reference would admit a quote that much worse, so a spike up is never what
 * a quote is judged against. The cost: in a fast rise the TWAP lags under the price, and honest quotes may be refused
 * until it catches up (a refusal; nothing is sent).
 */
export function exitReferenceUsd(price: ZecPriceRead, clockMs: number): { usd: number } | { refused: string } {
  const cannot = "ZEC's market price (Scope, the price Kamino uses) could not be read just now, so the bridge's quote cannot be checked against it. Nothing has been sent. Try again in a minute.";
  const outside =
    "ZEC's market price (Scope, the price Kamino uses) does not pass Kamino's own checks just now (it is outside the range Kamino accepts, or too far from its recent average), so the bridge's quote cannot be checked against it. Nothing has been sent. Try again in a few minutes.";
  if (!price || !Number.isFinite(clockMs)) return { refused: cannot };
  const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
  const { priceUsd: p, twapUsd: t } = price;
  if (!fin(p) || !(p > 0) || !fin(price.unixTimestamp) || !fin(t) || !(t > 0) || !fin(price.twapUnixTimestamp)) return { refused: cannot };
  if (!fin(price.heuristicLowUsd) || !fin(price.heuristicHighUsd) || !fin(price.maxTwapDivergenceBps) || !fin(price.maxAgeTwapS)) return { refused: cannot };
  // its age on the latest the clock can be (the page's, or the bridge's stamp on this quote): a slow page clock does
  // not make an old price look fresh (fresh-eyes review of 87(a))
  const nowS = clockMs / 1000;
  if (nowS - price.unixTimestamp > EXIT_PRICE_MAX_AGE_S || nowS - price.twapUnixTimestamp > price.maxAgeTwapS) return { refused: cannot };
  if (price.heuristicLowUsd > 0 && p < price.heuristicLowUsd) return { refused: outside };
  if (price.heuristicHighUsd > 0 && p > price.heuristicHighUsd) return { refused: outside };
  // no TWAP configured on the reserve: Kamino would skip the check, but this page then has no second price to judge by
  if (!(price.maxTwapDivergenceBps > 0)) return { refused: cannot };
  if (!(Math.abs(p - t) * 10_000 < p * price.maxTwapDivergenceBps)) return { refused: outside };
  return { usd: Math.min(p, t) };
}

/**
 * Why a USDC → ZEC quote is not shown or not sent on price (Next up 87(a), D39), or null:
 * - more than `EXIT_PRICE_BAND_BPS` worse than ZEC's reference price (`exitReferenceUsd`) before the stated fee — the
 *   bridge's own price, never sent; or no reference to check it against (fail closed);
 * - RT-20261129-5: what ARRIVES, after the fee, more than `EXIT_PRICE_BAND_BPS` under the reference, unless the holder
 *   has accepted it (`feeAccepted`, D39: a holder may pay a larger fee if they say so). The quote is shown with
 *   `feeAccepted` true, so the holder can read it and tick; Send asks again with the tick as it stands.
 * A Solana ZEC exit is not priced.
 */
export function exitPriceRefusal(q: ExitQuote, price: ZecPriceRead, nowMs: number, feeAccepted = false): string | null {
  if (q.origin === "zecSolana") return null;
  const ref = exitReferenceUsd(price, oneClickBridgeNowMs(q, nowMs));
  if ("refused" in ref) return ref.refused;
  const gap = exitQuotePriceGapBps(q, ref.usd);
  const delivered = exitQuoteDeliveredGapBps(q, ref.usd);
  if (gap === null || delivered === null) return "ZEC's market price (Scope, the price Kamino uses) could not be read just now, so the bridge's quote cannot be checked against it. Nothing has been sent. Try again in a minute.";
  if (gap > EXIT_PRICE_BAND_BPS) {
    return `The bridge quotes ${(gap / 100).toFixed(2)} % worse than ZEC's market price (Scope's price or its recent average, whichever is lower: the prices Kamino uses); this page refuses a quote more than ${EXIT_PRICE_BAND_BPS / 100} % worse. Nothing has been sent. Ask again in a minute.`;
  }
  if (delivered > EXIT_PRICE_BAND_BPS && feeAccepted !== true) return `${exitShortfallSentence(q.withdrawFee, delivered)} Tick the box below if you accept it.`;
  return null;
}

/** Basis points as a percentage rounded UP to one decimal place, so the page never shows a cost as smaller than it is. */
function bpsUpText(bps: number): string {
  const tenths = Math.ceil(bps / 10 - 1e-9);
  return `${Math.floor(tenths / 10)}.${tenths % 10}`;
}

function exitShortfallSentence(feeZatoshi: string | null, deliveredBps: number): string {
  const fee = feeZatoshi && feeZatoshi !== "0" ? `With the bridge's fee of ${formatZatoshi(feeZatoshi)} ZEC, the` : "The";
  return `${fee} ZEC that arrives is ${bpsUpText(deliveredBps)} % less than your USDC buys at ZEC's market price, above Oilskin's ${EXIT_PRICE_BAND_BPS / 100} % line.`;
}

/**
 * For the screen: what arrives after the bridge's fee, when it is more than `EXIT_PRICE_BAND_BPS` under ZEC's
 * reference price (RT-20261129-5), or null. Measured on the price as last read, on that price's own clock — an estimate
 * for showing the tick; Send decides on a fresh read (`exitPriceRefusal`).
 */
export function exitShortfallAboveLine(q: ExitQuote, price: ZecPriceRead): { sentence: string } | null {
  if (q.origin === "zecSolana" || !price) return null;
  const ref = exitReferenceUsd(price, Math.max(price.unixTimestamp, price.twapUnixTimestamp) * 1000);
  if ("refused" in ref) return null;
  const delivered = exitQuoteDeliveredGapBps(q, ref.usd);
  return delivered !== null && delivered > EXIT_PRICE_BAND_BPS ? { sentence: exitShortfallSentence(q.withdrawFee, delivered) } : null;
}

/** Ask the bridge where an issued exit stands. Reading only; behind the flag but not the service (see `lib/entry.ts`). */
export async function fetchExitStatus(issued: ExitQuote, deps: Deps = {}): Promise<ExitStatusRead> {
  const cannot = "This page cannot check on the transfer right now. That does not change a transfer you have already sent.";
  if (!ENV.zecExitEnabled || !issued.depositAddress) return { kind: "unreadable", reason: cannot };
  try {
    const url = new URL("/v0/status", ONECLICK_ORIGIN);
    url.searchParams.set("depositAddress", issued.depositAddress);
    const res = await (deps.fetchImpl ?? fetch)(url.toString(), { redirect: "error", signal: timeout() });
    return readExitStatus(res.status, await res.json().catch(() => null), {
      origin: issued.origin,
      depositAddress: issued.depositAddress,
      recipient: issued.recipient,
      refundTo: issued.refundTo,
      amountIn: issued.amountIn,
      minZatoshiOut: issued.minZatoshiOut,
      requestDeadline: issued.requestDeadline,
    });
  } catch {
    return { kind: "unreadable", reason: cannot };
  }
}

// ---------------------------------------------------------------------------
// The send: one transfer from the wallet, for exactly the quote's amountIn
// ---------------------------------------------------------------------------

/** What must be true before a send is even built. Each refusal is a sentence the screen shows. */
export type SendGate = {
  quote: ExitQuote;
  /** The status last read for this deposit address, if any. */
  status: ExitStatusRead | null;
  /**
   * A stop latched since the quote was issued, until it is discarded (RT-20261128-3): a 404, a mismatch, or a status
   * past PENDING_DEPOSIT (the bridge has seen a transfer).
   */
  disowned?: string | null;
  /** The holder ticked that they accept a withdrawal fee above the 1 % line (D39, Next up 87(d)). Absent = not accepted. */
  feeAccepted?: boolean;
  /** The real quote was worse than the preview and the holder has not acknowledged it again. */
  worseUnacknowledged: boolean;
  nowMs: number;
};

/**
 * Too close to the deposit deadline to send: the same window the quote had to leave when it was read
 * (`exitSendWindowMs`: the least window of 10 minutes, D39, plus the bridge's own time estimate, RT-20261129-7),
 * measured again at the click and right before each wallet prompt. The prompt itself has no time limit, so the page
 * names the approve-by time (`exitApproveByMs`) beside the button.
 */
export function exitDeadlineRefusal(q: ExitQuote, nowMs: number, monoNowMs?: number): string | null {
  if (!q.depositDeadline) return "This is a preview; it has no deposit address. Ask for the real quote first.";
  // Measured to the earlier of the address's deadline and the request's refund deadline (RT-20261128-60), on the
  // latest the bridge's clock can be (RT-20261128-4): a page clock running slow, or set back after the read, cannot
  // hold Send open past the bridge's deadline. A bridge clock ahead of the page's can only shut Send early.
  const left = oneClickSendByMs(q) - (monoNowMs === undefined ? oneClickBridgeNowMs(q, nowMs) : oneClickBridgeNowMs(q, nowMs, monoNowMs));
  if (!(left > 0)) return "This quote is past the bridge's deadline: a transfer now could be refunded instead of swapped, or lost. Ask for a new quote. Nothing has been sent.";
  if (!(left >= exitSendWindowMs(q))) return "This deposit address is too close to its deadline for a transfer to be sure to reach it. Ask for a new quote. Nothing has been sent.";
  return null;
}

export function exitSendRefusal(g: SendGate): string | null {
  const q = g.quote;
  if (q.dry || !q.depositAddress || !q.depositDeadline) return "This is a preview; it has no deposit address. Ask for the real quote first.";
  if (g.worseUnacknowledged) return "The real quote is worse than the preview. Read it and confirm it again before sending.";
  const late = exitDeadlineRefusal(q, g.nowMs);
  if (late) return late;
  // A 404 or a mismatch at any time since the quote was issued stops it for good (RT-20261128-3): a later read the
  // page could not make does not undo the bridge disowning the address.
  if (g.disowned) return g.disowned;
  // The LATEST status decides (fresh-eyes review M1): a 404 or a mismatch after an earlier good read still stops it,
  // and nothing is sent before the bridge has answered about this address at least once.
  if (g.status === null) return "Checking this address with the bridge before anything is sent…";
  if (g.status.kind === "not-found" || g.status.kind === "mismatch") return g.status.reason;
  // Item 87(c), answered 2026-11-28: a status that cannot be read never lets a send go; the next readable
  // PENDING_DEPOSIT does (RT-20261128-3, round two).
  if (g.status.kind === "unreadable") return "The bridge's status for this address cannot be read right now, so nothing is sent to it. This page keeps asking.";
  if (g.status.kind === "status" && g.status.status !== "PENDING_DEPOSIT") return "The bridge already reports a transfer to this address. Do not send again.";
  const fee = exitFeeAboveLine(q);
  if (fee && g.feeAccepted !== true) return exitFeeSentence(fee) + " Tick the box below if you accept it.";
  return null;
}

/** The fee above the 1 % line, in plain words: the quote's own figure in ZEC and its share of what is sent (D39). */
export function exitFeeSentence(fee: { feeZatoshi: string; percentText: string; of: string }): string {
  return `The bridge's fee is ${formatZatoshi(fee.feeZatoshi)} ZEC, ${fee.percentText} % ${fee.of}, above Oilskin's 1 % line.`;
}

/** The Base send: an ERC-20 `transfer` of USDC from the wallet to the deposit address for exactly `amountIn`. */
export function baseExitTransfer(q: ExitQuote): { to: Address; data: Hex; value: 0n } {
  if (q.origin !== "usdcBase" || !q.depositAddress) throw new Error("not a Base exit with a deposit address");
  return {
    to: BASE_TOKENS.USDC.address as Address,
    value: 0n,
    data: encodeFunctionData({
      abi: [{ type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] }] as const,
      functionName: "transfer",
      args: [q.depositAddress as Address, BigInt(q.amountIn)],
    }),
  };
}

/**
 * The Base exit's first step when USDC sits in the `OilskinAccount`: `sweep([USDC])` through the account, which the
 * router sends only to the account's OWNER (`StrategyRouter.sweep`), so the wallet holds the USDC and can be the
 * sender 1Click's terms require.
 */
export function encodeSweepUsdcToWallet(account: Address, router: Address): WriteSpec {
  const sweep = encodeFunctionData({ abi: ROUTER_ABI, functionName: "sweep", args: [[BASE_TOKENS.USDC.address as Address]] });
  const args = [[peripheralCall(router, sweep)]] as const;
  return { address: account, abi: ACCOUNT_ABI, functionName: "execBatch", args, data: encodeFunctionData({ abi: ACCOUNT_ABI, functionName: "execBatch", args }) };
}

/** The Base send as a WriteSpec: the wallet's own `USDC.transfer(depositAddress, amountIn)`. */
export function baseExitTransferSpec(q: ExitQuote): WriteSpec {
  const t = baseExitTransfer(q);
  const args = [q.depositAddress as Address, BigInt(q.amountIn)] as const;
  return { address: t.to, abi: ERC20_ABI, functionName: "transfer", args, data: t.data };
}

/**
 * Door 1's Base send, after a finished unwind: if USDC sits in the `OilskinAccount`, sweep it to the wallet first
 * (step 1); then, only when the wallet holds at least the quote's amount, the one transfer (step 2). Every write is
 * `guardedWrite` (chain and gas checked before the wallet is asked). Resolves with the transfer's hash; throws with a
 * plain sentence when anything stops it.
 */
export async function runBaseExit(
  ctx: RunContext,
  account: Address | null,
  router: Address,
  q: ExitQuote,
  onSubmitted: (id: string) => void = () => {},
  /** The page's whole send gate, read fresh, right before the transfer is asked for (RT-20261128-3, round two). */
  recheck?: () => Promise<string | null>
): Promise<string> {
  if (q.origin !== "usdcBase" || q.dry || !q.depositAddress) throw new Error("This is not a Base quote with a deposit address. Nothing has been sent.");
  const late = exitDeadlineRefusal(q, Date.now());
  if (late) throw new Error(late);
  if (q.refundTo.toLowerCase() !== ctx.owner.toLowerCase()) throw new Error("This quote refunds to another wallet, so it is not sent from this one. Nothing has been sent.");
  let stopped: string | null = null;
  let transferNotRun: "cancelled" | "replaced" | null = null;
  const emit: Emit = (e) => {
    if (e.type === "blocked") stopped = e.reason;
    if (e.type === "failed") stopped = e.error;
    if (e.type === "failed" && e.step === 2 && e.notRun) transferNotRun = e.notRun;
    // The transfer is out the moment it is submitted, whatever its confirmation does (fresh-eyes review H1).
    if (e.type === "submitted" && e.step === 2) onSubmitted(e.hash);
  };
  const balance = async (who: Address) => BigInt((await ctx.read.readContract({ address: BASE_TOKENS.USDC.address as Address, abi: ERC20_ABI, functionName: "balanceOf", args: [who] })) as bigint);
  if (account && (await balance(account)) > 0n) {
    const swept = await guardedWrite(ctx, 1, encodeSweepUsdcToWallet(account, router), emit);
    if (!swept) throw new Error(stopped ?? "Moving the USDC to your wallet did not complete. Nothing has been sent to the bridge.");
  }
  if ((await balance(ctx.owner)) < BigInt(q.amountIn)) throw new Error("Your wallet holds less USDC than this quote is for. Nothing has been sent to the bridge.");
  // The sweep's prompt and receipt have no time limit: measure the deadline again before the transfer is asked for
  // (RT-20261128-7). The USDC stays in the holder's own wallet.
  const lateAfterSweep = exitDeadlineRefusal(q, Date.now());
  if (lateAfterSweep) throw new Error(`${lateAfterSweep} Your USDC is in your own wallet.`);
  // A 404, a mismatch or a seen transfer that arrived while the sweep ran stops the transfer too.
  const stop = recheck ? await recheck() : null;
  if (stop) throw new Error(`${stop} Your USDC is in your own wallet.`);
  let hash: Hex | null;
  try {
    hash = await guardedWrite(ctx, 2, baseExitTransferSpec(q), emit);
  } catch (e) {
    // RT-20261128-61: the wallet's call threw. A refusal sent nothing; anything else (a WalletConnect request that timed
    // out while the phone wallet sent, a relay that answered an error) may have gone out, so it is marked and Send stays
    // shut for this address, as after a broadcast (the Base twin of the Solana send's `maybeSentUntilHeight`).
    if (isEvmWalletRefusal(e)) throw new Error("You declined the transfer in your wallet. Nothing was sent to the bridge; your USDC is in your own wallet.");
    throw Object.assign(new Error("Your wallet did not say whether the transfer went out, so it may already be on its way. Do not send again; the status below follows the bridge."), { exitMaybeSent: true as const, cause: e });
  }
  if (!hash && transferNotRun) {
    // Review of Next up 152: the wallet cancelled or replaced the transfer at its nonce, so it never ran — said as that,
    // not as "Sent" (Send stays shut for this address all the same: take a fresh quote).
    // Only a cancel (a 0-value self-send) proves nothing went out; viem's "replaced" is any other transaction at that
    // nonce, which this page cannot read (round two).
    throw Object.assign(
      new Error(
        transferNotRun === "cancelled"
          ? `${stopped} Nothing went to the bridge; your USDC is in your own wallet. Take a fresh quote to send again.`
          : `${stopped} This page cannot tell what that transaction did: check your wallet's activity. Do not send again to this address; the status below follows the bridge.`
      ),
      { exitCancelled: transferNotRun }
    );
  }
  if (!hash) throw new Error(stopped ?? "The transfer did not complete.");
  return hash;
}

/**
 * An EVM wallet's refusal: EIP-1193's 4001, or viem's `UserRejectedRequestError`, anywhere on the error's cause chain
 * (viem wraps the wallet's error). Anything else may have been broadcast (RT-20261128-61).
 */
export function isEvmWalletRefusal(e: unknown): boolean {
  let x: unknown = e;
  for (let depth = 0; depth < 8 && x !== null && typeof x === "object"; depth++) {
    const o = x as { name?: unknown; code?: unknown; cause?: unknown };
    if (o.code === 4001 || o.name === "UserRejectedRequestError") return true;
    x = o.cause;
  }
  return false;
}

/**
 * Whether a failed exit send may still have gone out, so Send must stay shut for this address: the Solana send's
 * `maybeSentUntilHeight` (RT-20261128-2) or the Base transfer's `exitMaybeSent` (RT-20261128-61).
 */
/** Review of Next up 152: the exit transfer was cancelled or replaced in the wallet — it never ran. */
export function exitSendCancelled(e: unknown): "cancelled" | "replaced" | null {
  const v = e !== null && typeof e === "object" ? (e as { exitCancelled?: unknown }).exitCancelled : undefined;
  return v === "cancelled" || v === "replaced" ? v : null;
}

export function exitSendMayHaveGone(e: unknown): boolean {
  return e !== null && typeof e === "object" && ("maybeSentUntilHeight" in e || (e as { exitMaybeSent?: unknown }).exitMaybeSent === true);
}
