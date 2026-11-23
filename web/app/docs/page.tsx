"use client";

import { ENTRY_HF_FLOOR, FEES, HF_MARKS, offeredLtvBounds } from "@zyo/shared";
import { COLLATERAL_ASSETS } from "@/lib/chain";
import { FOOTER_LINES, RISKS } from "@/lib/copy";
import { SOLANA_DISCLOSURES, SOLANA_RISKS } from "@/lib/solana/copy";
import { useMarket } from "@/lib/hooks";
import { fmtPct } from "@/lib/format";
import { TokenMark } from "@/components/TokenMark";
import Chip from "@/components/Chip";

/**
 * Everything a careful reader wants, in one place, so the working pages can stay short (the founder,
 * 2026-11-23). Nothing here is softened from where it used to sit: the same sentences, moved. The one rule that
 * did NOT move is the risk line beside each signing button (CLAUDE.md, working conventions).
 */

const HOW = [
  { q: "Who holds my funds?", a: "Your wallet owns an account (a smart contract on Base, a program account on Solana). The loan and the collateral sit there. Oilskin holds nothing between transactions." },
  { q: "What is the health factor?", a: `How far the collateral's price can fall before the lending venue may liquidate. You choose it; ${ENTRY_HF_FLOOR.toFixed(2)} is the lowest Oilskin offers. Quick marks: ${HF_MARKS.map((m) => `${m.label} ${m.hf.toFixed(2)}`).join(", ")}.` },
  { q: "What does the keeper do?", a: "If the price falls, it repays part of the loan at four levels set by the health factor you chose. It acts only through a permission you sign, that expires, that you can revoke, and only on collateral you opened. Everything it does, you can do yourself." },
  { q: "How do the numbers get here?", a: "Liquidation thresholds, loan limits and health factors are read from the chain. Pool forecasts are a forecast, not a promise: you read and acknowledge them before depositing, and only safety problems (a stale price, a paused venue, a disabled asset) block you." },
  { q: "Simple or Advanced?", a: "Simple is the guided path with one recommendation per step. Advanced shows every pool and setting, custom range and timing, and raw position data. The switch is top right." },
  { q: "Fees", a: `A performance fee of ${FEES.performanceBps / 100}% of realised yield, capped on chain at ${FEES.maxPerformanceBps / 100}%. No deposit, withdrawal or management fee. Venues and bridges charge their own.` },
];

export default function Docs() {
  const { market, source } = useMarket();
  // The two Solana lists overlap by title; show each once.
  const solana = [...Object.values(SOLANA_DISCLOSURES), ...SOLANA_RISKS].filter((r, i, all) => all.findIndex((x) => x.title === r.title) === i);
  return (
    <div className="mx-auto max-w-[760px] space-y-10">
      <header>
        <h1 className="text-[34px]">Docs &amp; risks</h1>
        <p className="mt-2 text-oil-ink2">How Oilskin works, what it costs, and what can go wrong.</p>
      </header>

      <section aria-labelledby="how-h">
        <h2 id="how-h" className="mb-3 text-[20px]">How it works</h2>
        <dl className="divide-y divide-oil-line rounded-card border border-oil-line bg-oil-surface">
          {HOW.map((h) => (
            <div key={h.q} className="px-5 py-4">
              <dt className="font-semibold">{h.q}</dt>
              <dd className="mt-1 text-[14px] leading-relaxed text-oil-ink2">{h.a}</dd>
            </div>
          ))}
        </dl>
        <ul className="mt-3 space-y-1.5 text-[13px] text-oil-ink3">
          {FOOTER_LINES.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="risks-h" data-testid="docs-risks">
        <h2 id="risks-h" className="mb-3 text-[20px]">Risks</h2>
        <h3 className="mb-2 text-[15px] text-oil-ink2">On Base</h3>
        <div className="space-y-2">
          {RISKS.map((r) => (
            <details key={r.id} className="rounded-xl border border-oil-line bg-oil-surface px-4 py-3">
              <summary className="chev cursor-pointer font-semibold">{r.title}</summary>
              <p className="mt-2 text-[14px] leading-relaxed text-oil-ink2">{r.body}</p>
            </details>
          ))}
        </div>
        <h3 className="mb-2 mt-5 text-[15px] text-oil-ink2">On Solana</h3>
        <div className="space-y-2">
          {solana.map((r) => (
            <details key={r.title} className="rounded-xl border border-oil-line bg-oil-surface px-4 py-3">
              <summary className="chev cursor-pointer font-semibold">{r.title}</summary>
              <p className="mt-2 text-[14px] leading-relaxed text-oil-ink2">{r.body}</p>
            </details>
          ))}
        </div>
      </section>

      <section aria-labelledby="venue-h">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="venue-h" className="text-[20px]">What the lending venue says today</h2>
          <span className="text-[12px] text-oil-ink3">Aave v3 · {source === "live" ? "live read" : `snapshot ${market.readAt.slice(0, 10)}`}</span>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          {(["cbZEC", "cbBTC", "WETH"] as const).map((sym) => {
            const asset = COLLATERAL_ASSETS[sym];
            const r = market.reserves[sym];
            const bounds = r ? offeredLtvBounds(r.liquidationThresholdBps, Number.isFinite(r.ltvBps) ? r.ltvBps : 0, ENTRY_HF_FLOOR) : null;
            const top = bounds && bounds.maxLtvBps > 0 ? bounds : null;
            return (
              <div key={sym} className="rounded-xl border border-oil-line bg-oil-surface p-4">
                <div className="flex items-center gap-2.5">
                  <TokenMark symbol={sym} size={24} />
                  <span className="font-semibold">{sym}</span>
                  {asset.enabled && r ? <Chip kind="good">collateral</Chip> : <Chip kind="mute">not yet</Chip>}
                </div>
                {r && top ? (
                  <dl className="num mt-3 grid grid-cols-2 gap-y-1 text-[13px]">
                    <dt className="text-oil-ink3">Liquidation threshold</dt>
                    <dd className="text-right">{fmtPct(r.liquidationThresholdBps / 100, 0)}</dd>
                    <dt className="text-oil-ink3">Most you can borrow</dt>
                    <dd className="text-right">{fmtPct(top.maxLtvBps / 100, 0)}</dd>
                    <dt className="text-oil-ink3">Lowest health factor</dt>
                    <dd className="text-right">{top.minHf.toFixed(2)}</dd>
                  </dl>
                ) : (
                  <p className="mt-3 text-[12.5px] leading-relaxed text-oil-ink2">{asset.disabledReason}</p>
                )}
              </div>
            );
          })}
        </div>
        <p className="num mt-3 text-[13px] text-oil-ink2">USDC borrow rate now {fmtPct(market.usdcBorrowAprPct)} variable.</p>
      </section>

      <section aria-labelledby="more-h">
        <h2 id="more-h" className="mb-2 text-[20px]">Deeper reading</h2>
        <p className="text-[14px] text-oil-ink2">
          The design, the verified chain facts and every internal audit are in the project&rsquo;s <code className="mono">docs/</code> folder:
          <code className="mono"> MASTER-PLAN.md</code>, <code className="mono">RISKS.md</code>, <code className="mono">FLOWS.md</code>,
          <code className="mono"> VERIFIED-BASE-FACTS.md</code>, <code className="mono">VERIFIED-SOLANA-FACTS.md</code> and the <code className="mono">AUDIT-*.md</code> records. No external audit has been done yet.
        </p>
      </section>
    </div>
  );
}
