"use client";

import { useState } from "react";
import { hysteresisFor, MIN_LADDER_ENTRY_HF, type CollateralSymbol } from "@zyo/shared";
import type { MarketRead } from "@/lib/reads";
import { planLoan } from "@/lib/math";
import { bindingPlain, clampEntryHf, entryHfForBorrow, hfText, hfAcknowledgmentText, lowHfAcknowledgmentText, needsHfAcknowledgment, needsLowHfAcknowledgment, SHELTERED_MARK, type HfBounds } from "@/lib/wizard";
import { fmtPct, fmtUsd, fmtUsd0 } from "@/lib/format";
import { rungPlain } from "@/lib/keeper";
import { KEEPER_GRANT_EXPIRY_DAYS } from "@/lib/plan";
import HealthBand from "@/components/HealthBand";
import Chip from "@/components/Chip";

/**
 * The risk slider (BUILD-PLAN-2026-09-12 D7 / §2b). One number to choose: the entry health factor.
 * It runs from the lowest HF offered on this asset (the registry floor, Aave's own max LTV or
 * Oilskin's borrow cap — whichever binds is named) up to "borrow nothing". The borrow follows from
 * debt = collateral × LT ÷ HF; typing a borrow drives the HF back. "Sheltered" and "Expert" are
 * marks, not modes; a mark under today's minimum is shown, disabled, with the reason. Below the
 * Sheltered mark the user ticks a sentence that names the drawdown they chose.
 *
 * The rung list is the ladder for THIS entry HF — the same `ladderFor` the keeper runs on the HF
 * the router records at the open — and says what happens at each rung in plain words, which ones
 * need a permission not yet granted, and that the first rung is a message rather than a transaction.
 */
