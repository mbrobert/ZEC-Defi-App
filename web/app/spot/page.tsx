"use client";

import { useEffect, useMemo, useState } from "react";
import type { Address } from "viem";
import { usePublicClient, useWalletClient, useWriteContract } from "wagmi";
import { classifyCbZecAddress, type B20ProbeVerdict } from "@zyo/shared";
import { probeB20Policy } from "@/lib/b20";
import { BASE_TOKENS, CBZEC_ADDRESS, CHAIN_ID } from "@/lib/chain";
import { useAccountRead, useMarket, useSession } from "@/lib/hooks";
import { fromAtomic } from "@/lib/math";
import { ERC20_ABI } from "@/lib/abi/aave";
import { SPOT_TOKENS, getSpotQuote, makeTradingSdk, readAllowance, readOrderStatus, readVaultRelayer, spotOrderRefusal, spotMarketGapBps, spotPriceRefusal, spotReferenceUsd, spotSlippageNote, spotSlippageRefusal, type SpotOrderStatus, type SpotQuote, type SpotToken } from "@/lib/cow";
import { toAtomic } from "@/lib/math";
import { fmtAmount, fmtUsd } from "@/lib/format";
import { DEMO_CBZEC_PRICE_USDC } from "@/lib/demo";
import Chip from "@/components/Chip";
import Link from "next/link";
import { TokenMark } from "@/components/TokenMark";

type Phase = "idle" | "quoting" | "quoted" | "approving" | "signing" | "posted" | "error";

import { BlurFade } from "@/components/magicui/BlurFade";
import { COW_SUPPORTED, SLIPPAGE_MAX_BPS, SLIPPAGE_MIN_BPS } from "@/lib/cow";