export default function SettingStep({
  market,
  collateral,
  amount,
  bounds,
  entryHf,
  onChange,
  acknowledged,
  onAcknowledge,
  lowAcknowledged = false,
  onLowAcknowledge,
  keeperProtection,
  positionHf,
}: {
  market: MarketRead;
  collateral: CollateralSymbol;
  amount: number;
  bounds: HfBounds;
  /** The chosen entry HF; +∞ = borrow nothing. */
  entryHf: number;
  onChange: (entryHf: number) => void;
  acknowledged: boolean;
  onAcknowledge: (v: boolean) => void;
  /** The second tick under HF 1.25 (Next up 89): the fall that liquidates, and how often ZEC fell that much in a day. */
  lowAcknowledged?: boolean;
  onLowAcknowledge?: (v: boolean) => void;
  /** Whether the plan currently includes the keeper grant. */
  keeperProtection: boolean;
  /**
   * cbZEC top-up: the health factor the WHOLE position opens at (the review's `hfAfter`), when an existing position
   * pulls it under the slider's. The acknowledgment then names it (review of b9c207c, S1).
   */
  positionHf?: number;
}) {
  const r = market.reserves[collateral]!;
  const finite = Number.isFinite(entryHf);
  const loan = planLoan({
    collateralAmount: amount,
    collateralPriceUsd: r.priceUsd,
    liquidationThresholdBps: r.liquidationThresholdBps,
    entryHf,
    borrowAprPct: market.usdcBorrowAprPct,
  });
  // The slider is linear in the BORROW (LTV, whole bps): its right-hand stop is the offered minimum HF,
  // its left-hand end is "borrow nothing". The thumb is labelled with the HF, which is what the
  // user is choosing; the mapping is the §2b identity and exact in both directions.
  const sliderMax = bounds.maxLtvBps;
  const sliderValue = finite ? Math.min(sliderMax, Math.max(0, loan.ltvBps)) : 0;
  const hfFromSlider = (ltvBps: number): number => (ltvBps <= 0 ? Number.POSITIVE_INFINITY : clampEntryHf((r.liquidationThresholdBps * 100) / ltvBps / 100, bounds));

  // The two typed fields hold a DRAFT while they are being edited and follow the state otherwise —
  // no effect re-syncs them, so nothing overwrites a half-typed number under the user's cursor.
  const hfShown = finite ? (Number.isInteger(Math.round(entryHf * 1e6) / 1e4) ? entryHf.toFixed(2) : entryHf.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")) : "";
  const borrowShown = finite ? loan.borrowUsdc.toFixed(2) : "0";
  const [hfDraft, setHfDraft] = useState<string | null>(null);
  const [borrowDraft, setBorrowDraft] = useState<string | null>(null);

  const commitHf = (text: string | null) => {
    setHfDraft(null);
    if (text === null) return;
    const v = Number(text);
    if (!Number.isFinite(v) || v < 1) return;
    onChange(clampEntryHf(v, bounds));
  };
  const commitBorrow = (text: string | null) => {
    setBorrowDraft(null);
    if (text === null) return;
    const v = Number(text.replace(/,/g, ""));
    if (!Number.isFinite(v) || v < 0) return;
    onChange(clampEntryHf(entryHfForBorrow(v, loan.collateralUsd, r.liquidationThresholdBps), bounds));
  };

  const ladderOk = finite && entryHf >= MIN_LADDER_ENTRY_HF;
  // A top-up's whole position, when it is lower than the slider at the precision shown (1e-6 is far above rounding).
  const positionLower = positionHf !== undefined && Number.isFinite(positionHf) && positionHf < entryHf - 1e-6;
  const ackHf = positionLower ? positionHf! : entryHf;
  const needsAck = needsHfAcknowledgment(ackHf);
  const ackLoan = positionLower ? planLoan({ collateralAmount: amount, collateralPriceUsd: r.priceUsd, liquidationThresholdBps: r.liquidationThresholdBps, entryHf: ackHf, borrowAprPct: market.usdcBorrowAprPct }) : loan;
  const ackText = needsAck
    ? (positionLower ? `With the ${collateral} position this account already holds, the whole position opens at a health factor of ${ackHf.toFixed(2)}. ` : "") +
      hfAcknowledgmentText({ entryHf: ackHf, collateral, drawdownPct: ackLoan.liquidationDropPct, rungs: ackLoan.rungs.map((x) => x.rung) })
    : "";
  const belowMin = finite && entryHf < bounds.minHf - 1e-9;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-[19px]">Borrow</h2>
        <p className="mt-1 text-[13.5px] text-oil-ink2">Pick a health factor (HF). Lower means more USDC now and less room if {collateral} falls; liquidation starts at 1.00.</p>
      </div>

      <div className="card p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <label htmlFor="hf-slider" className="text-[13px] text-oil-ink2">
            Health factor
          </label>
          <span className="num text-[22px] font-bold" data-testid="entry-hf">
            {finite ? entryHf.toFixed(2) : "∞"}
          </span>
        </div>
        <input
          id="hf-slider"
          type="range"
          className="mt-2 w-full"
          min={0}
          max={sliderMax}
          step={1}
          value={sliderValue}
          style={{ ["--fill" as string]: `${sliderMax > 0 ? (sliderValue / sliderMax) * 100 : 0}%` }}
          onChange={(e) => onChange(hfFromSlider(Number(e.target.value)))}
          aria-valuemin={bounds.minHf}
          aria-valuetext={finite ? `health factor ${entryHf.toFixed(2)}` : "borrow nothing"}
          data-testid="hf-slider"
          data-min-hf={bounds.minHf}
          data-binding={bounds.binding}
        />
        <div className="mt-1 flex justify-between text-[11.5px] text-oil-ink3">
          <span>borrow nothing</span>
          <span className="num">lowest {hfText(bounds.minHf)}</span>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2" role="group" aria-label="Quick marks">
          {bounds.marks.map((m) => {
            const on = finite && Math.abs(entryHf - m.hf) < 5e-3;
            return (
              <button
                key={m.id}
                type="button"
                className={`opt px-3 py-1.5 ${on ? "sel" : ""}`}
                disabled={!m.offered}
                title={m.why ?? undefined}
                onClick={() => m.offered && onChange(clampEntryHf(m.hf, bounds))}
                data-testid={`mark-${m.id}`}
                data-hf={m.hf}
              >
                <b>{m.label}</b> <span className="num text-[12px]">{m.hf.toFixed(2)}</span>
                {!m.offered && <Chip kind="mute">not offered</Chip>}
              </button>
            );
          })}
        </div>
        {bounds.marks.some((m) => !m.offered) && (
          <p className="mt-1 text-[11.5px] text-oil-ink3" data-testid="mark-why">
            {bounds.marks.filter((m) => !m.offered).map((m) => m.why).join(" ")}
          </p>
        )}

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="block text-[12px] text-oil-ink3">
            Health factor
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              min={bounds.minHf}
              className="num mt-1 w-full"
              value={hfDraft ?? hfShown}
              onFocus={() => setHfDraft(hfShown)}
              onChange={(e) => setHfDraft(e.target.value)}
              onBlur={() => commitHf(hfDraft)}
              onKeyDown={(e) => e.key === "Enter" && commitHf(hfDraft)}
              data-testid="hf-input"
            />
          </label>
          <label className="block text-[12px] text-oil-ink3">
            Borrow (USDC)
            <input
              type="text"
              inputMode="decimal"
              className="num mt-1 w-full"
              value={borrowDraft ?? borrowShown}
              onFocus={() => setBorrowDraft(borrowShown)}
              onChange={(e) => setBorrowDraft(e.target.value)}
              onBlur={() => commitBorrow(borrowDraft)}
              onKeyDown={(e) => e.key === "Enter" && commitBorrow(borrowDraft)}
              data-testid="borrow-input"
            />
          </label>
        </div>

        {belowMin && (
          <p className="note note-crit mt-3" role="alert" data-testid="hf-below-min">
            {hfText(entryHf)} is under the lowest offered for {collateral} today, {hfText(bounds.minHf)}.
          </p>
        )}
      </div>

      <div className="card p-5">
        <div className="mb-3 grid grid-cols-2 gap-3 text-center">
          <div>
            <div className="text-[12px] text-oil-ink3">You borrow</div>
            <div className="num mt-0.5 font-bold" data-testid="borrow-usdc">
              {fmtUsd(loan.borrowUsdc)} USDC
            </div>
            <div className="num text-[11.5px] text-oil-ink3" data-testid="ltv-line">
              {fmtPct(loan.ltvBps / 100, 1)} of collateral · {fmtPct(market.usdcBorrowAprPct)} a year
            </div>
          </div>
          <div>
            <div className="text-[12px] text-oil-ink3">Liquidation price</div>
            <div className="num mt-0.5 font-bold text-status-crit">{finite ? fmtUsd0(loan.liquidationPriceUsd) : "—"}</div>
            <div className="num text-[11.5px] text-oil-ink3">{finite ? `−${loan.liquidationDropPct.toFixed(1)}%` : "no debt"}</div>
          </div>
        </div>
        <HealthBand hf={loan.entryHf} priceUsd={r.priceUsd} liquidationPriceUsd={loan.liquidationPriceUsd} symbol={collateral} ladder={loan.rungs.map((x) => x.rung)} compact />

        {needsAck && (
          <label className="note mt-3 flex items-start gap-2 text-[12.5px]" data-testid="hf-acknowledgment">
            <input type="checkbox" className="mt-[3px]" checked={acknowledged} onChange={(e) => onAcknowledge(e.target.checked)} data-testid="hf-ack" />
            <span data-testid="hf-ack-text">{ackText}</span>
          </label>
        )}
        {needsLowHfAcknowledgment(ackHf) && onLowAcknowledge && (
          <label className="note note-warn mt-3 flex items-start gap-2 text-[12.5px]" data-testid="hf-low-acknowledgment">
            <input type="checkbox" className="mt-[3px]" checked={lowAcknowledged} onChange={(e) => onLowAcknowledge(e.target.checked)} data-testid="hf-low-ack" />
            <span data-testid="hf-low-ack-text">{lowHfAcknowledgmentText({ entryHf: ackHf, collateral, wholePosition: positionLower })}</span>
          </label>
        )}
      </div>

      <details className="text-[13px] text-oil-ink2">
        <summary className="chev cursor-pointer">Details</summary>
        <div className="mt-2 space-y-2">
          <p>
            Health factor = collateral value × liquidation threshold ({fmtPct(r.liquidationThresholdBps / 100, 0)}, {market.source === "live" ? "read live" : "snapshot"}) ÷ debt. Either field drives the other. Lowest offered {bounds.minHf.toFixed(2)}: {bindingPlain(bounds.binding, bounds.floor)}. Registry floor{" "}
            <b className="num text-oil-ink" data-testid="entry-floor">
              {bounds.floor.toFixed(2)}
            </b>
            ; the venue refuses any open under it. Variable rate costs {fmtUsd(loan.borrowCostUsdPerYear)} a year at today&rsquo;s rate.
          </p>
          <p>
            {ladderOk
              ? `If ${collateral} falls, the keeper steps in at these health factors (set from your ${entryHf.toFixed(2)}; each re-arms ${hysteresisFor(entryHf).toFixed(2)} above its line):`
              : "With no loan there is nothing for the ladder to protect."}
          </p>
          <ul className="num grid gap-1.5" data-testid="rung-ladder">
            {loan.rungs.map(({ rung, priceUsd, dropPct }) => {
              const onChain = rung.action !== "notify";
              return (
                <li key={rung.id}>
                  <b className="text-oil-ink">{rung.label}</b> (HF &lt; {rung.hf.toFixed(2)}, {collateral} at {fmtUsd0(priceUsd)}, −{dropPct.toFixed(1)}%): {rungPlain(rung, collateral)}
                  {!onChain ? (
                    <span className="text-oil-ink3"> — a message, not a transaction.</span>
                  ) : keeperProtection ? (
                    <span className="text-oil-ink3"> — only if you grant the keeper permission in a later step.</span>
                  ) : (
                    <span className="text-status-warn"> — nobody can do this for you without the keeper permission.</span>
                  )}
                </li>
              );
            })}
          </ul>
          <p data-testid="rung-caveat">
            The keeper permission covers your account&rsquo;s positions, is capped by per-day token budgets, and expires after {KEEPER_GRANT_EXPIRY_DAYS} days unless you renew it. You can revoke it at any time. If the keeper is down or the permission has lapsed, nothing above happens by itself.
          </p>
          {!needsAck && finite && <p>At or above the Sheltered mark ({SHELTERED_MARK.hf.toFixed(2)}) no extra tick is asked here.</p>}
        </div>
      </details>
    </div>
  );
}