export default function SpotPage() {
  const s = useSession();
  const { market, source } = useMarket();
  const { account } = useAccountRead(market);
  const publicClient = usePublicClient({ chainId: CHAIN_ID });
  // Slice E (RISKS §4): before a user touches cbZEC here, read what the B20 precompile lets us see —
  // the live multiplier and whether a zero-amount transfer from THEIR address is refused right now.
  const [b20Probe, setB20Probe] = useState<B20ProbeVerdict | null>(null);
  const { data: walletClient } = useWalletClient({ chainId: CHAIN_ID });
  const { writeContractAsync } = useWriteContract();

  const [sell, setSell] = useState<SpotToken>("USDC");
  const [buy, setBuy] = useState<SpotToken>("cbZEC");
  const [amount, setAmount] = useState("100");
  const [phase, setPhase] = useState<Phase>("idle");
  const [quote, setQuote] = useState<SpotQuote | null>(null);
  const [post, setPost] = useState<null | (() => Promise<{ orderId: string }>)>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [status, setStatus] = useState<SpotOrderStatus | null>(null);
  const [relayer, setRelayer] = useState<Address | null>(null);
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [slippageBps, setSlippageBps] = useState<number | null>(null); // null = CoW's suggestion

  const sdk = useMemo(() => (s.mode === "live" && publicClient && COW_SUPPORTED ? makeTradingSdk(publicClient, walletClient ?? undefined) : null), [s.mode, publicClient, walletClient]);

  // CoW Protocol settles on Base mainnet only: a rehearsal build says so instead of quoting nothing.
  useEffect(() => {
    if (!COW_SUPPORTED) setError(`Spot trading through CoW Protocol is available on Base mainnet only — this build is pointed at chain ${CHAIN_ID}.`);
  }, []);

  // The spender is the pinned vault relayer, returned only when settlement.vaultRelayer() on chain agrees (RT-6).
  useEffect(() => {
    if (s.mode !== "live" || !publicClient) return;
    let on = true;
    readVaultRelayer(publicClient).then((r) => on && setRelayer(r));
    return () => {
      on = false;
    };
  }, [s.mode, publicClient]);

  useEffect(() => {
    if (s.mode !== "live" || !publicClient || !relayer) return;
    let on = true;
    readAllowance(publicClient, sell, s.address, relayer)
      .then((a) => on && setAllowance(a))
      .catch(() => on && setAllowance(null));
    return () => {
      on = false;
    };
  }, [s.mode, publicClient, relayer, sell, s.address, phase]);

  // Poll order status after posting.
  useEffect(() => {
    if (!orderId || !sdk) return;
    let on = true;
    const tick = async () => {
      try {
        const r = await readOrderStatus(sdk, orderId);
        if (on) setStatus(r.status);
        if (on && (r.status === "fulfilled" || r.status === "cancelled" || r.status === "expired")) return;
      } catch {
        /* keep polling */
      }
      if (on) setTimeout(tick, 5_000);
    };
    tick();
    return () => {
      on = false;
    };
  }, [orderId, sdk]);

  const sellAtomic = useMemo(() => {
    try {
      return toAtomic(amount || "0", BASE_TOKENS[sell].decimals);
    } catch {
      return 0n;
    }
  }, [amount, sell]);

  // Demo quote: illustrative, from snapshot prices; the real quote comes from the CoW API.
  const demoQuote = useMemo(() => {
    if (s.mode !== "demo") return null;
    const px = (t: SpotToken) => (t === "USDC" ? 1 : t === "cbBTC" ? market.reserves.cbBTC?.priceUsd ?? NaN : t === "WETH" ? market.reserves.WETH?.priceUsd ?? NaN : DEMO_CBZEC_PRICE_USDC);
    const a = Number(amount) || 0;
    const out = (a * px(sell)) / px(buy);
    return { sell, buy, sellAmount: a, expectedBuy: out, minBuy: out * 0.995, networkCostSell: 0.4 / px(sell), slippageBps: 50, validForSeconds: 1800 };
  }, [s.mode, amount, sell, buy, market]);

  useEffect(() => {
    if (!(sell === "cbZEC" || buy === "cbZEC")) return;
    if (!publicClient || s.mode === "demo") {
      setB20Probe(null);
      return;
    }
    let cancelled = false;
    setB20Probe(null);
    probeB20Policy(publicClient as never, BASE_TOKENS.cbZEC.address, s.connected ? s.address : null)
      .then((v) => {
        if (!cancelled) setB20Probe(v);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sell, buy, publicClient, s.mode, s.connected, s.address]);

  async function getQuote() {
    setError(null);
    setPhase("quoting");
    try {
      if (!sdk) throw new Error("connect a wallet to fetch a CoW quote");
      const { quote: q, post: p } = await getSpotQuote(sdk, s.address, sell, buy, sellAtomic, slippageBps ?? undefined);
      setQuote(q);
      setPost(() => p);
      setPhase("quoted");
    } catch (e) {
      setError((e as Error).message);
      setPhase("error");
    }
  }

  async function approve() {
    if (!relayer) return;
    setPhase("approving");
    try {
      await writeContractAsync({ address: BASE_TOKENS[sell].address, abi: ERC20_ABI, functionName: "approve", args: [relayer, sellAtomic], chainId: CHAIN_ID });
      setPhase("quoted");
    } catch (e) {
      setError((e as Error).message);
      setPhase("error");
    }
  }

  async function sign() {
    if (!post) return;
    // RT-3: the order the wallet signs must be the one on screen; RT-20261124-20: and its minimum is checked against
    // the page's own market price, not only against the CoW quote it came with.
    const refusal = quote ? (spotOrderRefusal(quote, s.address, sellAtomic) ?? spotPriceRefusal(quote, market, sellAtomic)) : "There is no current quote. Fetch one first.";
    if (refusal) {
      setError(refusal);
      setPhase("error");
      return;
    }
    setPhase("signing");
    try {
      const r = await post();
      setOrderId(r.orderId);
      setStatus("open");
      setPhase("posted");
    } catch (e) {
      setError((e as Error).message);
      setPhase("error");
    }
  }

  const needsApprove = s.mode === "live" && allowance !== null && allowance < sellAtomic;
  const shown = s.mode === "demo" ? demoQuote : quote;
  // The USD value of what the order expects to deliver, at the page's own market price (RT-20261124-20); live reads only.
  const expectedUsd = shown ? shown.expectedBuy * spotReferenceUsd(market, shown.buy) : NaN;
  const walletBal = account?.walletBalances[sell];
  const overBalance = walletBal !== undefined && sellAtomic > walletBal;
  const slippageTooHigh = slippageBps !== null && (slippageBps > SLIPPAGE_MAX_BPS || spotSlippageRefusal(slippageBps) !== null);
  const slippageTooLow = slippageBps !== null && slippageBps < SLIPPAGE_MIN_BPS;
  const slippageNote = spotSlippageNote(slippageBps);
  // Review of RT-20261124-20: slippage and costs share the market check's one ceiling, so the live quote shows how much of
  // it the order uses, and Sign is not offered once it is over (sign() still runs the full check).
  const marketGapBps = s.mode === "live" && quote ? spotMarketGapBps(quote, market, sellAtomic) : NaN;
  const marketGapOver = Number.isFinite(marketGapBps) && marketGapBps > SLIPPAGE_MAX_BPS;

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <BlurFade>
        <h1 className="text-[22px]">Swap</h1>
      </BlurFade>

      <div className="card p-5 sm:p-6">
        <div className="grid gap-4 sm:grid-cols-[1fr_auto_1fr] sm:items-end">
          <div>
            <label className="label" htmlFor="sell">
              Sell
            </label>
            <div className="flex gap-2">
              <select id="sell" className="input w-32" value={sell} onChange={(e) => { setSell(e.target.value as SpotToken); setPhase("idle"); setQuote(null); }} data-testid="sell-token">
                {SPOT_TOKENS.map((t) => (
                  <option key={t} value={t} disabled={t === buy}>
                    {t}
                  </option>
                ))}
              </select>
              <input className="input" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value.replace(/[^0-9.]/g, "")); setPhase("idle"); setQuote(null); }} data-testid="sell-amount" />
            </div>
          </div>
          <button type="button" className="spot-flip self-center" onClick={() => { const b = buy; setBuy(sell); setSell(b); setPhase("idle"); setQuote(null); }} aria-label="Flip">
            ⇅
          </button>
          <div>
            <label className="label" htmlFor="buy">
              Buy
            </label>
            <select id="buy" className="input" value={buy} onChange={(e) => { setBuy(e.target.value as SpotToken); setPhase("idle"); setQuote(null); }} data-testid="buy-token">
              {SPOT_TOKENS.map((t) => (
                <option key={t} value={t} disabled={t === sell}>
                  {t}
                </option>
              ))}
            </select>
          </div>
        </div>

        {overBalance && (
          <p className="mt-2 text-[13px] text-status-warn" data-testid="spot-over-balance">
            Your wallet holds {fromAtomic(walletBal!, BASE_TOKENS[sell].decimals)} {sell} on Base — you cannot sell more than that.
          </p>
        )}
        <div className="mt-4">
          <label className="label" htmlFor="slippage">
            Slippage (%)
          </label>
          <input id="slippage" className="input num max-w-[160px]" inputMode="decimal" value={slippageBps === null ? "" : (slippageBps / 100).toString()} placeholder={shown ? (shown.slippageBps / 100).toString() : "auto"} onChange={(e) => { const v = e.target.value.replace(/[^0-9.]/g, ""); setSlippageBps(v === "" ? null : Math.round(Number(v) * 100)); setPhase("idle"); setQuote(null); setPost(null); }} data-testid="slippage" />
          <p className={`mt-1 text-[12px] ${slippageNote.tone === "crit" ? "text-status-crit" : slippageNote.tone === "warn" ? "text-status-warn" : "text-oil-ink3"}`} data-testid="slippage-note">
            {slippageNote.text}
          </p>
        </div>

        {(sell === "cbZEC" || buy === "cbZEC") && (
          <div className="note note-brass mt-4 flex flex-wrap items-center gap-2">
            <TokenMark symbol="cbZEC" size={20} />
            <span>
              cbZEC pinned at <code className="mono text-oil-ink">{CBZEC_ADDRESS}</code> — {classifyCbZecAddress(BASE_TOKENS.cbZEC.address) === "genuine" ? "genuine" : "mismatch"}. Thin pool: large orders move the price.
            </span>
            <p className="w-full text-[12.5px] text-oil-ink2" data-testid="b20-probe">
              {s.mode === "demo" ? (
                <>
                  <Chip kind="mute">Demo</Chip> The token check runs with a wallet connected.
                </>
              ) : b20Probe === null ? (
                "Checking whether cbZEC transfers from you are blocked…"
              ) : (
                <>
                  <Chip kind={b20Probe.status === "clear" ? "good" : b20Probe.status === "blocked" ? "crit" : "warn"}>
                    {b20Probe.status === "clear" ? "Transfers from you not blocked now" : b20Probe.status === "blocked" ? "Transfer refused" : "Not checked"}
                  </Chip>{" "}
                  {b20Probe.sentence}
                </>
              )}
            </p>
          </div>
        )}

        <p className="mt-4 text-[13px] text-oil-ink2" data-testid="spot-risk">
          You sign an order, not a transaction. It fills at your price or better before it expires, or nothing is spent.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {s.mode === "demo" ? (
            <div className="note w-full">
              <Chip kind="mute">Demo</Chip> Illustrative price; connect a wallet for a real quote.
            </div>
          ) : (
            <button className="btn-brass" onClick={getQuote} disabled={phase === "quoting" || sellAtomic === 0n || overBalance || slippageTooHigh || slippageTooLow} data-testid="quote-btn">
              {phase === "quoting" ? "Quoting…" : "Get CoW quote"}
            </button>
          )}
        </div>

        {shown && (
          <div className="mt-5 rounded-xl border border-oil-line bg-oil-bg2 p-4" data-testid="quote">
            <dl className="num grid grid-cols-[1fr_auto] gap-y-1.5 text-[13.5px]">
              <dt className="text-oil-ink2">You sell</dt>
              <dd className="text-right font-semibold">
                {fmtAmount(shown.sellAmount, 8)} {shown.sell}
              </dd>
              <dt className="text-oil-ink2">Expected to receive</dt>
              <dd className="text-right font-semibold">
                {fmtAmount(shown.expectedBuy, 8)} {shown.buy}
                {Number.isFinite(expectedUsd) && (
                  <span className="ml-2 font-normal text-oil-ink3" data-testid="spot-expected-usd">
                    ≈ {fmtUsd(expectedUsd)} at the market price this page reads
                  </span>
                )}
              </dd>
              <dt className="text-oil-ink2">Minimum ({shown.slippageBps / 100}% slippage)</dt>
              <dd className="text-right">
                {fmtAmount(shown.minBuy, 8)} {shown.buy}
              </dd>
              <dt className="text-oil-ink2">Network cost (if filled)</dt>
              <dd className="text-right">
                {fmtAmount(shown.networkCostSell, 8)} {shown.sell}
              </dd>
            </dl>
            {Number.isFinite(marketGapBps) && (
              <p className={`mt-2 text-[12.5px] ${marketGapOver ? "text-status-crit" : "text-oil-ink3"}`} data-testid="spot-market-gap">
                {marketGapOver
                  ? `The minimum is ${(marketGapBps / 100).toFixed(2)}% below the market price this page reads, more than the ${SLIPPAGE_MAX_BPS / 100}% this page allows for slippage and costs together, so it cannot be signed. Type a lower slippage or try a larger amount, then ask for a new quote.`
                  : `The minimum is ${(Math.max(0, marketGapBps) / 100).toFixed(2)}% below the market price this page reads; up to ${SLIPPAGE_MAX_BPS / 100}% is allowed for slippage and costs together.`}
              </p>
            )}
          </div>
        )}

        {s.mode === "live" && needsApprove && (phase === "quoted" || phase === "approving" || phase === "signing") && (
          <div className="note mt-4" data-testid="spot-plain">
            Step 1 lets CoW take exactly {amount} {sell} when your order fills. Step 2 signs the order.
          </div>
        )}
        {s.mode === "live" && (phase === "quoted" || phase === "approving" || phase === "signing") && (
          <div className="mt-4 flex flex-wrap gap-2">
            {needsApprove && (
              <button className="btn-ghost" onClick={approve} disabled={phase === "approving"} data-testid="approve-btn">
                {phase === "approving" ? "Approving…" : `1 · Approve ${sell} for CoW`}
              </button>
            )}
            <button className="btn-brass" onClick={sign} disabled={needsApprove || phase === "signing" || !post || slippageTooHigh || slippageTooLow || marketGapOver} data-testid="sign-order-btn">
              {phase === "signing" ? "Sign in wallet…" : `${needsApprove ? "2 · " : ""}Sign order`}
            </button>
          </div>
        )}

        {orderId && (
          <div className="mt-4 rounded-xl border border-oil-line bg-oil-bg2 p-4" data-testid="order-status">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold">Order</span>
              <code className="mono text-oil-ink3">{orderId.slice(0, 18)}…</code>
              {status === "open" && <Chip kind="info">open — waiting for a solver</Chip>}
              {status === "fulfilled" && <Chip kind="good">filled</Chip>}
              {status === "expired" && <Chip kind="warn">expired — nothing spent</Chip>}
              {status === "cancelled" && <Chip kind="mute">cancelled</Chip>}
              {status === "presignaturePending" && <Chip kind="warn">pre-signature pending</Chip>}
            </div>
            <a className="mt-2 inline-block text-[13px] text-status-info" href={`https://explorer.cow.fi/base/orders/${orderId}`} target="_blank" rel="noreferrer">
              CoW Explorer ↗
            </a>
          </div>
        )}

        {error && (
          <div className="note note-crit mt-4" role="alert">
            {error}
          </div>
        )}
      </div>

      <p className="text-[12.5px] text-oil-ink3" data-testid="disclosures-spot">
        Spot orders via CoW: Oilskin never holds the tokens. All risks are in the <Link href="/docs" className="text-brass">docs</Link>.
      </p>
    </div>
  );
}
